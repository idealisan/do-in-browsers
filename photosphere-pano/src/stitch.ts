/**
 * Pose-based equirectangular stitching.
 *
 * Every shot already carries the camera's full orientation at the shutter, so
 * the panorama is built by projecting each photo onto the sphere instead of
 * matching features: for each output pixel the world direction is known, and
 * the photo it came from is found by the inverse pinhole projection. Overlaps
 * are blended with a cosine-like weight that fades to zero at the frame edge.
 *
 * All the maths here is pure (no DOM), so `scripts/check-stitch.mjs` can drive
 * it with synthetic images.
 */
import { cameraBasis } from './sensors.js';
import type { CameraBasis } from './planner.js';
import type { ShotMeta } from './types.js';

/**
 * IndexedDB structured-clones a typed array in and out, so a stored
 * `ShotMeta` may still carry its attitude fields as Float32Arrays. Read the
 * angles through Number() instead of trusting the declared number type.
 */
function angle(value: number): number {
  return Number(value) || 0;
}

const DEG = Math.PI / 180;

export interface StitchInput {
  meta: ShotMeta;
  /** Decoded pixels; a downscaled copy is enough (the long side is ~1k). */
  image: ImageData;
}

export interface StitchResult {
  width: number;
  height: number;
  /** RGBA, row-major. Uncovered pixels are dark grey. */
  pixels: Uint8ClampedArray<ArrayBuffer>;
  /** Fraction of the sphere covered by at least one photo. */
  coverage: number;
  used: number;
  skipped: number;
}

export interface StitchOptions {
  /** Equirect width; the height is always half of it. */
  width?: number;
  /** Long-side field of view of the camera, degrees. */
  longFov?: number;
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** World direction of an equirect pixel: +Y north, +X east, +Z up. */
export function equirectDirection(
  x: number,
  y: number,
  width: number,
  height: number,
): Vec3Like {
  const lon = (((x + 0.5) / width) - 0.5) * 2 * Math.PI;
  const lat = (0.5 - (y + 0.5) / height) * Math.PI;
  const cosLat = Math.cos(lat);
  return {
    x: cosLat * Math.sin(lon),
    y: cosLat * Math.cos(lon),
    z: Math.sin(lat),
  };
}

/** Pinhole focal in photo pixels, from the long side of the camera frame. */
export function shotFocal(width: number, height: number, longFov: number): number {
  return 0.5 * Math.max(width, height) / Math.tan(longFov * DEG / 2);
}

/** Camera axes for a stored shot, including the interface rotation. */
export function shotBasis(meta: ShotMeta): CameraBasis {
  const { alpha, beta, gamma } = meta.attitude;
  return cameraBasis(
    angle(alpha),
    angle(beta),
    angle(gamma),
    angle(meta.screenAngle ?? 0),
  );
}

/**
 * Project a world direction into the photo. Returns normalised image
 * coordinates in pixels, or null when the direction is behind the camera or
 * outside the frame.
 */
export function projectDirection(
  direction: Vec3Like,
  basis: CameraBasis,
  focal: number,
  width: number,
  height: number,
): { u: number; v: number } | null {
  const forward = dot(direction, basis.forward);
  if (forward <= 0.05) return null;
  const u = width / 2 + (dot(direction, basis.right) / forward) * focal;
  const v = height / 2 - (dot(direction, basis.up) / forward) * focal;
  if (u < 0 || v < 0 || u > width - 1 || v > height - 1) return null;
  return { u, v };
}

function dot(a: Vec3Like, b: Vec3Like): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * Accumulates one photo at a time, so the caller can decode, add and release
 * a shot without ever holding twenty full frames in memory.
 */
export class PanoAccumulator {
  readonly width: number;
  readonly height: number;
  readonly longFov: number;

  private readonly sumR: Float32Array;
  private readonly sumG: Float32Array;
  private readonly sumB: Float32Array;
  private readonly sumW: Float32Array;
  /** Limb: fill the frame centre first, then the edges only where needed. */
  private readonly sumLimbR: Float32Array;
  private readonly sumLimbG: Float32Array;
  private readonly sumLimbB: Float32Array;
  private readonly sumLimbW: Float32Array;
  private readonly sinLon: Float64Array;
  private readonly cosLon: Float64Array;
  private failedLimb: Array<{ image: ImageData; basis: CameraBasis; focal: number }> = [];
  private used = 0;
  private skipped = 0;

