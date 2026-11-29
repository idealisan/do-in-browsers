function emptyAttitude() {
    return {
        heading: 0, alpha: 0, beta: 0, gamma: 0, compass: null, accuracy: null,
        rotationRate: null, acceleration: null, timestamp: 0,
    };
}
/** Reads DeviceOrientation / DeviceMotion and keeps one merged attitude. */
export class SensorTracker {
    attitude = emptyAttitude();
    orientationPermission = 'unknown';
    motionPermission = 'unknown';
    listening = false;
    onUpdate = null;
    angularSpeed = 0;
    lastHeading = 0;
    lastPitch = 0;
    lastAt = 0;
    onOrientation = (raw) => {
        const event = raw;
        const compass = typeof event.webkitCompassHeading === 'number'
            ? event.webkitCompassHeading : null;
        const accuracy = typeof event.webkitCompassAccuracy === 'number'
            ? event.webkitCompassAccuracy : null;
        const alpha = event.alpha ?? 0;
        // W3C alpha is clockwise from north, so it can be used as the heading
        // fallback directly. Using 360-alpha reverses left/right guidance.
        const heading = compass !== null ? compass : ((alpha % 360) + 360) % 360;
        const pitch = clamp(90 - (event.beta ?? 0), -90, 90);
        const now = Date.now();
        if (this.lastAt > 0) {
            const elapsed = Math.max(16, now - this.lastAt);
            this.angularSpeed = Math.hypot(normalizeDegrees(heading - this.lastHeading), pitch - this.lastPitch) / elapsed * 1000;
        }
        this.lastHeading = heading;
        this.lastPitch = pitch;
        this.lastAt = now;
        this.attitude = {
            ...this.attitude,
            heading,
            alpha,
            beta: event.beta ?? 0,
            gamma: event.gamma ?? 0,
            compass,
            accuracy,
            timestamp: Date.now(),
        };
        this.emit();
    };
    onMotion = (event) => {
        const rate = event.rotationRate;
        const acceleration = event.acceleration;
        this.attitude = {
            ...this.attitude,
            rotationRate: rate
                ? [rate.alpha ?? 0, rate.beta ?? 0, rate.gamma ?? 0] : null,
            acceleration: acceleration
                ? [acceleration.x ?? 0, acceleration.y ?? 0, acceleration.z ?? 0] : null,
            timestamp: Date.now(),
        };
        this.emit();
    };
    emit() {
        if (this.onUpdate)
            this.onUpdate(this.attitude);
    }
    /** iOS requires this call inside a user gesture, hence a separate button. */
    async requestOrientation() {
        const ctor = DeviceOrientationEvent;
        if (typeof ctor.requestPermission !== 'function') {
            this.orientationPermission = 'auto';
            return this.orientationPermission;
        }
        try {
            const result = await ctor.requestPermission();
            this.orientationPermission = String(result);
        }
        catch (error) {
            this.orientationPermission = 'error:' + error.name;
        }
        return this.orientationPermission;
    }
    async requestMotion() {
        const ctor = DeviceMotionEvent;
        if (typeof ctor.requestPermission !== 'function') {
            this.motionPermission = 'auto';
            return this.motionPermission;
        }
        try {
            const result = await ctor.requestPermission();
            this.motionPermission = String(result);
        }
        catch (error) {
            this.motionPermission = 'error:' + error.name;
        }
        return this.motionPermission;
    }
    start() {
        if (this.listening)
            return;
        window.addEventListener('deviceorientation', this.onOrientation, true);
        window.addEventListener('devicemotion', this.onMotion, true);
        this.listening = true;
    }
    stop() {
        if (!this.listening)
            return;
        window.removeEventListener('deviceorientation', this.onOrientation, true);
        window.removeEventListener('devicemotion', this.onMotion, true);
        this.listening = false;
        this.lastAt = 0;
        this.angularSpeed = 0;
    }
    /** View pitch in degrees. Positive means the device points above horizon. */
    pitch() {
        // beta is 0 flat on a table, ~90 when the phone is held upright.
        return clamp(90 - this.attitude.beta, -90, 90);
    }
    rotationMagnitude() {
        const rate = this.attitude.rotationRate;
        if (rate && rate.some((value) => Number.isFinite(value))) {
            return Math.sqrt(rate[0] ** 2 + rate[1] ** 2 + rate[2] ** 2);
        }
        // DeviceMotion may not be available; estimate from orientation changes.
        return this.angularSpeed;
    }
    snapshot() {
        return { ...this.attitude, rotationRate: this.attitude.rotationRate
                ? [...this.attitude.rotationRate] : null,
            acceleration: this.attitude.acceleration
                ? [...this.attitude.acceleration] : null };
    }
}
export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
export function normalizeDegrees(value) {
    return ((value % 360) + 540) % 360 - 180;
}
