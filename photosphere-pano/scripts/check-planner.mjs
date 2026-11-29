import { Planner, angularDistance } from '../js/planner.js';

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
if (min < 18) {
  console.error('存在过近的黄色圆点：', closest);
  process.exit(1);
}
