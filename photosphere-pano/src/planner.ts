import type { TargetNode } from './types.js';

const DEG = Math.PI / 180;

/** World-space direction. Earth frame: X east, Y north, Z up. */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Great-circle angle between two spherical directions, in degrees. */
export function angularDistance(
  yawA: number, pitchA: number, yawB: number, pitchB: number
): number {
  const a = pitchA * DEG;
  const b = pitchB * DEG;
  const delta = (yawB - yawA) * DEG;
  const dot = Math.cos(a) * Math.cos(b) * Math.cos(delta) + Math.sin(a) * Math.sin(b);
  return Math.acos(Math.max(-1, Math.min(1, dot))) / DEG;
}

/** Unit vector for a yaw/pitch pair. */
export function toVector(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch * DEG);
  return { x: cp * Math.sin(yaw * DEG), y: cp * Math.cos(yaw * DEG), z: Math.sin(pitch * DEG) };
}

export interface ProjectedNode {
  x: number;
  y: number;
  /** False when the target is behind the camera or off the viewport. */
  visible: boolean;
  /** Great-circle angle from the camera axis, in degrees. */
  angle: number;
}

/**
 * The camera's screen axes in world space. `forward` is the optical axis,
 * `right` points along the image's +X (screen right) and `up` along the
 * image's +Y (screen up). Deriving all three from the device orientation
 * keeps the overlay glued to the preview when the phone is rolled: a
 * yaw/pitch-only projection always assumes a level image, so tilting with a
 * natural hand roll slides the dots diagonally across the picture.
 */
export interface CameraBasis {
  right: Vec3;
  up: Vec3;
  forward: Vec3;
}

/** Basis for a level camera looking at (yaw, pitch); used for tests. */
export function levelBasis(yaw: number, pitch: number): CameraBasis {
  const cy = Math.cos(yaw * DEG), sy = Math.sin(yaw * DEG);
  const cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
  return {
    right: { x: cy, y: -sy, z: 0 },
    up: { x: -sp * sy, y: -sp * cy, z: cp },
    forward: { x: cp * sy, y: cp * cy, z: sp },
  };
}

export interface Projection {
  project(
    node: TargetNode,
    basis: CameraBasis,
    width: number,
    height: number,
    focal?: number,
  ): ProjectedNode;
}

/**
 * Pinhole projection into the camera frame. The optical axis maps to the
 * viewport centre, and the image's own right/up axes decide where a world
 * direction lands. Unlike a linear yaw/pitch offset this stays correct near
 * the poles, where the same yaw difference spans a much smaller on-screen
 * distance, and it follows the preview when the phone is rolled.
 *
 * The focal length comes from the long side of the preview: in portrait that
 * is the vertical FOV, in landscape the horizontal one. Using the horizontal
 * FOV unconditionally squeezes the short side to about 60° in portrait, which
 * shrinks the ring of dots around the poles on screen.
 */
/**
 * Focal length in display pixels for the on-page preview.
 *
 * `longFov` describes the long side of the full camera frame. With `cover`
 * the frame is scaled up until it fills the box and the excess is cropped, so
 * the pixels-per-degree simply scale; with `contain` the whole frame is shown
 * and the focal is that same frame focal (letterboxed margins are not image).
 * Either way the result is the box focal divided by the same factor, so a
 * mismatched aspect (front camera, landscape upscaled, portrait stage) never
 * shifts the dots.
 */
export function displayFocal(
  videoWidth: number,
  videoHeight: number,
  boxWidth: number,
  boxHeight: number,
  longFov: number,
  fit: 'cover' | 'contain' = 'cover',
): number {
  const base = (0.5 / Math.tan(longFov * DEG / 2));
  if (!(videoWidth > 0) || !(videoHeight > 0)) return base * Math.max(boxWidth, boxHeight);
  const frameFocal = base * Math.max(videoWidth, videoHeight);
  const scale = fit === 'contain'
    ? Math.min(boxWidth / videoWidth, boxHeight / videoHeight)
    : Math.max(boxWidth / videoWidth, boxHeight / videoHeight);
  return frameFocal * scale;
}

/**
 * True when showing the frame whole is better than cropping it: a landscape
 * camera frame in a tall box loses so much of its width to `cover` that only
 * about 50° remains, which makes aiming at the next node very slow.
 */
