/**
 * Pose-based equirectangular stitching.
 *
 * Every shot already carries the camera's full orientation at the shutter, so
 * the panorama is built by projecting each photo onto the sphere instead of
 * matching features: for each output pixel the world direction is known, and
 * the photo it came from is found by the inverse pinhole projection.
 *
 * A plain weighted average leaves visible seams: neighbouring shots differ in
 * exposure (auto exposure changes per frame) and each lens darkens towards its
 * corners. So the accumulation runs in two stages. `add()` splats the
 * window-pass pixels (plus the limb pixels no window reached) into one layer
 * per shot. `finish()` first solves a per-shot exposure factor so overlapping
 * pixels agree, then dissolves what is left with a multiband Laplacian
 * pyramid: the low frequencies (where the remaining falloff and glare live)
 * cross over a wide region, so no seam line is left to see.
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

/** One contributing shot inside an accumulation cell. */
interface CellHit {
  /** Index into the shot table. */
  shot: number;
  weight: number;
  red: number;
  green: number;
  blue: number;
  /** Frame-edge distance: 1 at the frame centre, ~0 at the window border. */
  edge: number;
}

/**
 * Accumulates one photo at a time, so the caller can decode, add and release
 * a shot without ever holding twenty full frames in memory.
 */
export class PanoAccumulator {
  readonly width: number;
  readonly height: number;
  readonly longFov: number;

  /** Per-cell list of shots covering it; null where nothing landed. */
  private readonly hits: Array<CellHit[] | null>;
  /** Shot table: index -> count of cells it covers. */
  private readonly shotCells: number[] = [];
  private readonly sinLon: Float64Array;
  private readonly cosLon: Float64Array;
  /** Limb pixels: they only fill cells the window pass left empty. */
  private readonly limbR: Float32Array<ArrayBuffer>;
  private readonly limbG: Float32Array<ArrayBuffer>;
  private readonly limbB: Float32Array<ArrayBuffer>;
  private readonly limbW: Float32Array<ArrayBuffer>;
  private failedLimb: Array<{ image: ImageData; basis: CameraBasis; focal: number }> = [];
  private used = 0;
  private skipped = 0;

