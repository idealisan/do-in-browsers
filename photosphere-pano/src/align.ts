/**
 * 相机旋转的全局优化：融合陀螺仪姿态先验与特征匹配测得的相对旋转。
 *
 * 纯数学、不碰 DOM / WASM，所以 scripts/check-align.mjs 可以直接驱动。
 * 约定：R_i 是"世界 <- 相机"的旋转矩阵（列向量为相机三轴在世界系的坐标，
 * 即 [right | up | forward]），d_world = R_i * d_cam。
 * 一条匹配边 (a, b, m) 表示测量值 m ≈ R_b * R_a^T。
 */

export type Mat3 = number[]; // 行主序 9 元素

export interface MatchEdge {
  a: number;
  b: number;
  /** 测量的相对旋转 m ≈ R_b^T * R_a（把 a 相机系向量变到 b 相机系） */
  m: Mat3;
  /** 匹配 inlier 数，作权重 */
  weight: number;
}

const DEG = Math.PI / 180;

export function matMul(a: Mat3, b: Mat3): Mat3 {
  const m = new Array<number>(9);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      m[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return m;
}

export function matTranspose(a: Mat3): Mat3 {
  return [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
}

/** 两个旋转矩阵的夹角（度）：R_a * R_b^T 的旋转角。 */
export function rotAngleDeg(a: Mat3, b: Mat3): number {
  const t = matMul(a, matTranspose(b));
  const trace = t[0] + t[4] + t[8];
  return Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) / DEG;
}

/** 相机三轴基向量 -> 世界<-相机 旋转矩阵（列为 right/up/forward）。 */
export function basisToMat(right: { x: number; y: number; z: number },
  up: { x: number; y: number; z: number },
  forward: { x: number; y: number; z: number }): Mat3 {
  return [
    right.x, up.x, forward.x,
    right.y, up.y, forward.y,
    right.z, up.z, forward.z,
  ];
}

/** so(3) 对数映射：旋转矩阵 -> 轴角向量。 */
export function logSO3(r: Mat3): [number, number, number] {
  const trace = r[0] + r[4] + r[8];
  const cos = Math.max(-1, Math.min(1, (trace - 1) / 2));
  const theta = Math.acos(cos);
  if (theta < 1e-9) {
    return [(r[7] - r[5]) / 2, (r[2] - r[6]) / 2, (r[3] - r[1]) / 2];
  }
  const s = theta / (2 * Math.sin(theta));
  return [s * (r[7] - r[5]), s * (r[2] - r[6]), s * (r[3] - r[1])];
}

/** so(3) 指数映射（Rodrigues 公式）：轴角向量 -> 旋转矩阵。 */
export function expSO3(w: [number, number, number]): Mat3 {
  const theta = Math.hypot(w[0], w[1], w[2]);
  if (theta < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const k = [w[0] / theta, w[1] / theta, w[2] / theta];
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const v = 1 - c;
  const [x, y, z] = k;
  return [
    c + x * x * v, x * y * v - z * s, x * z * v + y * s,
    y * x * v + z * s, c + y * y * v, y * z * v - x * s,
    z * x * v - y * s, z * y * v + x * s, c + z * z * v,
  ];
}

/**
 * 20 节点球面网格的邻接边（同行 yaw 相邻成环、行间 pitch 相邻、极点连第一圈）。
 * 特征匹配只在这些重叠较大的对上做，控制时间和误匹配率。
 */
export function gridEdges(nodes: Array<{ yaw: number; pitch: number }>): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  const idx = new Map<string, number>();
  nodes.forEach((node, i) => { idx.set(`${node.yaw},${node.pitch}`, i); });
  const zenith = nodes.findIndex((node) => node.pitch === 90);
  const nadir = nodes.findIndex((node) => node.pitch === -90);
  for (const pitch of [60, 0, -60]) {
    for (let c = 0; c < 6; c += 1) {
      pairs.push([idx.get(`${c * 60},${pitch}`)!, idx.get(`${((c + 1) % 6) * 60},${pitch}`)!]);
    }
  }
  for (let c = 0; c < 6; c += 1) {
    pairs.push([idx.get(`${c * 60},60`)!, idx.get(`${c * 60},0`)!]);
    pairs.push([idx.get(`${c * 60},0`)!, idx.get(`${c * 60},-60`)!]);
    if (zenith >= 0) pairs.push([zenith, idx.get(`${c * 60},60`)!]);
    if (nadir >= 0) pairs.push([nadir, idx.get(`${c * 60},-60`)!]);
  }
  return pairs;
}

/**
 * 用先验姿态剔除坏匹配：测量 m 与先验相对旋转 R_b R_a^T 的角距超过
 * maxDeg 的边丢弃。罗盘漂移通常只有几度，30° 以上的边几乎都是误匹配。
 */
export function filterEdgesByPrior(edges: MatchEdge[], prior: Mat3[], maxDeg = 8): MatchEdge[] {
  return edges.filter((edge) => {
    const expected = matMul(matTranspose(prior[edge.b]), prior[edge.a]);
    return rotAngleDeg(edge.m, expected) <= maxDeg;
  });
}

/**
 * SO(3) 旋转平均（Gauss-Seidel）。初值用陀螺仪姿态，每条边把测量拉向
 * 一致；收敛后罗盘漂移被特征匹配的相对约束抹平，绝对方向仍由陀螺仪锚定。
 */
export function optimizeRotations(
  initial: Mat3[],
  edges: MatchEdge[],
  iterations = 60,
): Mat3[] {
  const n = initial.length;
  const rotations = initial.map((r) => [...r] as Mat3);
  // 每个节点的邻接边
  const adj: Array<Array<{ other: number; m: Mat3; w: number }>> = Array.from(
    { length: n }, () => [],
  );
  for (const edge of edges) {
    const w = Math.min(edge.weight, 200);
    // 边 a->b 测量 m ≈ R_b^T R_a：对节点 a 残差用 m，对节点 b 残差用 m^T。
    adj[edge.a].push({ other: edge.b, m: edge.m, w });
    adj[edge.b].push({ other: edge.a, m: matTranspose(edge.m), w });
  }
  for (let iter = 0; iter < iterations; iter += 1) {
    let maxStep = 0;
    for (let i = 0; i < n; i += 1) {
      const list = adj[i];
      if (list.length === 0) continue;
      let sumW = 0;
      const delta = [0, 0, 0];
      for (const { other, m, w } of list) {
        // 节点 i 的局部系残差：E = R_i^T R_j m，理想为 I。
        // 右乘扰动 R_i <- R_i exp(delta) 后 E' = exp(-delta) E，
        // 所以 delta = log(E) 时一步消掉误差（Gauss-Seidel）。
        const ri = rotations[i];
        const e = matMul(matMul(matTranspose(ri), rotations[other]), m);
        const phi = logSO3(e);
        delta[0] += w * phi[0]; delta[1] += w * phi[1]; delta[2] += w * phi[2];
        sumW += w;
      }
      if (sumW <= 0) continue;
      const step: [number, number, number] = [delta[0] / sumW, delta[1] / sumW, delta[2] / sumW];
      const norm = Math.hypot(step[0], step[1], step[2]);
      if (norm > 1e-12) {
        maxStep = Math.max(maxStep, norm);
        rotations[i] = matMul(rotations[i], expSO3(step));
      }
    }
    if (maxStep < 1e-7) break;
  }
  return rotations;
}
