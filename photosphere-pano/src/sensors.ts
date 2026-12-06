import type { CameraBasis } from './planner.js';
import type { Attitude } from './types.js';

type PermissionResult = 'granted' | 'denied' | 'prompt' | string;

/** World-space direction. Earth frame: X east, Y north, Z up. */
export interface Direction {
  yaw: number;
  pitch: number;
}

/**
 * Derive where the rear camera is actually pointing from the full W3C device
 * orientation. The rotation is Rz(alpha) * Rx(beta) * Ry(gamma); the rear
 * camera looks along device -Z.
 */
export function viewDirection(alpha: number, beta: number, gamma: number): Direction {
  const a = alpha * Math.PI / 180;
  const b = beta * Math.PI / 180;
  const g = gamma * Math.PI / 180;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);

  const vx = -(ca * sg + sa * sb * cg);
  const vy = -(sa * sg - ca * sb * cg);
  const vz = -(cb * cg);

  const yaw = ((Math.atan2(vx, vy) * 180 / Math.PI) + 360) % 360;
  const pitch = Math.asin(clamp(vz, -1, 1)) * 180 / Math.PI;
  return { yaw, pitch };
}

/**
 * The camera's screen axes in world space, from the same rotation as
 * `viewDirection`. The preview's right/up follow the device's +X/+Y, so the
 * overlay must use these instead of a level frame: otherwise a rolled phone
 * (looking up you almost always roll a little) leaves the dots sliding
 * diagonally across the picture while you tilt.
 */
export function cameraBasis(
  alpha: number,
  beta: number,
  gamma: number,
  screenAngleDeg = 0,
): CameraBasis {
  const a = alpha * Math.PI / 180;
  const b = beta * Math.PI / 180;
  const g = gamma * Math.PI / 180;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);

  // Columns of Rz(alpha) * Rx(beta) * Ry(gamma): device axes in world space.
  const right = {
    x: ca * cg - sa * sb * sg,
    y: sa * cg + ca * sb * sg,
    z: -cb * sg,
  };
  const up = { x: -sa * cb, y: ca * cb, z: sb };
  // The rear camera looks along device -Z.
  const forward = {
    x: -(ca * sg + sa * sb * cg),
    y: -(sa * sg - ca * sb * cg),
    z: -(cb * cg),
  };

  // The preview and the saved still are rotated with the interface, while the
  // raw orientation describes the device. `screenAngleDeg` is the device's
  // rotation (counter-clockwise, 0/90/180/270); rotating the image axes by it
  // keeps the dots on the right side of the screen in landscape.
  const angle = ((screenAngleDeg % 360) + 360) % 360;
  if (angle === 0) return { right, up, forward };
  const t = angle * Math.PI / 180;
  const ct = Math.cos(t), st = Math.sin(t);
  return {
    right: {
      x: right.x * ct - up.x * st,
      y: right.y * ct - up.y * st,
      z: right.z * ct - up.z * st,
    },
    up: {
      x: right.x * st + up.x * ct,
      y: right.y * st + up.y * ct,
      z: right.z * st + up.z * ct,
    },
    forward,
  };
}

/**
 * Interface rotation in degrees, counter-clockwise. iOS still reports the
 * legacy `window.orientation`, which is the value the camera frame follows;
 * the standard API is the fallback elsewhere.
 */
export function screenAngle(): number {
  const legacy = (window as unknown as { orientation?: unknown }).orientation;
  if (typeof legacy === 'number' && Number.isFinite(legacy)) {
    return ((legacy % 360) + 360) % 360;
  }
  const angle = typeof screen === 'undefined' ? undefined : screen.orientation?.angle;
  return typeof angle === 'number' ? ((angle % 360) + 360) % 360 : 0;
}

function emptyAttitude(): Attitude {
  return {
    heading: 0, alpha: 0, beta: 0, gamma: 0, compass: null, accuracy: null,
    rotationRate: null, acceleration: null, timestamp: 0,
  };
}

/** Reads DeviceOrientation / DeviceMotion and keeps one merged attitude. */
export class SensorTracker {
  attitude: Attitude = emptyAttitude();
  orientationPermission = 'unknown';
  motionPermission = 'unknown';
  listening = false;
  /** Orientation listening alone; motion may be denied or silent. */
  orientationListening = false;
  onUpdate: ((attitude: Attitude) => void) | null = null;
  angularSpeed = 0;
  private viewPitchValue = 0;
  private lastHeading = 0;
  private lastPitch = 0;
  private lastAt = 0;

