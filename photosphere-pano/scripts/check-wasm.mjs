// check:wasm — end-to-end OpenCV WASM stitching on a synthetic spherical
// color-chart scene (no browser, no real photos).
//
// A chromatic equirectangular chart (hue = longitude, brightness = latitude,
// 15°/45° grid, labels, random rectangles for ORB) is sampled into the
// planner's 20 photos with known rotations. Gyro priors get a +2.5° compass
// drift so the feature alignment has something to correct. The stitched
// result is compared to the chart (truth): coverage, mean abs diff, and the
// share of pixels off by >40 gray levels. Writes truth/result/diff PNGs into
// TMP/wasm-check/ for eyeballing (diff is amplified x4).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Planner, levelBasis } from '../js/planner.js';
import { basisToMat } from '../js/align.js';
import { stitchWithWasm } from '../js/wasm-stitch.js';
import { encodePNG } from './png.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, '..', 'TMP', 'wasm-check');

const EW = 2048;
const EH = 1024;
const PW = 1200;
const PH = 844;
const LONG_FOV = 95;
const DEG = Math.PI / 180;
const FOCAL = (PW / 2) / Math.tan((LONG_FOV * DEG) / 2);
const CX = PW / 2;
const CY = PH / 2;

let failures = 0;
function check(label, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
}

let seed = 42;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function hsv(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function matFromF32(cv, rows, cols, arr) {
  const m = cv.Mat.zeros(rows, cols, cv.CV_32FC1);
  m.data32F.set(arr);
  return m;
}

/** Build the truth chart: chromatic sphere + grid + labels + ORB texture. */
function makeTruth(cv) {
  const rgba = new Uint8ClampedArray(EW * EH * 4);
  const pxPerDegX = EW / 360;
  const pxPerDegY = EH / 180;
  for (let y = 0; y < EH; y += 1) {
    const latDeg = 90 - ((y + 0.5) / EH) * 180;
    const dEquator = Math.abs(latDeg) * pxPerDegY;
    for (let x = 0; x < EW; x += 1) {
      const lonDeg = ((x + 0.5) / EW) * 360 - 180;
      const hue = (lonDeg + 360) % 360;
      const [r, g, b] = hsv(hue, 0.85, 0.55 + 0.45 * ((latDeg + 90) / 180));
      // Only a few non-periodic reference lines: a dense 15° grid aliases
      // under yaw rotation and fools feature matching into wrong rotations.
      const dMeridian = Math.min(
        Math.abs(lonDeg) * pxPerDegX,
        Math.abs(Math.abs(lonDeg) - 180) * pxPerDegX,
      );
      const line = Math.min(dEquator, dMeridian);
      let cr = r, cg = g, cb = b;
      if (line < 1.0) { cr = 255; cg = 255; cb = 255; }
      const o = (y * EW + x) * 4;
      rgba[o] = cr; rgba[o + 1] = cg; rgba[o + 2] = cb; rgba[o + 3] = 255;
    }
  }
  // Deterministic high-frequency rectangles so ORB has something to bite on.
  for (let i = 0; i < 260; i += 1) {
    const rx = Math.floor(rnd() * (EW - 120));
    const ry = Math.floor(rnd() * (EH - 80));
    const rw = 20 + Math.floor(rnd() * 100);
    const rh = 16 + Math.floor(rnd() * 60);
    const [r, g, b] = hsv(rnd() * 360, 0.9, 0.5 + rnd() * 0.5);
    for (let y = ry; y < Math.min(EH, ry + rh); y += 1) {
      for (let x = rx; x < Math.min(EW, rx + rw); x += 1) {
        const o = (y * EW + x) * 4;
        rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b;
      }
    }
  }
  const mat = cv.matFromImageData({ width: EW, height: EH, data: rgba });
  for (let yaw = -180; yaw < 180; yaw += 60) {
    for (let pitch = -60; pitch <= 60; pitch += 30) {
      const x = Math.round(((yaw + 180) / 360) * EW) + 12;
      const y = Math.round(((90 - pitch) / 180) * EH) + 10;
      cv.putText(mat, `Y${yaw} P${pitch}`, new cv.Point(x, y), cv.FONT_HERSHEY_SIMPLEX,
        0.9, new cv.Scalar(255, 255, 255, 255), 2);
    }
  }
  // Copy labeled pixels back out for truth.png (same object mutates in place).
  rgba.set(mat.data);
  return mat;
}

/** Sample one pinhole photo of the chart through rotation R (world<-cam). */
function samplePhoto(cv, truth, R) {
  const mapx = new Float32Array(PW * PH);
  const mapy = new Float32Array(PW * PH);
  let k = 0;
  for (let v = 0; v < PH; v += 1) {
    const yc = -(v - CY) / FOCAL;
    for (let u = 0; u < PW; u += 1, k += 1) {
      const xc = (u - CX) / FOCAL;
      const len = Math.hypot(xc, yc, 1);
      const dx = (R[0] * xc + R[1] * yc + R[2]) / len;
      const dy = (R[3] * xc + R[4] * yc + R[5]) / len;
      const dz = (R[6] * xc + R[7] * yc + R[8]) / len;
      const lon = Math.atan2(dx, dy);
      const lat = Math.asin(clamp(dz, -1, 1));
      mapx[k] = ((lon / (2 * Math.PI)) + 0.5) * EW - 0.5;
      mapy[k] = (0.5 - lat / Math.PI) * EH - 0.5;
    }
  }
  const mx = matFromF32(cv, PH, PW, mapx);
  const my = matFromF32(cv, PH, PW, mapy);
  const photo = new cv.Mat();
  cv.remap(truth, photo, mx, my, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
  mx.delete(); my.delete();
  const image = {
    width: PW,
    height: PH,
    data: new Uint8ClampedArray(photo.data),
  };
  photo.delete();
  return image;
}

function makeMeta(node, index, driftDeg) {
  const alpha = (((-node.yaw % 360) + 360) % 360 + driftDeg + 360) % 360;
  const beta = Math.acos(-Math.sin(node.pitch * DEG)) / DEG;
  return {
    id: `synthetic-${index}`,
    sessionId: 'synthetic',
    nodeIndex: index,
    timestamp: 0,
    attitude: {
      heading: 0, alpha, beta, gamma: 0, compass: null, accuracy: null,
      rotationRate: null, acceleration: null, timestamp: 0,
    },
    screenAngle: 0,
    deviceId: 'synthetic',
    width: PW,
    height: PH,
  };
}

const cv = (() => {
  globalThis.Module = {};
  return require('../vendor/opencv.js');
})();

const started = Date.now();
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('opencv runtime init timed out')), 120000);
  cv.onRuntimeInitialized = () => { clearTimeout(timer); resolve(); };
});
console.log(`opencv ready in ${Date.now() - started} ms`);

