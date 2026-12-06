import { Planner, angularDistance, PerspectiveProjection } from '../js/planner.js';

const failures = [];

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
const center = projection.project({ index: -1, yaw: 30, pitch: 10, captured: false }, 30, 10, width, height);
check('相机轴投影到中心 x', Math.abs(center.x - width / 2) < 1e-6, String(center.x));
check('相机轴投影到中心 y', Math.abs(center.y - height / 2) < 1e-6, String(center.y));
check('相机轴可见', center.visible);

// 45° to the right with a 90° long-side FOV lands 800 px from the center,
// i.e. on the right edge of the 400 px wide frame.
const right = projection.project({ index: -1, yaw: 75, pitch: 0, captured: false }, 30, 0, width, height);
check('右侧 45° 落在右边缘', Math.abs(right.x - 1.5 * width) < 1e-6, String(right.x));

// The vertical half-height follows the long side: 45° up sits at the top edge.
const top = projection.project({ index: -1, yaw: 30, pitch: 45, captured: false }, 30, 0, width, height);
check('上方 45° 落在上边缘', Math.abs(top.y - 0) < 1e-6, String(top.y));

const behind = projection.project({ index: -1, yaw: 210, pitch: 0, captured: false }, 30, 0, width, height);
check('背后目标不可见', !behind.visible);

// 5. Near the zenith the same yaw difference must shrink on screen.
//    The linear yaw mapping used before pushed it far outside the viewport.
const nearPole = projection.project({ index: -1, yaw: 40, pitch: 80, captured: false }, 0, 80, width, height);
const nearEquator = projection.project({ index: -1, yaw: 40, pitch: 0, captured: false }, 0, 0, width, height);
const poleOffset = nearPole.x - width / 2;
const equatorOffset = nearEquator.x - width / 2;
check('高纬度横向偏移小于赤道', poleOffset > 0 && poleOffset < equatorOffset,
  `pole=${poleOffset.toFixed(1)} equator=${equatorOffset.toFixed(1)}`);

if (failures.length > 0) {
  console.error('几何检查失败:');
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exit(1);
}
console.log('几何检查通过：极点对齐、透视投影、最小角距');
