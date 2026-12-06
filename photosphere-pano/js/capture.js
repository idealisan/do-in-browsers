import { angularDistance } from './planner.js';
const DEFAULTS = {
    // Great-circle distance stays meaningful near the poles, where a yaw
    // window would be degenerate.
    alignDegrees: 12,
    moveDegrees: 25,
    // Sensor samples are ~50-60 Hz, so a single hand tremor easily reads as
    // 40-80 deg/s; a phone actually being swung covers 200+ deg/s.
    stillSpeed: 80,
    // The speed gate keeps a moving phone from shooting, so a short hold only
    // trims the dead time between the user stopping and the shutter.
    holdMs: 300,
    cooldownMs: 500,
    flashMs: 160,
    maxFailures: 3,
};
export class CaptureController {
    planner;
    sensors;
    hooks;
    phase = 'waitingSensor';
    target = null;
    hasShot = false;
    failures = 0;
    stableSince = 0;
    lastCaptureAt = 0;
    lastShotYaw = 0;
    lastShotPitch = 0;
    tuning;
    constructor(planner, sensors, hooks, tuning = {}) {
        this.planner = planner;
        this.sensors = sensors;
        this.hooks = hooks;
        this.tuning = { ...DEFAULTS, ...tuning };
    }
    /** Enter (or re-enter) the seeking state; used on start and after cancel. */
    begin() {
        this.phase = 'waitingSensor';
        this.stableSince = 0;
        this.lastCaptureAt = 0;
        this.failures = 0;
        this.hasShot = false;
        this.target = null;
        this.chooseTarget();
        this.hooks.onHint('将相机对准黄色圆点');
    }
    /** Any preset node can be photographed; the user may skip to a non-adjacent one. */
    alignedNode() {
        if (!this.sensors.orientationFresh())
            return null;
        const view = this.sensors.view();
        let best = null;
        let bestAngle = this.tuning.alignDegrees;
        for (const node of this.planner.nodes) {
            if (node.captured)
                continue;
            const angle = angularDistance(view.yaw, view.pitch, node.yaw, node.pitch);
            if (angle <= bestAngle) {
                bestAngle = angle;
                best = node;
            }
        }
        return best;
    }
    /** Short guidance for the current target. */
    describe(node) {
        const view = this.sensors.view();
        const yawError = node.yaw - view.yaw;
        const pitchError = node.pitch - view.pitch;
        const horizontal = Math.abs(yawError) > 6
            ? (yawError > 0 ? '向右旋转' : '向左旋转') : '水平已对准';
        const vertical = Math.abs(pitchError) > 6
            ? (pitchError > 0 ? '向上抬手机' : '向下压手机') : '俯仰已对准';
        const stable = this.still() ? '保持稳定…' : '请放慢速度';
        return `${horizontal} · ${vertical} · ${stable}`;
    }
    still() {
        return this.sensors.rotationMagnitude() < this.tuning.stillSpeed;
    }
    movedEnough() {
        if (!this.hasShot)
            return true;
        const view = this.sensors.view();
        return angularDistance(view.yaw, view.pitch, this.lastShotYaw, this.lastShotPitch) >=
            this.tuning.moveDegrees;
    }
    chooseTarget() {
        const view = this.sensors.view();
        const next = this.planner.nextTarget(view.yaw, view.pitch);
        if (next !== this.target) {
            this.target = next;
            this.stableSince = 0;
            this.hooks.onTarget(next);
        }
    }
    /** Called by the render loop while capturing. */
    tick(now) {
        if (!this.sensors.orientationFresh()) {
            this.phase = 'waitingSensor';
            this.hooks.onHint('正在读取方向…');
            return;
        }
        // A sensor gap, a shot in flight and the post-shot pause all settle here.
        // Resolve the move gate first, then fall through, so the first fresh frame
        // already starts the hold timer instead of being thrown away.
        if (this.phase === 'waitingSensor' || this.phase === 'waitingMove') {
            if (this.hasShot && !this.movedEnough()) {
                this.phase = 'waitingMove';
                this.stableSince = 0;
                this.hooks.onHint('请转向下一个黄色圆点');
                return;
            }
            this.phase = 'seeking';
            this.chooseTarget();
            this.stableSince = 0;
        }
        if (this.phase === 'capturing') {
            this.hooks.onHint('拍摄中…');
            return;
        }
        // Post-shot cooldown. Freeze the hint here so it keeps pointing at the same
        // dot while the pause is running.
        if (now - this.lastCaptureAt < this.tuning.cooldownMs) {
            this.hooks.onHint(this.target ? this.describe(this.target) : '请转向下一个黄色圆点');
            return;
        }
        const node = this.alignedNode();
        if (!node) {
            this.stableSince = 0;
            this.hooks.onHint(this.target ? this.describe(this.target) : '将相机对准黄色圆点');
            return;
        }
        this.target = node;
        this.hooks.onHint(this.still() ? '保持稳定…' : '请放慢速度');
        if (!this.still()) {
            this.stableSince = 0;
            return;
        }
        if (this.stableSince === 0)
            this.stableSince = now;
        if (now - this.stableSince >= this.tuning.holdMs)
            void this.fire(node);
    }
    async fire(node) {
        if (this.phase === 'capturing' || node.captured)
            return;
        // Lock immediately, before the async photo call, so no other frame can
        // trigger a second shot while this one is still being taken.
        this.phase = 'capturing';
        this.target = null;
        this.hooks.onTarget(null);
        this.stableSince = 0;
        this.hooks.onHint('拍摄中…');
        // Capture the pose at shutter press; the photo call and the JPEG encode
        // take long enough that reading sensors afterwards records a moved hand.
        const shutterAt = Date.now();
        const view = this.sensors.view();
        try {
            await this.hooks.onShutter(node, view, shutterAt);
            this.planner.markCaptured(node.index);
            this.hooks.onFlash(Date.now() + this.tuning.flashMs);
            this.lastCaptureAt = Date.now();
            this.failures = 0;
            this.hasShot = true;
            this.lastShotYaw = view.yaw;
            this.lastShotPitch = view.pitch;
            this.phase = 'waitingMove';
            // The last shot has to end the session explicitly: with every node
            // captured there is nothing left to aim at, and without this the UI
            // stayed in "拍摄中" at 100% with no dots and no result sheet.
            if (this.planner.capturedCount >= this.planner.total) {
                this.phase = 'waitingSensor';
                this.hooks.onComplete();
            }
        }
        catch (error) {
            // The hook has already logged the reason; only recover the state.
            this.failures += 1;
            this.lastCaptureAt = Date.now();
            this.stableSince = 0;
            this.phase = 'waitingMove';
            if (this.failures >= this.tuning.maxFailures) {
                this.phase = 'waitingSensor';
                this.hooks.onFatal(error instanceof Error ? error.message : String(error));
            }
        }
    }
}
