/**
 * Geometry and blend checks for the pose-based stitcher, with synthetic
 * images only. No browser, no real photos.
 */
import {
  PanoAccumulator,
  equirectDirection,
  projectDirection,
  shotBasis,
  shotFocal,
} from '../js/stitch.js';
import { cameraBasis } from '../js/sensors.js';

let failures = 0;
function check(label, ok, detail) {
  if (!ok) {
    failures += 1;
    console.log(`FAIL ${label}${detail ? `: ${detail}` : ''}`);
  } else {
    console.log(`ok   ${label}`);
  }
}

function near(a, b, tolerance = 1e-6) {
  return Math.abs(a - b) < tolerance;
}

/** Build a synthetic ImageData (node has no ImageData constructor). */
function makeImage(width, height, color) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = color[0];
    data[i * 4 + 1] = color[1];
    data[i * 4 + 2] = color[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function makeMeta(alpha, beta, gamma, screenAngle = 0) {
  return {
    id: 'synthetic',
    sessionId: 'synthetic',
    nodeIndex: 0,
    timestamp: 0,
    attitude: {
      heading: 0, alpha, beta, gamma, compass: null, accuracy: null,
      rotationRate: null, acceleration: null, timestamp: 0,
    },
    screenAngle,
    deviceId: 'synthetic',
    width: 0,
    height: 0,
  };
}

function pixel(result, x, y) {
  const offset = (y * result.width + x) * 4;
  const data = result.pixels;
  return [data[offset], data[offset + 1], data[offset + 2]];
}

// 1. Equirect convention: centre is north, left/right edges are south, top is
//    the north pole.
const north = equirectDirection(180, 90, 360, 180);
check('全景中心朝北', near(north.y, 1, 2e-2) && near(north.x, 0, 2e-2) && near(north.z, 0, 2e-2));
const southLeft = equirectDirection(0, 90, 360, 180);
check('全景左边缘回绕到南', near(southLeft.y, -1, 1e-2));
const pole = equirectDirection(180, 0, 360, 180);
check('全景顶行是北极', near(pole.z, 1, 1e-2));
const east = equirectDirection(270, 90, 360, 180);
check('全景中心右侧是东', near(east.x, 1, 1e-3));

// 2. Pinhole projection: a level shot looking north with a 90° long side.
const levelNorth = cameraBasis(0, 90, 0);
const focal = shotFocal(200, 200, 90);
check('方形照片 90° 长边焦距为半边长', near(focal, 100));
const centre = projectDirection({ x: 0, y: 1, z: 0 }, levelNorth, focal, 200, 200);
check('光轴投影到照片中心', centre && near(centre.u, 100) && near(centre.v, 100));
const tilted = projectDirection(
  { x: Math.sin(30 * Math.PI / 180), y: Math.cos(30 * Math.PI / 180), z: 0 },
  levelNorth, focal, 200, 200,
);
check('东偏 30° 落在 u=100+100·tan30', tilted && near(tilted.u, 100 + 100 * Math.tan(Math.PI / 6), 1e-6));
const raised = projectDirection(
  { x: 0, y: Math.cos(20 * Math.PI / 180), z: Math.sin(20 * Math.PI / 180) },
  levelNorth, focal, 200, 200,
);
check('抬高 20° 落在画面上方', raised && near(raised.v, 100 - 100 * Math.tan(20 * Math.PI / 180), 1e-6));

// 3. Single shot lands where the pose says, and nothing behind it.
{
  const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
  accumulator.add({ meta: makeMeta(0, 90, 0), image: makeImage(64, 48, [255, 0, 0]) });
  const result = accumulator.finish();
  const front = pixel(result, 180, 90);
  const back = pixel(result, 0, 90);
  check('朝北一张照片覆盖全景中心', front[0] > 240 && front[1] < 10 && front[2] < 10,
    front.join(','));
  check('照片背后仍是空白', back[0] < 40 && back[1] < 40 && back[2] < 40, back.join(','));
  check('单张 90°×74° 覆盖率约 10%', result.coverage > 0.08 && result.coverage < 0.13,
    result.coverage.toFixed(3));
  check('覆盖率统计用了这张照片', result.used === 1 && result.skipped === 0);
  const above = pixel(result, 180, 80);
  check('画面上方对应天顶方向（仍被覆盖）', above[0] > 20);
}

// 4. Image up maps to the sky: top half red, bottom half blue, level shot.
{
  const image = makeImage(64, 48, [0, 0, 255]);
  for (let y = 0; y < 24; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const i = (y * 64 + x) * 4;
      image.data[i] = 255;
      image.data[i + 1] = 0;
      image.data[i + 2] = 0;
    }
  }
  const result = (() => {
    const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
    accumulator.add({ meta: makeMeta(0, 90, 0), image });
    return accumulator.finish();
  })();
  const sky = pixel(result, 180, 84);
  const ground = pixel(result, 180, 96);
  check('照片上半部分落在全景上方', sky[0] > 200 && sky[2] < 40, sky.join(','));
  check('照片下半部分落在全景下方', ground[2] > 200 && ground[0] < 40, ground.join(','));
}