  private onOrientation = (raw: DeviceOrientationEvent): void => {
    const event = raw as DeviceOrientationEvent & {
      webkitCompassHeading?: number;
      webkitCompassAccuracy?: number;
    };
    const compass = typeof event.webkitCompassHeading === 'number'
      ? event.webkitCompassHeading : null;
    const accuracy = typeof event.webkitCompassAccuracy === 'number'
      ? event.webkitCompassAccuracy : null;
    const alpha = event.alpha ?? 0;
    const beta = event.beta ?? 0;
    const gamma = event.gamma ?? 0;
    // webkitCompassHeading describes the device axes, not the rear camera
    // axis. Derive the camera's view direction from the full orientation.
    const view = viewDirection(alpha, beta, gamma);
    const heading = view.yaw;
    const pitch = view.pitch;
    this.viewPitchValue = view.pitch;
    const now = Date.now();
    if (this.lastAt > 0) {
      const elapsed = Math.max(16, now - this.lastAt);
      this.angularSpeed = Math.hypot(
        normalizeDegrees(heading - this.lastHeading),
        pitch - this.lastPitch
      ) / elapsed * 1000;
    }
    this.lastHeading = heading;
    this.lastPitch = pitch;
    this.lastAt = now;
    this.attitude = {
      ...this.attitude,
      heading,
      alpha,
      beta,
      gamma,
      compass,
      accuracy,
      timestamp: now,
    };
    this.emit();
  };

  private onMotion = (event: DeviceMotionEvent): void => {
    const rate = event.rotationRate;
    const acceleration = event.acceleration;
    this.attitude = {
      ...this.attitude,
      rotationRate: rate
        ? [rate.alpha ?? 0, rate.beta ?? 0, rate.gamma ?? 0] : null,
      acceleration: acceleration
        ? [acceleration.x ?? 0, acceleration.y ?? 0, acceleration.z ?? 0] : null,
      // Only the motion fields are fresh; the pose keeps its own timestamp so
      // a missing orientation stream cannot look like a fresh pose.
      timestamp: this.attitude.timestamp,
    };
    this.emit();
  };

  private emit(): void {
    if (this.onUpdate) this.onUpdate(this.attitude);
  }

  /** iOS requires this call inside a user gesture, hence a separate button. */
  async requestOrientation(): Promise<string> {
    const ctor = DeviceOrientationEvent as unknown as {
      requestPermission?: () => Promise<PermissionResult>;
    };
    if (typeof ctor.requestPermission !== 'function') {
      this.orientationPermission = 'auto';
      return this.orientationPermission;
    }
    try {
      const result = await ctor.requestPermission();
      this.orientationPermission = String(result);
    } catch (error) {
      this.orientationPermission = 'error:' + (error as Error).name;
    }
    return this.orientationPermission;
  }

  async requestMotion(): Promise<string> {
    const ctor = DeviceMotionEvent as unknown as {
      requestPermission?: () => Promise<PermissionResult>;
    };
    if (typeof ctor.requestPermission !== 'function') {
      this.motionPermission = 'auto';
      return this.motionPermission;
    }
    try {
      const result = await ctor.requestPermission();
      this.motionPermission = String(result);
    } catch (error) {
      this.motionPermission = 'error:' + (error as Error).name;
    }
    return this.motionPermission;
  }

  start(): void {
    if (this.listening) return;
    window.addEventListener('deviceorientation', this.onOrientation, true);
    window.addEventListener('devicemotion', this.onMotion, true);
    this.listening = true;
    this.orientationListening = true;
  }

  stop(): void {
    if (!this.listening) return;
    window.removeEventListener('deviceorientation', this.onOrientation, true);
    window.removeEventListener('devicemotion', this.onMotion, true);
    this.listening = false;
    this.orientationListening = false;
    this.lastAt = 0;
    this.angularSpeed = 0;
  }

  /** True when an orientation sample arrived within the freshness window. */
  orientationFresh(windowMs = 1200): boolean {
    return this.orientationListening && this.attitude.timestamp > 0 &&
      Date.now() - this.attitude.timestamp < windowMs;
  }

  /** Rear-camera pitch in degrees; positive means pointing above horizon. */
  pitch(): number {
    return this.viewPitchValue;
  }

  view(): Direction {
    return { yaw: this.attitude.heading, pitch: this.viewPitchValue };
  }

  /** Camera screen axes in world space, including the phone's roll. */
  basis(): CameraBasis {
    return cameraBasis(
      this.attitude.alpha,
      this.attitude.beta,
      this.attitude.gamma,
      screenAngle(),
    );
  }

  rotationMagnitude(): number {
    const rate = this.attitude.rotationRate;
    if (rate && rate.some((value) => Number.isFinite(value))) {
      return Math.sqrt(rate[0] ** 2 + rate[1] ** 2 + rate[2] ** 2);
    }
    // DeviceMotion may not be available; estimate from orientation changes.
    return this.angularSpeed;
  }

  snapshot(): Attitude {
    return { ...this.attitude, rotationRate: this.attitude.rotationRate
      ? [...this.attitude.rotationRate] as [number, number, number] : null,
      acceleration: this.attitude.acceleration
        ? [...this.attitude.acceleration] as [number, number, number] : null };
  }
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeDegrees(value: number): number {
  return ((value % 360) + 540) % 360 - 180;
}