export function preferContain(
  videoWidth: number,
  videoHeight: number,
  boxWidth: number,
  boxHeight: number,
): boolean {
  if (!(videoWidth > 0) || !(videoHeight > 0)) return false;
  // Under cover the scale is max(box/frame) on both axes. Along an axis the
  // frame is scaled by `ratio` of the box; if ratio > 1 that axis is cropped
  // to 1/ratio of the frame. The surviving area is the product.
  const ratioX = boxWidth / videoWidth / Math.max(boxWidth / videoWidth, boxHeight / videoHeight);
  const ratioY = boxHeight / videoHeight / Math.max(boxWidth / videoWidth, boxHeight / videoHeight);
  const shown = Math.min(1, ratioX) * Math.min(1, ratioY);
  // Crop below ~70% of the frame area is worth letterboxing instead.
  return shown < 0.7;
}

export class PerspectiveProjection implements Projection {
  private readonly focal: number;

  constructor(readonly longFov: number) {
    this.focal = (1 / Math.tan(longFov * DEG / 2)) * 0.5;
  }

  project(
    node: TargetNode,
    basis: CameraBasis,
    width: number,
    height: number,
    focal = this.focal * Math.max(width, height),
  ): ProjectedNode {
    const target = toVector(node.yaw, node.pitch);

    const forward = dot(target, basis.forward);
    const right = dot(target, basis.right);
    const up = dot(target, basis.up);
    const angle = Math.acos(Math.max(-1, Math.min(1, forward))) / DEG;

    if (forward <= 0.05) {
      return { x: 0, y: 0, visible: false, angle };
    }
    const x = width / 2 + (right / forward) * focal;
    const y = height / 2 - (up / forward) * focal;
    const margin = 40;
    const visible = x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
    return { x, y, visible, angle };
  }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/** Row latitudes for the ultra-wide: upper ring, horizon, lower ring. */
const ROW_PITCHES = [60, 0, -60];

/**
 * Builds a spherical shooting grid based on the ultra-wide camera FOV.
 * Nodes are world directions; capture state is kept by the caller.
 */
export class Planner {
  readonly nodes: TargetNode[] = [];
  /** FOV of the preview's long side (vertical in portrait). */
  readonly longFov: number;
  readonly projection: Projection;

  // The ultra-wide's long side is ~95° after lens correction (nominal
  // 108°x92°, diagonal 120°); the short side is ~75°. 6 columns x 3 rows plus
  // the two poles = 20 shots. Rows at 60°/0°/-60° put the ring around each
  // pole 30° away instead of 22.5°, so the poles no longer crowd with dots;
  // 6 columns leave ~15° of side overlap.
  constructor(longFov = 95) {
    this.longFov = longFov;
    this.projection = new PerspectiveProjection(longFov);

    // Rows go through the zenith, the equator and the nadir, 60° apart for the
    // ultra-wide: that keeps every hop equal (30°) instead of crowding a ring
    // next to the poles, and one row covers the horizon. Deriving the row
    // count from the FOV lands on 4 and leaves a 13° band around the equator
    // that no shot covers. Six columns keep the step at 60°, which is the
    // coarsest count that still covers the horizon with a 75° short side.
    const yawColumns = 6;
    const yawStep = 360 / yawColumns;
    const minSeparation = 18;

    const candidates: Array<{ yaw: number; pitch: number }> = [
      { yaw: 0, pitch: 90 },
      { yaw: 0, pitch: -90 },
    ];
    for (const pitch of ROW_PITCHES) {
      for (let column = 0; column < yawColumns; column += 1) {
        candidates.push({ yaw: column * yawStep, pitch });
      }
    }

    // Safety net: never keep two targets closer than the minimum angle.
    let index = 0;
    for (const candidate of candidates) {
      const tooClose = this.nodes.some((node) =>
        angularDistance(node.yaw, node.pitch, candidate.yaw, candidate.pitch) < minSeparation
      );
      if (tooClose) continue;
      this.nodes.push({ index: index++, yaw: candidate.yaw, pitch: candidate.pitch, captured: false });
    }
  }

  get total(): number { return this.nodes.length; }
  get capturedCount(): number { return this.nodes.filter((node) => node.captured).length; }

  nextTarget(yaw: number, pitch: number): TargetNode | null {
    let best: TargetNode | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const node of this.nodes) {
      if (node.captured) continue;
      const distance = angularDistance(yaw, pitch, node.yaw, node.pitch);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node;
      }
    }
    return best;
  }

  project(
    node: TargetNode,
    basis: CameraBasis,
    width: number,
    height: number,
    focal?: number,
  ): ProjectedNode {
    return this.projection.project(node, basis, width, height, focal);
  }

  markCaptured(index: number): void {
    const node = this.nodes.find((candidate) => candidate.index === index);
    if (node) node.captured = true;
  }

  reset(): void {
    this.nodes.forEach((node) => { node.captured = false; });
  }
}