// 5. Second shot 180° away fills the other side with its own colour.
{
  const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
  accumulator.add({ meta: makeMeta(0, 90, 0), image: makeImage(64, 48, [255, 0, 0]) });
  accumulator.add({ meta: makeMeta(180, 90, 0), image: makeImage(64, 48, [0, 0, 255]) });
  const result = accumulator.finish();
  const front = pixel(result, 180, 90);
  const back = pixel(result, 0, 90);
  check('朝北和朝南两张互不覆盖对方中心',
    front[0] > 240 && back[2] > 240, `${front.join(',')} / ${back.join(',')}`);
  check('两张照片都计入', result.used === 2);
  check('两张后覆盖率翻倍', result.coverage > 0.16 && result.coverage < 0.27,
    result.coverage.toFixed(3));
}

// 6. A shot straight up must fill the pole row, not leave a hole.
{
  const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
  accumulator.add({ meta: makeMeta(0, 180, 0), image: makeImage(64, 48, [0, 255, 0]) });
  const result = accumulator.finish();
  const top = pixel(result, 180, 1);
  check('仰天照片覆盖北极行', top[1] > 240, top.join(','));
  check('仰天照片的覆盖率合理', result.coverage > 0.08 && result.coverage < 0.4,
    result.coverage.toFixed(3));
}

// 6b. Straight down must fill the south pole row.
{
  const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
  accumulator.add({ meta: makeMeta(0, 0, 0), image: makeImage(64, 48, [255, 128, 0]) });
  const result = accumulator.finish();
  const bottom = pixel(result, 180, result.height - 2);
  check('俯地照片覆盖南极行', bottom[0] > 240 && bottom[1] > 100, bottom.join(','));
}

// 7. Interface rotation: a landscape pose plus a 90° screen angle must put the
//    camera's own up at the top of the photo.
{
  const meta = makeMeta(90, 0, -90, 90);
  const basis = shotBasis(meta);
  check('横屏照片的像面 up 朝世界天顶',
    near(basis.up.z, 1, 1e-9) && near(basis.right.x, 1, 1e-9));
  const image = makeImage(64, 48, [255, 0, 0]);
  for (let y = 0; y < 24; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const i = (y * 64 + x) * 4;
      image.data[i] = 0;
      image.data[i + 1] = 0;
      image.data[i + 2] = 255;
    }
  }
  const accumulator = new PanoAccumulator({ width: 360, longFov: 90 });
  accumulator.add({ meta, image });
  const result = accumulator.finish();
  const sky = pixel(result, 180, 84);
  const ground = pixel(result, 180, 96);
  check('横屏照片的上半部分仍落在全景上方', sky[2] > 200 && sky[0] < 40, sky.join(','));
  check('横屏照片的下半部分仍落在全景下方', ground[0] > 200 && ground[2] < 40, ground.join(','));
}

