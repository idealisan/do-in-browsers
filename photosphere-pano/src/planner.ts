import type { TargetNode } from './types.js';
import { normalizeDegrees } from './sensors.js';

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

  constructor(hFov = 100, vFov = 74, overlap = 0.32) {
    this.hFov = hFov;
    this.vFov = vFov;
    const yawStep = Math.round(hFov * (1 - overlap));
    const pitchStep = Math.round(vFov * (1 - overlap));
    let index = 0;

    // Poles first: zenith and nadir guarantee full 180° vertical coverage.
    this.nodes.push({ index: index++, yaw: 0, pitch: 90, captured: false });
    this.nodes.push({ index: index++, yaw: 0, pitch: -90, captured: false });

    for (let pitch = -90 + pitchStep / 2; pitch < 90; pitch += pitchStep) {
      for (let yaw = 0; yaw < 360; yaw += yawStep) {
        this.nodes.push({ index: index++, yaw, pitch, captured: false });
      }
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