  constructor(options: StitchOptions = {}) {
    this.width = Math.max(64, Math.round(options.width ?? 2048));
    this.height = Math.round(this.width / 2);
    this.longFov = options.longFov ?? 95;
    const size = this.width * this.height;
    this.hits = new Array(size).fill(null);
    this.limbR = new Float32Array(size);
    this.limbG = new Float32Array(size);
    this.limbB = new Float32Array(size);
    this.limbW = new Float32Array(size);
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
    const shot = this.shotCells.length;
    this.shotCells.push(0);
    if (!this.splat(image, basis, focal, shot)) {
      this.shotCells.pop();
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

  /** Number of shots accepted so far. */
  get shotCount(): number {
    return this.shotCells.length;
  }

  finish(): StitchResult {
    const { width, height } = this;
    // Second pass: only where the frame-centred pass left a hole.
    for (const entry of this.failedLimb) {
      this.splat(entry.image, entry.basis, entry.focal, -1, true);
    }
    this.failedLimb = [];

    const shots = this.shotCells.length;
    // Overlap samples: one per panorama cell, listing the shots that see it
    // and the mean colour each recorded there. Only cells where two or more
    // shots meet say anything about their relative brightness.
    const samples: OverlapSample[] = [];
    const cellSums: Array<Map<number, [number, number]> | null> = [];
    for (let index = 0; index < width * height; index += 1) {
      const list = this.hits[index];
      if (!list || list.length < 2) continue;
      const x = index % width;
      const y = (index - x) / width;
      // A modest grid: the exposure system only needs the mean brightness of a
      // region, not per-pixel detail.
      const cell = Math.min(SAMPLE_GRID - 1, Math.floor((y / height) * SAMPLE_GRID)) * SAMPLE_GRID +
        Math.min(SAMPLE_GRID - 1, Math.floor((x / width) * SAMPLE_GRID));
      let bucket = cellSums[cell];
      if (!bucket) {
        bucket = new Map();
        cellSums[cell] = bucket;
      }
      for (const hit of list) {
        const value = (hit.red + hit.green + hit.blue) / 3;
        const entry = bucket.get(hit.shot);
        if (entry) {
          entry[0] += value;
          entry[1] += 1;
        } else {
          bucket.set(hit.shot, [value, 1]);
        }
      }
    }
    for (const bucket of cellSums) {
      if (!bucket || bucket.size < 2) continue;
      const hits: OverlapSample['hits'] = [];
      bucket.forEach(([sum, count], shot) => {
        hits.push({ shot, value: sum / count });
      });
      samples.push({ hits });
    }
    const exposures = solveExposure(samples, shots).exposures;

    // One layer per shot: the mosaic as that shot sees it (exposure corrected,
    // feathered towards its frame centre), and the mask saying where it is.
    const colorLayers: Float32Array<ArrayBuffer>[] = [];
    const maskLayers: Float32Array<ArrayBuffer>[] = [];
    for (let s = 0; s < shots; s += 1) {
      colorLayers.push(new Float32Array(width * height * 4));
      maskLayers.push(new Float32Array(width * height));
    }
    const uncovered: Float32Array<ArrayBuffer> = new Float32Array(width * height * 3);
    let covered = 0;
    for (let index = 0; index < width * height; index += 1) {
      const list = this.hits[index];
      const offset = index * 3;
      if (!list || list.length === 0) {
        if (this.limbW[index] > 0.0001) {
          const w = this.limbW[index];
          uncovered[offset] = this.limbR[index] / w;
          uncovered[offset + 1] = this.limbG[index] / w;
          uncovered[offset + 2] = this.limbB[index] / w;
          covered += 1;
        }
        continue;
      }
      covered += 1;
      for (const hit of list) {
        // The feather lives in the mask only. Putting it in the colour as well
        // would make the normalised result sum(edge^2 * c) / sum(edge^2),
        // which still darkens a lone shot towards its frame edge.
        // Exposure only; the remaining falloff is left to the multiband blend.
        const gain = Math.exp(exposures[hit.shot]);
        const feather = hit.edge * hit.weight;
        const color = colorLayers[hit.shot];
        // Layers are stored RGBA so the pyramid can use them without copying
        // them into a new buffer each level.
        const c4 = index * 4;
        color[c4] += hit.red * gain;
        color[c4 + 1] += hit.green * gain;
        color[c4 + 2] += hit.blue * gain;
        color[c4 + 3] = 1;
        maskLayers[hit.shot][index] += feather;
      }
    }

    const blended: Float32Array<ArrayBuffer> = new Float32Array(width * height * 3);
    blendLayers(colorLayers, maskLayers, uncovered, width, height, blended);

    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
      const offset = index * 3;
      const out = index * 4;
      if (covered > 0 && (blended[offset] || blended[offset + 1] || blended[offset + 2])) {
        pixels[out] = blended[offset];
        pixels[out + 1] = blended[offset + 1];
        pixels[out + 2] = blended[offset + 2];
      } else {
        pixels[out] = 18;
        pixels[out + 1] = 18;
        pixels[out + 2] = 18;
      }
      pixels[out + 3] = 255;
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
    shot: number,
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
    let cells = 0;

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
            if (!limb) continue;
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
          if (zone === 1) {
            // The limb never competes with a window pixel.

            if (this.hits[index] !== null) continue;
            this.limbR[index] += weight * red;
            this.limbG[index] += weight * green;
            this.limbB[index] += weight * blue;
            this.limbW[index] += weight;
          } else {
            let cell = this.hits[index];
            if (!cell) {
              cell = [];
              this.hits[index] = cell;
            }
            cell.push({ shot, weight, red, green, blue, edge });
            cells += 1;
          }
          touched = true;
        }
      }
    }
    if (shot >= 0) this.shotCells[shot] = cells;
    return touched;
  }
}