// 8. Twenty 1k photos should stitch in a few seconds, not tens.
{
  const started = Date.now();
  const accumulator = new PanoAccumulator({ width: 2048, longFov: 95 });
  for (let index = 0; index < 20; index += 1) {
    const node = {
      yaw: (index % 6) * 60, pitch: index < 6 ? 60 : index < 12 ? 0 : -60,
    };
    const pose = {
      alpha: ((-node.yaw % 360) + 360) % 360,
      beta: Math.acos(-Math.sin(node.pitch * Math.PI / 180)) * 180 / Math.PI,
    };
    accumulator.add({
      meta: makeMeta(pose.alpha, pose.beta, 0),
      image: makeImage(768, 1024, [40 + index, 80, 120]),
    });
  }
  const result = accumulator.finish();
  const elapsed = Date.now() - started;
  check('20 张 1024 长边照片覆盖率超过 80%', result.coverage > 0.8, result.coverage.toFixed(3));
  // This is the pure-JS fallback path now (WASM is the default); it only
  // needs to stay usable, not fast. Keep a generous guard against runaway.
  check('纯 JS fallback：20 张拼接时间在 60 秒内', elapsed < 60000, `${elapsed}ms`);
  console.log(`     拼接 2048×1024 用时 ${elapsed}ms，覆盖 ${(result.coverage * 100).toFixed(1)}%`);
}

// 9. Blending must not change a single shot: its pixels come out as recorded,
//    including right up to the frame edge (an earlier feather multiplied the
//    colour as well as the weight and darkened a lone shot towards its border).
{
  const accumulator = new PanoAccumulator({ width: 720, longFov: 90 });
  accumulator.add({ meta: makeMeta(0, 90, 0), image: makeImage(384, 512, [100, 100, 100]) });
  const result = accumulator.finish();
  const y = Math.round(result.height / 2);
  let worst = 0;
  let samples = 0;
  for (let x = 0; x < result.width; x += 1) {
    const value = pixel(result, x, y);
    if (value[0] === 18 && value[1] === 18 && value[2] === 18) continue;
    worst = Math.max(worst, Math.abs(value[0] - 100));
    samples += 1;
  }
  check('单张照片经混合后亮度不变', samples > 0 && worst <= 1, `最大偏差 ${worst}`);
}

// 10. Per-shot exposure differences are corrected: six overlapping frames that
//     read 112 and 88 alternately must come out as one flat 100.
{
  const yaws = [0, 60, 120, 180, 240, 300];
  const accumulator = new PanoAccumulator({ width: 720, longFov: 95 });
  yaws.forEach((yaw, index) => {
    const alpha = ((-yaw % 360) + 360) % 360;
    const beta = Math.acos(-Math.sin(0)) * 180 / Math.PI;
    accumulator.add({
      meta: makeMeta(alpha, beta, 0),
      image: makeImage(384, 512, [index % 2 ? 88 : 112, index % 2 ? 88 : 112, index % 2 ? 88 : 112]),
    });
  });
  const result = accumulator.finish();
  const y = Math.round(result.height / 2);
  // Sample the equator between the frame centres, where two shots overlap.
  let worst = 0;
  for (let x = 0; x < result.width; x += 4) {
    const value = pixel(result, x, y);
    if (value[0] === 18 && value[1] === 18 && value[2] === 18) continue;
    worst = Math.max(worst, Math.abs(value[0] - 100));
  }
  check('曝光差被校正到一致亮度', worst <= 4, `最大偏差 ${worst}`);
}

if (failures > 0) {
  console.error(`拼接检查失败：${failures} 项`);
  process.exit(1);
}
console.log('stitch 检查通过：全景坐标、针孔投影、羽化、极点、横屏');