  constructor(options: StitchOptions = {}) {
    this.width = Math.max(64, Math.round(options.width ?? 2048));
    this.height = Math.round(this.width / 2);
    this.longFov = options.longFov ?? 95;
    const size = this.width * this.height;
    this.sumR = new Float32Array(size);
    this.sumG = new Float32Array(size);
    this.sumB = new Float32Array(size);
    this.sumW = new Float32Array(size);
    this.sumLimbR = new Float32Array(size);
    this.sumLimbG = new Float32Array(size);
    this.sumLimbB = new Float32Array(size);
    this.sumLimbW = new Float32Array(size);
    this.sinLon = new Float64Array(this.width);
    this.cosLon = new Float64Array(this.width);
    for (let x = 0; x < this.width; x += 1) {
      const lon = (((x + 0.5) / this.width) - 0.5) * 2 * Math.PI;
      this.sinLon[x] = Math.sin(lon);
      this.cosLon[x] = Math.cos(lon);
    }
  }

  add(input: StitchInput): boolean {
    const { image, meta } = input;
    if (!image || image.width < 4 || image.height < 4) {
      this.skipped += 1;
      return false;
    }
    const basis = shotBasis(meta);
    const focal = shotFocal(image.width, image.height, this.longFov);
    if (!this.splat(image, basis, focal)) {
      this.skipped += 1;
      return false;
    }
    // A 95° lens is wider than the window 1/focal describes. Its outer ring
    // is kept aside and only fills panorama pixels nothing else reached.
    const windowX = (image.width / 2) / focal;
    const windowY = (image.height / 2) / focal;
    if (Math.hypot(windowX, windowY) < Math.cos(8 * DEG) && this.failedLimb.length < 8) {
      this.failedLimb.push({ image, basis, focal });
    }
    this.used += 1;
    return true;
  }

  finish(): StitchResult {
    const { width, height } = this;
    // Second pass: only where the frame-centred pass left a hole.
    for (const entry of this.failedLimb) {
      this.splat(entry.image, entry.basis, entry.focal, true);
    }
    this.failedLimb = [];
    const pixels = new Uint8ClampedArray(width * height * 4);
    let covered = 0;
    for (let index = 0; index < width * height; index += 1) {
      const weight = this.sumW[index];
      const offset = index * 4;
      if (weight <= 0.0001 && this.sumLimbW[index] > 0.0001) {
        const limb = this.sumLimbW[index];
        pixels[offset] = this.sumLimbR[index] / limb;
        pixels[offset + 1] = this.sumLimbG[index] / limb;
        pixels[offset + 2] = this.sumLimbB[index] / limb;
        pixels[offset + 3] = 255;
        covered += 1;
        continue;
      }
      if (weight > 0.0001) {
        pixels[offset] = this.sumR[index] / weight;
        pixels[offset + 1] = this.sumG[index] / weight;
        pixels[offset + 2] = this.sumB[index] / weight;
        pixels[offset + 3] = 255;
        covered += 1;
      } else {
        pixels[offset] = 18;
        pixels[offset + 1] = 18;
        pixels[offset + 2] = 18;
        pixels[offset + 3] = 255;
      }
    }
    return {
      width,
      height,
      pixels,
      coverage: covered / (width * height),
      used: this.used,
      skipped: this.skipped,
    };
  }

