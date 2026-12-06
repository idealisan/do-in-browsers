import { angularDistance } from './planner.js';
import type { Planner } from './planner.js';
import type { Direction, SensorTracker } from './sensors.js';
import type { TargetNode } from './types.js';

/**
 * The capture state machine, free of DOM and hardware.
 *
 * The render loop calls `tick(now)` on every frame; the controller decides
 * whether a node is aligned, whether the device has been still long enough
 * to fire, and whether the user has moved far enough since the last shot.
 * Everything that needs a photo, storage or a UI update goes through the
 * `CaptureHooks` sink, so the state machine can be exercised with synthetic
 * sensors.
 */
export type Phase = 'waitingSensor' | 'seeking' | 'capturing' | 'waitingMove';

export interface CaptureHooks {
  /** Take and store one photo. Reject to report a failed capture. */
  onShutter(node: TargetNode, view: Direction, shutterAt: number): Promise<void>;
  /** A new direction the user should aim at; null while shooting. */
  onTarget(target: TargetNode | null): void;
  onHint(text: string): void;
  /** Short white flash over the preview. */
  onFlash(until: number): void;
  /** Three failures in a row: stop hardware and show the setup sheet. */
  onFatal(reason: string): void;
  /**
   * Every node now has a photo. Called once, right after the last shot is
   * marked, so the UI can leave "capturing" and show the result sheet.
   */
  onComplete(): void;
}

export interface CaptureTuning {
  /** Align tolerance in degrees, measured as great-circle distance. */
  alignDegrees?: number;
  /** Must rotate this far from the last shot before the next one can fire. */
  moveDegrees?: number;
  /** Angular speed (deg/s) above which the device counts as moving. */
  stillSpeed?: number;
  /** How long the target must stay aligned before the shutter fires. */
  holdMs?: number;
  /** Minimum gap between two shots, even after a move. */
  cooldownMs?: number;
  /** How long the white flash covers the preview. */
  flashMs?: number;
  /** Consecutive failures that stop the session. */
  maxFailures?: number;
}

const DEFAULTS: Required<CaptureTuning> = {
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
  phase: Phase = 'waitingSensor';
  target: TargetNode | null = null;
  hasShot = false;
  failures = 0;

  private stableSince = 0;
  private lastCaptureAt = 0;
  private lastShotYaw = 0;
  private lastShotPitch = 0;
  private readonly tuning: Required<CaptureTuning>;

  constructor(
    private readonly planner: Planner,
    private readonly sensors: SensorTracker,
    private readonly hooks: CaptureHooks,
    tuning: CaptureTuning = {},
  ) {
    this.tuning = { ...DEFAULTS, ...tuning };
  }

  /** Enter (or re-enter) the seeking state; used on start and after cancel. */
  begin(): void {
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
  alignedNode(): TargetNode | null {
    if (!this.sensors.orientationFresh()) return null;
    const view = this.sensors.view();
    let best: TargetNode | null = null;
    let bestAngle = this.tuning.alignDegrees;
    for (const node of this.planner.nodes) {
      if (node.captured) continue;
      const angle = angularDistance(view.yaw, view.pitch, node.yaw, node.pitch);
      if (angle <= bestAngle) {
        bestAngle = angle;
        best = node;
      }
    }
    return best;
  }

  /** Short guidance for the current target. */
  describe(node: TargetNode): string {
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

  private still(): boolean {
    return this.sensors.rotationMagnitude() < this.tuning.stillSpeed;
  }

  private movedEnough(): boolean {
    if (!this.hasShot) return true;
    const view = this.sensors.view();
    return angularDistance(view.yaw, view.pitch, this.lastShotYaw, this.lastShotPitch) >=
      this.tuning.moveDegrees;
  }

  private chooseTarget(): void {
    const view = this.sensors.view();
    const next = this.planner.nextTarget(view.yaw, view.pitch);
    if (next !== this.target) {
      this.target = next;
      this.stableSince = 0;
      this.hooks.onTarget(next);
    }
  }

  /** Called by the render loop while capturing. */
  tick(now: number): void {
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
    if (this.stableSince === 0) this.stableSince = now;
    if (now - this.stableSince >= this.tuning.holdMs) void this.fire(node);
  }

  private async fire(node: TargetNode): Promise<void> {
    if (this.phase === 'capturing' || node.captured) return;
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
    } catch (error) {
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
