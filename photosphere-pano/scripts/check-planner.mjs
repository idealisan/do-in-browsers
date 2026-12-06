import { Planner, angularDistance, PerspectiveProjection, displayFocal, levelBasis, preferContain, toVector } from '../js/planner.js';
import { cameraBasis, viewDirection } from '../js/sensors.js';

const failures = [];

function dot3(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
function length3(a) { return Math.sqrt(dot3(a, a)); }

function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ''}`);
}

// 1. Node spacing: no two yellow dots may sit close enough to look identical.
const planner = new Planner();
let min = Number.POSITIVE_INFINITY;
let closest = null;
for (let i = 0; i < planner.nodes.length; i += 1) {
  for (let j = i + 1; j < planner.nodes.length; j += 1) {
    const a = planner.nodes[i];
    const b = planner.nodes[j];
    const distance = angularDistance(a.yaw, a.pitch, b.yaw, b.pitch);
    if (distance < min) {
      min = distance;
      closest = [a, b];
    }
  }
}
console.log(`节点数: ${planner.total}, 最小角距: ${min.toFixed(1)}°`);
check('最小角距 >= 25°', min >= 25, JSON.stringify(closest));
check('20 张：天顶/地面 + 3 行 x 6 列', planner.total === 20, String(planner.total));

// Rows must include the horizon: an even row count straddles it and leaves a
// band no shot covers. With rows at 60/0/-60 the first ring is 30° from the
// pole, so the zenith does not crowd with dots.
const rowPitches = [...new Set(planner.nodes.map((node) => node.pitch))].sort((a, b) => b - a);
check('行纬度 90/60/0/-60/-90', JSON.stringify(rowPitches) === JSON.stringify([90, 60, 0, -60, -90]),
  JSON.stringify(rowPitches));

// 2. Every node must be reachable: its own direction aligns with itself.
for (const node of planner.nodes) {
  const angle = angularDistance(node.yaw, node.pitch, node.yaw, node.pitch);
  check(`节点 ${node.index} 自身角距为 0`, angle < 1e-6, String(angle));
}

// 3. Poles are the case the old yaw/pitch window could not handle. A view
//    pointing directly at the zenith must align with the zenith node.
const zenith = planner.nodes.find((node) => node.pitch === 90);
check('存在天顶节点', Boolean(zenith));
const nadir = planner.nodes.find((node) => node.pitch === -90);
check('存在地面节点', Boolean(nadir));
if (zenith) {
  for (const yaw of [0, 45, 137, 300]) {
    const angle = angularDistance(yaw, 90, zenith.yaw, zenith.pitch);
    check(`天顶对齐与 yaw=${yaw} 无关`, angle < 1e-6, String(angle));
  }
}
if (nadir) {
  const angle = angularDistance(210, -90, nadir.yaw, nadir.pitch);
  check('地面节点对齐', angle < 1e-6, String(angle));
}

// 4. Perspective projection: the camera axis maps to the viewport center,
//    and a target at a known offset lands at the expected pixel. The long side
//    of the frame defines the focal length, so 400x800 at 90° puts the long
//    side at 800: 45° right of the axis lands at the right edge (x = 400).
const projection = new PerspectiveProjection(90);
const width = 400;
const height = 800;
const center = projection.project({ index: -1, yaw: 30, pitch: 10, captured: false }, levelBasis(30, 10), width, height);
check('相机轴投影到中心 x', Math.abs(center.x - width / 2) < 1e-6, String(center.x));
check('相机轴投影到中心 y', Math.abs(center.y - height / 2) < 1e-6, String(center.y));
check('相机轴可见', center.visible);

// 45° to the right with a 90° long-side FOV lands 800 px from the center,
// i.e. on the right edge of the 400 px wide frame.
const right = projection.project({ index: -1, yaw: 75, pitch: 0, captured: false }, levelBasis(30, 0), width, height);
check('右侧 45° 落在右边缘', Math.abs(right.x - 1.5 * width) < 1e-6, String(right.x));

// The vertical half-height follows the long side: 45° up sits at the top edge.
const top = projection.project({ index: -1, yaw: 30, pitch: 45, captured: false }, levelBasis(30, 0), width, height);
check('上方 45° 落在上边缘', Math.abs(top.y - 0) < 1e-6, String(top.y));

const behind = projection.project({ index: -1, yaw: 210, pitch: 0, captured: false }, levelBasis(30, 0), width, height);
check('背后目标不可见', !behind.visible);

// 5. Near the zenith the same yaw difference must shrink on screen.
//    The linear yaw mapping used before pushed it far outside the viewport.
const nearPole = projection.project({ index: -1, yaw: 40, pitch: 80, captured: false }, levelBasis(0, 80), width, height);
const nearEquator = projection.project({ index: -1, yaw: 40, pitch: 0, captured: false }, levelBasis(0, 0), width, height);
const poleOffset = nearPole.x - width / 2;
const equatorOffset = nearEquator.x - width / 2;
check('高纬度横向偏移小于赤道', poleOffset > 0 && poleOffset < equatorOffset,
  `pole=${poleOffset.toFixed(1)} equator=${equatorOffset.toFixed(1)}`);

// 6. Roll: the overlay must follow the preview's own axes. With the camera
//    rolled 90° clockwise and looking north, the world direction that appears
//    straight up in the picture is northwest (45° left of north), and the one
//    that appears to the right is 45° below the horizon. A yaw/pitch-only
//    projection (level frame) fails this and is exactly what made the dots
//    slide diagonally across the picture while tilting the phone.
const rolled = {
  right: { x: 0, y: 0, z: -1 },
  up: { x: -1, y: 0, z: 0 },
  forward: { x: 0, y: 1, z: 0 },
};
const imageUp = projection.project(
  { index: -1, yaw: 315, pitch: 0, captured: false }, rolled, width, height,
);
check('横滚 90° 时像面正上方对应西北方向',
  Math.abs(imageUp.x - width / 2) < 1e-6 && imageUp.y < height / 2,
  `x=${imageUp.x.toFixed(1)} y=${imageUp.y.toFixed(1)}`);
const imageRight = projection.project(
  { index: -1, yaw: 0, pitch: -45, captured: false }, rolled, width, height,
);
check('横滚 90° 时像面右侧对应下方',
  imageRight.x > width / 2 && Math.abs(imageRight.y - height / 2) < 1e-6,
  `x=${imageRight.x.toFixed(1)} y=${imageRight.y.toFixed(1)}`);

// 7. The basis derived from the device orientation must agree with the axis
//    used for alignment, and be a proper orthonormal frame. If these drift
//    apart the dots and the "aligned" rule disagree about where the camera
//    points.
for (const alpha of [0, 37, 120, 250]) {
  for (const beta of [0, 45, 90, 135, 170]) {
    for (const gamma of [-40, 0, 25]) {
      const basis = cameraBasis(alpha, beta, gamma);
      const view = viewDirection(alpha, beta, gamma);
      const axis = toVector(view.yaw, view.pitch);
      const sameAxis = dot3(basis.forward, axis) > 1 - 1e-9;
      const unit = Math.abs(length3(basis.right) - 1) < 1e-9 &&
        Math.abs(length3(basis.up) - 1) < 1e-9;
      const orthogonal = Math.abs(dot3(basis.right, basis.up)) < 1e-9 &&
        Math.abs(dot3(basis.right, basis.forward)) < 1e-9 &&
        Math.abs(dot3(basis.up, basis.forward)) < 1e-9;
      if (!sameAxis || !unit || !orthogonal) {
        check(`姿态基不合法 alpha=${alpha} beta=${beta} gamma=${gamma}`,
          false, `sameAxis=${sameAxis} unit=${unit} orthogonal=${orthogonal}`);
      }
    }
  }
}
check('姿态基与光轴一致（含横滚组合）', true);

// 8. Screen rotation: the preview and the still follow the interface, while
//    alpha/beta/gamma describe the device. A landscape (rotated 90° CCW) pose
//    reports device +X up and +Y west; the image must then be upright again.
const landscape = cameraBasis(90, 0, -90);
check('横屏姿态：设备轴 +X 朝天、+Y 朝西',
  Math.abs(landscape.right.z - 1) < 1e-9 &&
  Math.abs(landscape.up.x + 1) < 1e-9 &&
  Math.abs(landscape.forward.y - 1) < 1e-9,
  JSON.stringify(landscape));
const landscapeImage = cameraBasis(90, 0, -90, 90);
check('横屏 90° 后像面 right 朝东、up 朝天',
  Math.abs(landscapeImage.right.x - 1) < 1e-9 &&
  Math.abs(landscapeImage.up.z - 1) < 1e-9,
  JSON.stringify(landscapeImage));
const landscapeUp = projection.project(
  { index: -1, yaw: 0, pitch: 30, captured: false }, landscapeImage, width, height,
);
check('横屏时地平线上方 30° 仍在画面竖直中线上',
  Math.abs(landscapeUp.x - width / 2) < 1e-6 && landscapeUp.y < height / 2,
  `x=${landscapeUp.x.toFixed(1)} y=${landscapeUp.y.toFixed(1)}`);
const landscapeEast = projection.project(
  { index: -1, yaw: 30, pitch: 0, captured: false }, landscapeImage, width, height,
);
check('横屏时偏东 30° 落在画面右侧',
  landscapeEast.x > width / 2 && Math.abs(landscapeEast.y - height / 2) < 1e-6,
  `x=${landscapeEast.x.toFixed(1)} y=${landscapeEast.y.toFixed(1)}`);

// 9. Focal calibration: a 16:9 camera cropped into a 3:4 stage keeps the
//    preview's pixels-per-degree, so the vertical FOV is the camera's.
const fovMatches = displayFocal(300, 400, 300, 400, 90);
check('相机与画布同比例时焦距等于长边焦距',
  Math.abs(fovMatches - 200) < 1e-9, String(fovMatches));
const cropped = displayFocal(1600, 900, 300, 400, 90);
const cropTop = projection.project(
  { index: -1, yaw: 0, pitch: Math.atan(4.5 / 8) * 180 / Math.PI, captured: false },
  levelBasis(0, 0), 300, 400, cropped,
);
check('16:9 预览裁进 3:4 后 29.4° 仍落在上边缘',
  Math.abs(cropTop.y) < 1e-6, `y=${cropTop.y.toFixed(2)} focal=${cropped.toFixed(2)}`);

// A letterboxed (contain) frame is never scaled up: the focal stays the frame
// focal and the visible height is the whole camera height.
const contained = displayFocal(1600, 900, 300, 400, 90, 'contain');
// contain: scale = min(300/1600, 400/900) = 0.1875, focal = 800 * 0.1875.
check('contain 模式下焦距等于相机帧焦距',
  Math.abs(contained - 150) < 1e-9, String(contained));
const containTop = projection.project(
  { index: -1, yaw: 0, pitch: 14.9, captured: false },
  levelBasis(0, 0), 300, 400, contained,
);
check('contain 模式下 14.9° 落在画面内（不是边缘之外）',
  containTop.visible && containTop.y < 400, `y=${containTop.y.toFixed(1)}`);
check('横构图帧在竖屏盒里应当改用 contain',
  preferContain(2560, 1440, 377, 503), 'cover 只剩 50° 横向视野');
check('同比例帧继续用 cover',
  !preferContain(3024, 4032, 377, 503), '');
check('横屏盒配横构图帧继续用 cover',
  !preferContain(4032, 3024, 900, 520), '');

// A rolled tilt: alpha 0, beta 120, gamma 20 must tilt the image by ~30°.
const rolledBasis = cameraBasis(0, 120, 20);
check('横滚 20° 抬头 30° 时像面 up 约为 (0,-0.5,0.866)',
  Math.abs(rolledBasis.up.x) < 1e-9 &&
  Math.abs(rolledBasis.up.y + 0.5) < 1e-6 &&
  Math.abs(rolledBasis.up.z - Math.sqrt(3) / 2) < 1e-6,
  JSON.stringify(rolledBasis.up));

if (failures.length > 0) {
  console.error('几何检查失败:');
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exit(1);
}
console.log('几何检查通过：极点对齐、透视投影、最小角距');
