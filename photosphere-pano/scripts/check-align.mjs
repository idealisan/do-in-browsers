// check:align — 旋转平均的回归测试（合成数据，无浏览器）。
// 真值 R_i 由 planner 节点 + levelBasis 得到；陀螺仪加漂移噪声当先验；
// 匹配边 = 真值相对旋转 + 小噪声，混入 3 条 outlier；断言剔除 + 优化后 <1°。
import { Planner, levelBasis } from '../js/planner.js';
import {
  basisToMat, expSO3, filterEdgesByPrior, matMul, matTranspose, optimizeRotations, rotAngleDeg,
} from '../js/align.js';

const DEG = Math.PI / 180;
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures += 1;
}

// 确定性伪随机
let seed = 7;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
function randn() { return (rnd() + rnd() + rnd() - 1.5) * 2; } // 近似正态

const planner = new Planner();
const nodes = planner.nodes;
const n = nodes.length;

// 真值 R_i：d_world = R d_cam，R = [right|up|forward]
const truth = nodes.map((node) => basisToMat(...Object.values(levelBasis(node.yaw, node.pitch))));

// 陀螺仪先验：yaw 线性漂移到 4°，pitch/roll 少量噪声
const prior = truth.map((r, i) => {
  const drift = (i / n) * 4 * DEG; // yaw 漂移
  return matMul(r, expSO3([randn() * 0.5 * DEG, drift, randn() * 0.5 * DEG]));
});

// 匹配边：相邻节点（同 planner 的邻接关系：同行 yaw 相邻、行间 pitch 相邻、极点-第一圈）
function edgesOf(list) {
  const pairs = [];
  const idx = {};
  list.forEach((node, i) => { idx[`${node.yaw},${node.pitch}`] = i; });
  const zenith = list.findIndex((node) => node.pitch === 90);
  const nadir = list.findIndex((node) => node.pitch === -90);
  for (const pitch of [60, 0, -60]) {
    for (let c = 0; c < 6; c += 1) {
      pairs.push([idx[`${c * 60},${pitch}`], idx[`${((c + 1) % 6) * 60},${pitch}`]]);
    }
  }
  for (let c = 0; c < 6; c += 1) {
    pairs.push([idx[`${c * 60},60`], idx[`${c * 60},0`]]);
    pairs.push([idx[`${c * 60},0`], idx[`${c * 60},-60`]]);
    pairs.push([zenith, idx[`${c * 60},60`]]);
    pairs.push([nadir, idx[`${c * 60},-60`]]);
  }
  return pairs;
}

const rawEdges = edgesOf(nodes).map(([a, b]) => ({
  a,
  b,
  m: matMul(matTranspose(truth[b]), truth[a]), // 相机系测量 R_b^T R_a + 下面加噪声
  weight: 100,
}));
// 给每条边加 0.3° 噪声
for (const e of rawEdges) {
  e.m = matMul(e.m, expSO3([randn() * 0.3 * DEG, randn() * 0.3 * DEG, randn() * 0.3 * DEG]));
}
// 混入 3 条 outlier（30° 错误）
const outlierIdx = [0, 5, 20];
for (const k of outlierIdx) {
  rawEdges[k].m = matMul(rawEdges[k].m, expSO3([30 * DEG, 0, 0]));
}

// 1) 先验剔除：outlier 应被丢弃
const kept = filterEdgesByPrior(rawEdges, prior, 8);
check('outlier 被先验剔除', kept.length === rawEdges.length - outlierIdx.length,
  `kept=${kept.length}/${rawEdges.length}`);

// 2) 优化后相对对齐精度（gauge-invariant，相对第 0 张）< 1°。
// 绝对朝向有整体旋转自由度，不影响全景观感，不断言绝对误差。
const opt = optimizeRotations(prior, kept, 200);
// 残差 R_i^T R_j m 在整体左乘下不变，gauge-invariant 度量用 R_i^T R_j。
const relErr = (rots) => rots.map((r, i) =>
  rotAngleDeg(matMul(matTranspose(rots[i]), rots[0]), matMul(matTranspose(truth[i]), truth[0])));
const errs = relErr(opt);
const priorErrs = relErr(prior);
check('优化后相对角度误差 < 1°', Math.max(...errs) < 1.0,
  `max=${Math.max(...errs).toFixed(3)}° mean=${(errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(3)}°`);
check('优化比陀螺仪先验更准', errs.reduce((a, b) => a + b, 0) < priorErrs.reduce((a, b) => a + b, 0),
  `opt mean=${(errs.reduce((a, b) => a + b, 0) / n).toFixed(3)}° prior mean=${(priorErrs.reduce((a, b) => a + b, 0) / n).toFixed(3)}°`);

// 3) 边残差应降到噪声水平（0.3° 噪声 -> < 0.6°）
const resid = kept.reduce((sum, e) => sum + rotAngleDeg(
  matMul(matMul(matTranspose(opt[e.a]), opt[e.b]), e.m),
  [1, 0, 0, 0, 1, 0, 0, 0, 1],
), 0) / kept.length;
check('边残差 < 0.6°', resid < 0.6, `mean=${resid.toFixed(3)}°`);

// 4) 从真值出发应基本不动（公式正确性 sanity）
const fromTruth = optimizeRotations(truth, kept, 100);
const errFromTruth = relErr(fromTruth);
check('从真值出发基本不动', Math.max(...errFromTruth) < 1.0,
  `max=${Math.max(...errFromTruth).toFixed(3)}°`);

console.log(failures === 0 ? 'align 检查通过' : `${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