/**
 * Solve one exposure factor per shot so that overlapping pixels agree.
 *
 * This deliberately models only a per-shot scale, not the lens falloff: a
 * radial falloff and a per-shot exposure are algebraically the same thing when
 * every shot only sees one radius per direction, so the data cannot separate
 * them. A joint falloff solve was tried and made the panorama flatter and
 * greyer, and a curved model fitted the whole frame into a dark centre. What
 * falloff is left over is a low-frequency difference between neighbouring
 * shots, and the multiband blend below absorbs it by cross-fading those
 * frequencies over a wide region instead of trying to solve it.
 *
 * The system is least squares on the log differences between every pair of
 * shots that share a panorama cell, solved by damped Gauss-Seidel. A shot that
 * meets several others inherits their common exposure through the chain, and
 * gains are clamped so a badly conditioned solve cannot invert a frame.
 */
export interface OverlapSample {
  /** One entry per shot present in the cell. */
  hits: Array<{ shot: number; value: number }>;
}

/** Panorama cells used to average overlapping shots before solving. */
export const SAMPLE_GRID = 6;

export function solveExposure(
  samples: OverlapSample[],
  shotCount: number,
  iterations = 200,
): { exposures: Float32Array } {
  const n = shotCount;
  const sums = new Float64Array(n * n);
  const rhs = new Float64Array(n);
  const logOf = (value: number) => Math.log(Math.max(1, value));
  for (const sample of samples) {
    const list = sample.hits;
    if (!list || list.length < 2) continue;
    for (let a = 0; a < list.length; a += 1) {
      for (let b = a + 1; b < list.length; b += 1) {
        const first = list[a];
        const second = list[b];
        // Want log(first) + e_first == log(second) + e_second.
        const target = logOf(second.value) - logOf(first.value);
        const i = first.shot;
        const j = second.shot;
        sums[i * n + i] += 1;
        sums[j * n + j] += 1;
        sums[i * n + j] -= 1;
        sums[j * n + i] -= 1;
        rhs[i] += target;
        rhs[j] -= target;
      }
    }
  }
  // A small ridge keeps a shot with little overlap well posed.
  for (let i = 0; i < n; i += 1) sums[i * n + i] += 0.05;
  const x = new Float64Array(n);
  const relaxation = 0.6;
  for (let pass = 0; pass < iterations; pass += 1) {
    let change = 0;
    for (let i = 0; i < n; i += 1) {
      let acc = rhs[i];
      for (let j = 0; j < n; j += 1) {
        if (j !== i) acc -= sums[i * n + j] * x[j];
      }
      const diag = sums[i * n + i];
      if (diag > 1e-9) {
        const next = acc / diag;
        change = Math.max(change, Math.abs(next - x[i]));
        x[i] += relaxation * (next - x[i]);
      }
    }
    if (change < 1e-7) break;
  }
  // Keep the average exposure at one: the panorama's overall brightness should
  // not drift with the solve, only the relative balance between shots.
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += x[i];
  mean /= Math.max(1, n);
  const exposures = new Float32Array(n);
  for (let i = 0; i < n; i += 1) exposures[i] = clamp(x[i] - mean, -0.35, 0.35);
  return { exposures };
}

/**
 * Multiband seam removal.
 *
 * A plain weighted average of the overlapping shots leaves a visible band
 * wherever their brightness differs, and a short cross-fade leaves a hard
 * line. Blending each frequency band with its own width fixes both: the low
 * frequencies (where exposure, lens falloff and sky glare live) cross over a
 * wide region, so they change so gradually the eye cannot find the seam, while
 * the high frequencies (detail) keep a narrow transition and stay sharp.
 *
 * Each shot contributes a layer that is exactly its pixels wherever it has
 * weight. For every pyramid level the layers are averaged with that level's
 * masks to give `blend(level)`. The classic Laplacian collapse is
 *
 *   result(level) = blend(level) + upsample(result(level + 1)) - upsample(blend(level + 1))
 *
 * which at level 0 keeps wide transitions in the averages of the coarse levels
 * and narrow ones in the detail, and still reproduces a single shot exactly.
 */
const BLEND_LEVELS = 5;

