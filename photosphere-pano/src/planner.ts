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

export interface Projection {
  project(node: TargetNode, yaw: number, pitch: number, width: number, height: number): ProjectedNode;
}

/**
 * Pinhole projection into the camera frame. The camera axis (yaw, pitch)
 * maps to the viewport center. Unlike a linear yaw/pitch offset this stays
 * correct near the poles, where the same yaw difference spans a much smaller
 * on-screen distance.
 *
 * The focal length comes from the long side of the preview: in portrait that
 * is the vertical FOV, in landscape the horizontal one. Using the horizontal
 * FOV unconditionally squeezes the short side to about 60° in portrait, which
 * shrinks the ring of dots around the poles on screen.
 */
export class PerspectiveProjection implements Projection {
  private readonly focal: number;

  constructor(readonly longFov: number) {
    this.focal = (1 / Math.tan(longFov * DEG / 2)) * 0.5;
  }

  project(node: TargetNode, yaw: number, pitch: number, width: number, height: number): ProjectedNode {
    const cy = Math.cos(yaw * DEG), sy = Math.sin(yaw * DEG);
    const cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
    const target = toVector(node.yaw, node.pitch);

    // Camera basis: forward, right, up.
    const fx = cp * sy, fy = cp * cy, fz = sp;
    const rx = cy, ry = -sy, rz = 0;
    const ux = -sp * sy, uy = -sp * cy, uz = cp;

    const forward = target.x * fx + target.y * fy + target.z * fz;
    const right = target.x * rx + target.y * ry + target.z * rz;
    const up = target.x * ux + target.y * uy + target.z * uz;
    const angle = Math.acos(Math.max(-1, Math.min(1, forward))) / DEG;

    if (forward <= 0.05) {
      return { x: 0, y: 0, visible: false, angle };
    }
    // The long side of the viewport defines the focal length; the short side
    // then follows from the aspect ratio, which is what a camera does.
    const longSide = Math.max(width, height);
    const x = width / 2 + (right / forward) * this.focal * longSide;
    const y = height / 2 - (up / forward) * this.focal * longSide;
    const margin = 40;
    const visible = x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
    return { x, y, visible, angle };
  }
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
    yaw: number,
    pitch: number,
    width: number,
    height: number
  ): ProjectedNode {
    return this.projection.project(node, yaw, pitch, width, height);
  }

  markCaptured(index: number): void {
    const node = this.nodes.find((candidate) => candidate.index === index);
    if (node) node.captured = true;
  }

  reset(): void {
    this.nodes.forEach((node) => { node.captured = false; });
  }
}