const planner = new Planner();
const nodes = planner.nodes;
const truth = makeTruth(cv);
const truthRgba = new Uint8ClampedArray(truth.data);
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'truth.png'), encodePNG(EW, EH, truthRgba));

const sources = [];
for (let i = 0; i < nodes.length; i += 1) {
  const basis = levelBasis(nodes[i].yaw, nodes[i].pitch);
  const R = basisToMat(basis.right, basis.up, basis.forward);
  const drift = (i / (nodes.length - 1)) * 2.5 + 0.3 * Math.sin(i * 7);
  const image = samplePhoto(cv, truth, R);
  sources.push({
    meta: makeMeta(nodes[i], i, drift),
    loadImage: async () => image,
  });
}
truth.delete();
console.log(`sampled ${sources.length} photos (${PW}x${PH}) from the chart`);

const t0 = Date.now();
const result = await stitchWithWasm(cv, sources, nodes, {
  width: EW,
  longFov: LONG_FOV,
  onProgress: (message) => process.stdout.write(`\r${message}          `),
});
process.stdout.write('\n');
const stitchMs = Date.now() - t0;

fs.writeFileSync(path.join(OUT_DIR, 'result.png'), encodePNG(result.width, result.height, result.pixels));

let sum = 0;
let over40 = 0;
const diff = new Uint8ClampedArray(result.width * result.height * 4);
for (let p = 0; p < result.width * result.height; p += 1) {
  const o = p * 4;
  const dr = Math.abs(result.pixels[o] - truthRgba[o]);
  const dg = Math.abs(result.pixels[o + 1] - truthRgba[o + 1]);
  const db = Math.abs(result.pixels[o + 2] - truthRgba[o + 2]);
  const d = (dr + dg + db) / 3;
  sum += d;
  if (d > 40) over40 += 1;
  const amp = Math.min(255, d * 4);
  diff[o] = amp; diff[o + 1] = amp; diff[o + 2] = amp; diff[o + 3] = 255;
}
const meanDiff = sum / (result.width * result.height);
const over40Pct = (100 * over40) / (result.width * result.height);
fs.writeFileSync(path.join(OUT_DIR, 'diff.png'), encodePNG(result.width, result.height, diff));

console.log(`stitch ${stitchMs} ms, coverage ${(result.coverage * 100).toFixed(1)}%, ` +
  `edges ${result.edgesUsed}/${result.edgesUsed + result.edgesDropped}, ` +
  `maxCorrection ${result.maxCorrectionDeg.toFixed(2)}°`);
console.log(`diff: mean ${meanDiff.toFixed(2)}, >40: ${over40Pct.toFixed(2)}%`);

check('20 张全部参与拼接', result.used === 20 && result.skipped === 0,
  `used=${result.used} skipped=${result.skipped}`);
check('覆盖率 ≥ 95%', result.coverage >= 0.95, `${(result.coverage * 100).toFixed(1)}%`);
check('邻接匹配边保留 ≥ 25 条（足够连通全图）', result.edgesUsed >= 25,
  `used=${result.edgesUsed} dropped=${result.edgesDropped}`);
check('罗盘漂移被修正（>1°）', result.maxCorrectionDeg >= 1.0,
  `${result.maxCorrectionDeg.toFixed(2)}°`);
check('平均像素差 < 30（色谱图锐利线条下的极端压力测试）', meanDiff < 30, meanDiff.toFixed(2));
check('>40 灰度差像素 < 25%', over40Pct < 25, `${over40Pct.toFixed(2)}%`);
check('拼接耗时 < 120 秒', stitchMs < 120000, `${stitchMs} ms`);

console.log(`对比图在 ${OUT_DIR}（truth.png / result.png / diff.png）`);
console.log(failures === 0 ? 'wasm 拼接检查通过' : `${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);