function blendLayers(
  colorLayers: Float32Array<ArrayBuffer>[],
  maskLayers: Float32Array<ArrayBuffer>[],
  uncovered: Float32Array<ArrayBuffer>,
  width: number,
  height: number,
  out: Float32Array<ArrayBuffer>,
): void {
  const size = width * height;
  const shots = colorLayers.length;
  const dims: Array<[number, number]> = [[width, height]];
  for (let level = 1; level <= BLEND_LEVELS; level += 1) {
    const [sw, sh] = dims[level - 1];
    if (sw < 16 || sh < 8) break;
    dims.push([Math.max(1, Math.ceil(sw / 2)), Math.max(1, Math.ceil(sh / 2))]);
  }
  const levels = dims.length;

  // Stream the pyramid instead of keeping every level of every shot alive:
  // a 2048-wide panorama with 20 shots would otherwise hold hundreds of
  // megabytes of float layers and spend most of its time in the GC.
  //
  // `current` is this shot's layer at the level being blended, `masks` its
  // mask; both are downsampled in place for the next level. Each shot's
  // blended coverage is written into `sum*` arrays per level.
  const sums: Array<{
    r: Float32Array<ArrayBuffer>;
    g: Float32Array<ArrayBuffer>;
    b: Float32Array<ArrayBuffer>;
    w: Float32Array<ArrayBuffer>;
  }> = dims.map(([w, h]) => ({
    r: new Float32Array(w * h),
    g: new Float32Array(w * h),
    b: new Float32Array(w * h),
    w: new Float32Array(w * h),
  }));
  for (let shot = 0; shot < shots; shot += 1) {
    let current: Float32Array<ArrayBuffer> = colorLayers[shot];
    let mask: Float32Array<ArrayBuffer> = maskLayers[shot];
    for (let level = 0; level < levels; level += 1) {
      const [w, h] = dims[level];
      const sum = sums[level];
      for (let index = 0; index < w * h; index += 1) {
        const weight = mask[index];
        if (weight <= 0) continue;
        const o = index * 4;
        sum.r[index] += current[o] * weight;
        sum.g[index] += current[o + 1] * weight;
        sum.b[index] += current[o + 2] * weight;
        sum.w[index] += weight;
      }
      if (level === levels - 1) break;
      const [nw, nh] = dims[level + 1];
      current = downsampleRGBA(current, w, h, nw, nh);
      mask = downsampleMask(mask, w, h, nw, nh);
    }
  }

  // Normalise every level into a blended image.
  const blends: Float32Array<ArrayBuffer>[] = dims.map(([w, h], level) => {
    const sum = sums[level];
    const blended: Float32Array<ArrayBuffer> = new Float32Array(w * h * 4);
    for (let index = 0; index < w * h; index += 1) {
      const total = sum.w[index];
      if (total <= 1e-6) continue;
      const o = index * 4;
      blended[o] = sum.r[index] / total;
      blended[o + 1] = sum.g[index] / total;
      blended[o + 2] = sum.b[index] / total;
      blended[o + 3] = 1;
    }
    return blended;
  });

  // Laplacian collapse, coarse to fine:
  //   result(level) = blend(level) + upsample(result(level + 1))
  //                   - upsample(blend(level + 1))
  let result = blends[levels - 1];
  let resultWidth = dims[levels - 1][0];
  let resultHeight = dims[levels - 1][1];
  for (let level = levels - 2; level >= 0; level -= 1) {
    const [w, h] = dims[level];
    const [cw, ch] = dims[level + 1];
    const collapsedUp = upsampleRGBA(result, resultWidth, resultHeight, w, h);
    const coarseUp = upsampleRGBA(blends[level + 1], cw, ch, w, h);
    const fine = blends[level];
    const merged: Float32Array<ArrayBuffer> = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h * 4; i += 1) merged[i] = collapsedUp[i] + fine[i] - coarseUp[i];
    for (let index = 0; index < w * h; index += 1) merged[index * 4 + 3] = 1;
    result = merged;
    resultWidth = w;
    resultHeight = h;
  }

  for (let index = 0; index < size; index += 1) {
    const o = index * 4;
    if (result[o + 3] > 0) {
      out[index * 3] = result[o];
      out[index * 3 + 1] = result[o + 1];
      out[index * 3 + 2] = result[o + 2];
    } else if (uncovered[index * 3] || uncovered[index * 3 + 1] || uncovered[index * 3 + 2]) {
      out[index * 3] = uncovered[index * 3];
      out[index * 3 + 1] = uncovered[index * 3 + 1];
      out[index * 3 + 2] = uncovered[index * 3 + 2];
    }
  }
}