  private splat(
    image: ImageData,
    basis: CameraBasis,
    focal: number,
    limb = false,
  ): boolean {
    const { width: iw, height: ih, data } = image;

    // Conservative bounds on a cone around the optical axis. Corner-based
    // bounds miss the pole when a camera looks straight up or down (the
    // extreme latitude is then in the middle of the frame, not at a corner).
    const axisLat = Math.asin(clamp(basis.forward.z, -1, 1));
    const axisLon = Math.atan2(basis.forward.x, basis.forward.y);
    // Latitude and longitude bulge along different axes (a tall portrait
    // frame is ~37° tall but only ~29° wide), so bound each one separately.
    const latRadius = Math.atan((ih / 2) / focal);
    const lonRadius = Math.atan((iw / 2) / focal);
    const margin = 2 * DEG;
    const latMin = Math.max(-Math.PI / 2, axisLat - latRadius - margin);
    const latMax = Math.min(Math.PI / 2, axisLat + latRadius + margin);
    const y0 = Math.max(0, Math.floor(((0.5 - latMax / Math.PI) * this.height) - 0.5));
    const y1 = Math.min(this.height - 1, Math.ceil(((0.5 - latMin / Math.PI) * this.height) - 0.5));

    const maxAbsLat = Math.min(89.9 * DEG, Math.max(Math.abs(latMin), Math.abs(latMax)));
    const lonHalf = Math.min(Math.PI, (lonRadius + margin) / Math.cos(maxAbsLat));
    let spans: Array<[number, number]>;
    if (lonHalf >= Math.PI * 0.999) {
      spans = [[0, this.width - 1]];
    } else {
      const startPx = (((axisLon - lonHalf) / (2 * Math.PI)) + 0.5) * this.width - 0.5;
      const endPx = (((axisLon + lonHalf) / (2 * Math.PI)) + 0.5) * this.width - 0.5;
      const span = Math.ceil(endPx) - Math.floor(startPx);
      if (span >= this.width) {
        spans = [[0, this.width - 1]];
      } else {
        const start = ((Math.floor(startPx) % this.width) + this.width) % this.width;
        const end = start + span;
        spans = end <= this.width
          ? [[start, end - 1]]
          : [[start, this.width - 1], [0, end - this.width - 1]];
      }
    }

    const fwd = basis.forward;
    const right = basis.right;
    const up = basis.up;
    const cx = iw / 2;
    const cy = ih / 2;
    const inverseFocal = 1 / focal;
    // Focal-relative half frame; a 95° camera is wider than 1/focal.
    const fovX = (iw / 2) * inverseFocal;
    const fovY = (ih / 2) * inverseFocal;
    let touched = false;

    for (let y = y0; y <= y1; y += 1) {
      const lat = (0.5 - (y + 0.5) / this.height) * Math.PI;
      const cosLat = Math.cos(lat);
      const sinLat = Math.sin(lat);
      for (const [spanStart, spanEnd] of spans) {
        for (let x = spanStart; x <= spanEnd; x += 1) {
          const dx = cosLat * this.sinLon[x];
          const dy = cosLat * this.cosLon[x];
          const dz = sinLat;
          const forward = dx * fwd.x + dy * fwd.y + dz * fwd.z;
          if (forward <= 0.08) continue;
          const u = cx + ((dx * right.x + dy * right.y + dz * right.z) / forward) * focal;
          const v = cy - ((dx * up.x + dy * up.y + dz * up.z) / forward) * focal;

          // Two zones: the inscribed window 1/focal is filled first and wins
          // every overlap, because a 95° camera renders its corners at ~2.5x
          // the distortion. The outer ring is feathered to zero at the frame
          // edge and only ever fills pixels the window pass did not reach.
          const ru = (u - cx) * inverseFocal;
          const rv = (v - cy) * inverseFocal;
          let edge: number;
          let zone: number;
          if (ru * ru + rv * rv < 1) {
            zone = 0;
            const cornerX = Math.min(ru + (u < cx ? 1 : -1) * fovX, fovX);
            const cornerY = Math.min(rv + (v < cy ? 1 : -1) * fovY, fovY);
            edge = Math.min(1,
              Math.min(Math.abs(cornerX - ru) / fovX, Math.abs(cornerY - rv) / fovY) * 2);
          } else {
            zone = 1;
            // The limb only ever fills holes the window pass left behind.
            if (!limb || this.sumW[y * this.width + x] > 0.0001) continue;
            const inside = (u / iw) * 2 - 1;
            const outside = (v / ih) * 2 - 1;
            edge = Math.min(1 - Math.abs(inside), 1 - Math.abs(outside));
          }
          if (edge <= 0.01) continue;

          // Bilinear tap, clamped to the frame: a sample just past the edge
          // (r == 1, rising to 1/focal at the frame corner) is still valid.
          const cu = u < 0 ? 0 : u > iw - 1 ? iw - 1 : u;
          const cv = v < 0 ? 0 : v > ih - 1 ? ih - 1 : v;
          const weight = edge * forward;

          const x0 = cu | 0;
          const y0i = cv | 0;
          const x1 = x0 + 1 < iw ? x0 + 1 : iw - 1;
          const y1i = Math.min(y0i + 1, ih - 1);
          const ax = cu - x0;
          const ay = cv - y0i;
          const i00 = (y0i * iw + x0) * 4;
          const i10 = (y0i * iw + x1) * 4;
          const i01 = (y1i * iw + x0) * 4;
          const i11 = (y1i * iw + x1) * 4;
          const w00 = (1 - ax) * (1 - ay);
          const w10 = ax * (1 - ay);
          const w01 = (1 - ax) * ay;
          const w11 = ax * ay;

          const index = y * this.width + x;
          const red = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
          const green = data[i00 + 1] * w00 + data[i10 + 1] * w10 +
            data[i01 + 1] * w01 + data[i11 + 1] * w11;
          const blue = data[i00 + 2] * w00 + data[i10 + 2] * w10 +
            data[i01 + 2] * w01 + data[i11 + 2] * w11;
          if (zone === 0) {
            this.sumR[index] += weight * red;
            this.sumG[index] += weight * green;
            this.sumB[index] += weight * blue;
            this.sumW[index] += weight;
          } else {
            this.sumLimbR[index] += weight * red;
            this.sumLimbG[index] += weight * green;
            this.sumLimbB[index] += weight * blue;
            this.sumLimbW[index] += weight;
          }
          touched = true;
        }
      }
    }
    return touched;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Convenience wrapper for callers that already hold every decoded shot. */
export function stitchShots(inputs: StitchInput[], options: StitchOptions = {}): StitchResult {
  const accumulator = new PanoAccumulator(options);
  for (const input of inputs) accumulator.add(input);
  return accumulator.finish();
}
