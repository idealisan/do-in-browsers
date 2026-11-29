import type { TargetNode } from './types.js';
import { normalizeDegrees } from './sensors.js';

/** Great-circle angle between two spherical directions, in degrees. */
export function angularDistance(
  yawA: number, pitchA: number, yawB: number, pitchB: number
): number {
  const a = pitchA * Math.PI / 180;
  const b = pitchB * Math.PI / 180;
  const delta = normalizeDegrees(yawB - yawA) * Math.PI / 180;
  const dot = Math.cos(a) * Math.cos(b) * Math.cos(delta) + Math.sin(a) * Math.sin(b);
  const clamped = Math.max(-1, Math.min(1, dot));
  return Math.acos(clamped) * 180 / Math.PI;
}

export interface ProjectedNode {
  x: number;
  y: number;
  visible: boolean;
  yawError: number;
  pitchError: number;
}

/** Builds a spherical shooting grid based on the ultra-wide camera FOV. */
export class Planner {
  readonly nodes: TargetNode[] = [];
  readonly hFov: number;
  readonly vFov: number;

  // Effective FOV after iPhone ultra-wide lens correction: ~100° x 85°
  // (nominal is 108° x 92°, diagonal 120°). ~40% overlap gives 60° x 45°
  // steps, i.e. 6 columns x 4 rows plus the two poles = 26 shots.
  constructor(hFov = 100, vFov = 85, overlap = 0.4) {
    this.hFov = hFov;
    this.vFov = vFov;

    // Choose counts that divide 360/180 evenly. A fixed degree step leaves a
    // short remainder near the poles: with 50° rows the last row lands at 85°,
    // only 5° from the zenith node, producing two almost overlapping dots.
    const yawColumns = Math.max(3, Math.round(360 / (hFov * (1 - overlap))));
    const pitchRows = Math.max(2, Math.round(180 / (vFov * (1 - overlap))));
    const yawStep = 360 / yawColumns;
    const pitchStep = 180 / pitchRows;
    const minSeparation = 18;

    const candidates: Array<{ yaw: number; pitch: number }> = [
      { yaw: 0, pitch: 90 },
      { yaw: 0, pitch: -90 },
    ];
    for (let row = 0; row < pitchRows; row += 1) {
      const pitch = -90 + pitchStep / 2 + row * pitchStep;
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

  nextTarget(heading: number, pitch: number): TargetNode | null {
    let best: TargetNode | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const node of this.nodes) {
      if (node.captured) continue;
      const distance = Math.hypot(
        normalizeDegrees(node.yaw - heading),
        node.pitch - pitch
      );
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node;
      }
    }
    return best;
  }

  project(
    node: TargetNode,
    heading: number,
    pitch: number,
    width: number,
    height: number
  ): ProjectedNode {
    const yawError = normalizeDegrees(node.yaw - heading);
    const pitchError = node.pitch - pitch;
    return {
      x: width / 2 + (yawError / this.hFov) * width,
      y: height / 2 - (pitchError / this.vFov) * height,
      visible: Math.abs(yawError) <= this.hFov * 0.75 &&
        Math.abs(pitchError) <= this.vFov * 0.75,
      yawError,
      pitchError,
    };
  }

  markCaptured(index: number): void {
    const node = this.nodes[index];
    if (node) node.captured = true;
  }

  reset(): void {
    this.nodes.forEach((node) => { node.captured = false; });
  }
}