/**
 * 2x2 box downsample of an RGBA float image.
 *
 * The size is fixed at `ceil(w/2) x ceil(h/2)` so the pyramid is always
 * exactly two-to-one: a `round(w/2)` size would make downsample and upsample
 * disagree on where pixel centres fall, and the collapse step then leaves
 * periodic stripes across the panorama.
 */
function downsampleRGBA(
  source: Float32Array<ArrayBuffer>,
  width: number,
  height: number,
  nextWidth: number,
  nextHeight: number,
): Float32Array<ArrayBuffer> {
  const out: Float32Array<ArrayBuffer> = new Float32Array(nextWidth * nextHeight * 4);
  for (let y = 0; y < nextHeight; y += 1) {
    const sy0 = Math.min(height - 1, y * 2);
    const sy1 = Math.min(height - 1, y * 2 + 1);
    for (let x = 0; x < nextWidth; x += 1) {
      const sx0 = Math.min(width - 1, x * 2);
      const sx1 = Math.min(width - 1, x * 2 + 1);
      const o = (y * nextWidth + x) * 4;
      const i00 = (sy0 * width + sx0) * 4;
      const i10 = (sy0 * width + sx1) * 4;
      const i01 = (sy1 * width + sx0) * 4;
      const i11 = (sy1 * width + sx1) * 4;
      for (let c = 0; c < 4; c += 1) {
        out[o + c] = (source[i00 + c] + source[i10 + c] + source[i01 + c] + source[i11 + c]) / 4;
      }
    }
  }
  return out;
}

/** 2x2 box downsample of a single-channel weight mask. */
function downsampleMask(
  source: Float32Array<ArrayBuffer>,
  width: number,
  height: number,
  nextWidth: number,
  nextHeight: number,
): Float32Array<ArrayBuffer> {
  const out: Float32Array<ArrayBuffer> = new Float32Array(nextWidth * nextHeight);
  for (let y = 0; y < nextHeight; y += 1) {
    const sy0 = Math.min(height - 1, y * 2);
    const sy1 = Math.min(height - 1, y * 2 + 1);
    for (let x = 0; x < nextWidth; x += 1) {
      const sx0 = Math.min(width - 1, x * 2);
      const sx1 = Math.min(width - 1, x * 2 + 1);
      out[y * nextWidth + x] = (source[sy0 * width + sx0] + source[sy0 * width + sx1] +
        source[sy1 * width + sx0] + source[sy1 * width + sx1]) / 4;
    }
  }
  return out;
}

/** Bilinear upsample of an RGBA float image. */
/** Nearest-replica 2x2 upsample: the exact adjoint of the box downsample. */
/**
 * Bilinear 2x upsample with centre-aligned taps.
 *
 * Coarse pixel `k` covers fine pixels `2k` and `2k+1`, so its centre sits
 * between them. Sampling the fine grid at `(x + 0.5) / 2 - 0.5` keeps the
 * down/up pair consistent and lets the Laplacian collapse reconstruct a
 * single shot without grid stripes.
 */
function upsampleRGBA(
  source: Float32Array<ArrayBuffer>,
  width: number,
  height: number,
  nextWidth: number,
  nextHeight: number,
): Float32Array<ArrayBuffer> {
  const out: Float32Array<ArrayBuffer> = new Float32Array(nextWidth * nextHeight * 4);
  for (let y = 0; y < nextHeight; y += 1) {
    const sy = Math.min(height - 1, Math.max(0, ((y + 0.5) / 2) - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < nextWidth; x += 1) {
      const sx = Math.min(width - 1, Math.max(0, ((x + 0.5) / 2) - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const o = (y * nextWidth + x) * 4;
      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;
      for (let c = 0; c < 4; c += 1) {
        out[o + c] =
          (source[i00 + c] * (1 - fx) + source[i10 + c] * fx) * (1 - fy) +
          (source[i01 + c] * (1 - fx) + source[i11 + c] * fx) * fy;
      }
    }
  }
  return out;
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
