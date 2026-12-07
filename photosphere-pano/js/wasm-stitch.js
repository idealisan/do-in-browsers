import { basisToMat, gridEdges, matMul, matTranspose, optimizeRotations, rotAngleDeg, } from './align.js';
import { shotBasis, solveExposure, SAMPLE_GRID } from './stitch.js';
const DEG = Math.PI / 180;
/** 等距圆柱输出像素的世界方向（预计算一次） */
function buildDir(width, height) {
    const n = width * height;
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    const z = new Float32Array(n);
    for (let row = 0; row < height; row += 1) {
        const lat = (0.5 - (row + 0.5) / height) * Math.PI;
        const cl = Math.cos(lat);
        const sl = Math.sin(lat);
        for (let col = 0; col < width; col += 1) {
            const lon = (((col + 0.5) / width) - 0.5) * 2 * Math.PI;
            const o = row * width + col;
            // Same convention as stitch.ts equirectDirection: +X east, +Y north, +Z up.
            x[o] = cl * Math.sin(lon);
            y[o] = cl * Math.cos(lon);
            z[o] = sl;
        }
    }
    return { x, y, z };
}
/** 全景像素 -> 照片像素的 map 和有效 mask（纯 JS 一遍循环） */
function buildMap(r, dir, width, height, focal, cx, cy, pw, ph) {
    const n = width * height;
    const u = new Float32Array(n);
    const v = new Float32Array(n);
    const mask = new Uint8Array(n);
    // cam = R^T * dir
    const r0 = r[0], r1 = r[3], r2 = r[6];
    const r3 = r[1], r4 = r[4], r5 = r[7];
    const r6 = r[2], r7 = r[5], r8 = r[8];
    for (let p = 0; p < n; p += 1) {
        const dx = dir.x[p];
        const dy = dir.y[p];
        const dz = dir.z[p];
        const cxx = r0 * dx + r1 * dy + r2 * dz;
        const cyy = r3 * dx + r4 * dy + r5 * dz;
        const czz = r6 * dx + r7 * dy + r8 * dz;
        if (czz <= 0.05) {
            mask[p] = 0;
            u[p] = -10;
            v[p] = -10;
            continue;
        }
        const uu = cx + focal * cxx / czz;
        const vv = cy - focal * cyy / czz;
        u[p] = uu;
        v[p] = vv;
        mask[p] = (uu >= 0 && uu <= pw - 1 && vv >= 0 && vv <= ph - 1) ? 1 : 0;
    }
    return { u, v, mask };
}
function matFromF32(cv, rows, cols, arr) {
    const m = cv.Mat.zeros(rows, cols, cv.CV_32FC1);
    m.data32F.set(arr);
    return m;
}
/** 特征轮：每张照片缩到 featLongSide 提 ORB，返回特征集（原图 Mat 当即释放） */
async function extractFeatures(cv, sources, featLongSide, longFov, onProgress) {
    const orb = new cv.ORB();
    orb.setMaxFeatures(2000);
    const feats = [];
    for (let i = 0; i < sources.length; i += 1) {
        const image = await sources[i].loadImage();
        const src = cv.matFromImageData(image);
        const scale = Math.min(1, featLongSide / Math.max(image.width, image.height));
        const fw = Math.max(8, Math.round(image.width * scale));
        const fh = Math.max(8, Math.round(image.height * scale));
        const small = new cv.Mat();
        cv.resize(src, small, new cv.Size(fw, fh), 0, 0, cv.INTER_AREA);
        src.delete();
        const gray = new cv.Mat();
        cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
        small.delete();
        const kp = new cv.KeyPointVector();
        const des = new cv.Mat();
        const mask = new cv.Mat();
        orb.detectAndCompute(gray, mask, kp, des);
        mask.delete();
        feats.push({
            kp, des, gray,
            focal: 0.5 * Math.max(fw, fh) / Math.tan(longFov * DEG / 2),
            cx: fw / 2,
            cy: fh / 2,
            w: fw,
            h: fh,
        });
        onProgress?.(`特征提取 ${i + 1}/${sources.length}`);
    }
    orb.delete();
    return feats;
}
/** 匹配轮：邻接对 knnMatch + ratio test + RANSAC homography -> 相对旋转边 */
function matchEdges(cv, feats, edges, onProgress) {
    const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
    const matchMask = new cv.Mat();
    const out = [];
    const missing = [];
    for (let e = 0; e < edges.length; e += 1) {
        const [a, b] = edges[e];
        const fa = feats[a];
        const fb = feats[b];
        if (!fa.des.rows || !fb.des.rows) {
            missing.push([a, b]);
            continue;
        }
        const matches = new cv.DMatchVectorVector();
        matcher.knnMatch(fa.des, fb.des, matches, 2, matchMask, false);
        const srcArr = [];
        const dstArr = [];
        for (let m = 0; m < matches.size(); m += 1) {
            const pair = matches.get(m);
            if (pair.size() < 2)
                continue;
            const d0 = pair.get(0);
            const d1 = pair.get(1);
            if (d0.distance >= 0.75 * d1.distance)
                continue;
            const k1 = fa.kp.get(d0.queryIdx);
            const k2 = fb.kp.get(d0.trainIdx);
            srcArr.push(k1.pt.x, k1.pt.y);
            dstArr.push(k2.pt.x, k2.pt.y);
        }
        matches.delete();
        if (srcArr.length < 16) {
            missing.push([a, b]);
            continue;
        }
        const srcM = cv.matFromArray(srcArr.length / 2, 1, cv.CV_32FC2, srcArr);
        const dstM = cv.matFromArray(dstArr.length / 2, 1, cv.CV_32FC2, dstArr);
        const h = cv.findHomography(srcM, dstM, cv.RANSAC, 3.0); // 返回 H（4 参数重载）
        srcM.delete();
        dstM.delete();
        if (!h || h.rows !== 3) {
            h?.delete?.();
            missing.push([a, b]);
            continue;
        }
        // R_rel = K^-1 * H * K，归一化行列式到 1
        const f = fa.focal;
        // Our pinhole model is u = cx + f*x/z, v = cy - f*y/z: image v grows
        // downward while camera y grows upward, so K has -fy. Using a +fy K
        // here conjugates the rotation with a reflection and gives nonsense.
        const k = [f, 0, fa.cx, 0, -f, fa.cy, 0, 0, 1];
        const ki = [1 / f, 0, -fa.cx / f, 0, -1 / f, fa.cy / f, 0, 0, 1];
        const hv = new Array(9);
        for (let r = 0; r < 3; r += 1) {
            for (let c = 0; c < 3; c += 1)
                hv[r * 3 + c] = h.doubleAt(r, c);
        }
        h.delete();
        const det = hv[0] * (hv[4] * hv[8] - hv[5] * hv[7])
            - hv[1] * (hv[3] * hv[8] - hv[5] * hv[6])
            + hv[2] * (hv[3] * hv[7] - hv[4] * hv[6]);
        const s = Math.cbrt(Math.abs(det)) || 1;
        const hn = hv.map((v) => v / s);
        // 矩阵乘（行主序）
        const mm = (x, y) => {
            const m = new Array(9);
            for (let r = 0; r < 3; r += 1) {
                for (let c = 0; c < 3; c += 1) {
                    m[r * 3 + c] = x[r * 3] * y[c] + x[r * 3 + 1] * y[3 + c] + x[r * 3 + 2] * y[6 + c];
                }
            }
            return m;
        };
        // K^-1 H K maps a-camera vectors into b: m = R_b^T R_a.
        const m = mm(mm(ki, hn), k);
        out.push({ a, b, m, weight: srcArr.length / 2 });
        onProgress?.(`特征匹配 ${e + 1}/${edges.length}`);
    }
    matcher.delete();
    matchMask.delete();
    return { edges: out, missing };
}
/** 曝光系数：低分辨率灰度 warp 后在重叠区采样，复用 solveExposure */
function estimateGains(cv, feats, rotations, width, height, longFov) {
    const w4 = Math.max(64, width >> 2);
    const h4 = Math.max(32, height >> 2);
    const dir = buildDir(w4, h4);
    const gains = new Float32Array(feats.length).fill(1);
    const warped = [];
    const masks = [];
    for (let i = 0; i < feats.length; i += 1) {
        const f = feats[i];
        const focal = 0.5 * Math.max(f.w, f.h) / Math.tan(longFov * DEG / 2);
        const map = buildMap(rotations[i], dir, w4, h4, focal, f.cx, f.cy, f.w, f.h);
        const uM = matFromF32(cv, h4, w4, map.u);
        const vM = matFromF32(cv, h4, w4, map.v);
        const warpedMat = new cv.Mat();
        cv.remap(f.gray, warpedMat, uM, vM, cv.INTER_LINEAR);
        uM.delete();
        vM.delete();
        warped.push(new Uint8Array(warpedMat.data));
        masks.push(map.mask);
        warpedMat.delete();
    }
    // 6x6 采样网格：每个 cell 里每张照片的均值
    const cellSums = new Array(SAMPLE_GRID * SAMPLE_GRID).fill(null);
    for (let p = 0; p < w4 * h4; p += 1) {
        const x = p % w4;
        const y = (p - x) / w4;
        const cell = Math.min(SAMPLE_GRID - 1, Math.floor((y / h4) * SAMPLE_GRID)) * SAMPLE_GRID +
            Math.min(SAMPLE_GRID - 1, Math.floor((x / w4) * SAMPLE_GRID));
        for (let s = 0; s < feats.length; s += 1) {
            if (!masks[s][p])
                continue;
            let bucket = cellSums[cell];
            if (!bucket) {
                bucket = new Map();
                cellSums[cell] = bucket;
            }
            const entry = bucket.get(s);
            if (entry) {
                entry[0] += warped[s][p];
                entry[1] += 1;
            }
            else
                bucket.set(s, [warped[s][p], 1]);
        }
    }
    const samples = [];
    for (const bucket of cellSums) {
        if (!bucket || bucket.size < 2)
            continue;
        const hits = [];
        bucket.forEach(([sum, count], shot) => { hits.push({ shot, value: sum / count }); });
        samples.push({ hits });
    }
    if (samples.length === 0)
        return gains;
    const { exposures } = solveExposure(samples, feats.length);
    for (let i = 0; i < gains.length; i += 1)
        gains[i] = Math.exp(exposures[i]);
    return gains;
}
export async function stitchWithWasm(cv, sources, nodes, options = {}) {
    const width = Math.max(256, Math.round(options.width ?? 2048));
    const height = Math.round(width / 2);
    const longFov = options.longFov ?? 95;
    const featLongSide = options.featLongSide ?? 1024;
    const onProgress = options.onProgress;
    // 1) 特征
    const feats = await extractFeatures(cv, sources, featLongSide, longFov, onProgress);
    // 2) 匹配（邻接边）
    const edges = gridEdges(nodes);
    // 3) 陀螺仪先验 + 剔除 + 全局旋转平均
    const prior = sources.map((source) => {
        const basis = shotBasis(source.meta);
        return basisToMat(basis.right, basis.up, basis.forward);
    });
    const { edges: rawEdges, missing } = matchEdges(cv, feats, edges, onProgress);
    let droppedByPrior = 0;
    for (const e of rawEdges) {
        const expected = matMul(matTranspose(prior[e.b]), prior[e.a]);
        if (rotAngleDeg(e.m, expected) > 8)
            droppedByPrior += 1;
    }
    console.log(`[match] rawEdges=${rawEdges.length}/${edges.length} missingFeature=${missing.length} droppedByPrior=${droppedByPrior}`);
    // 特征不可靠的节点对（极点-赤道等重叠小的对）用陀螺仪先验作为低权重约束，
    // 保证全图连通，但不拉动优化结果（weight=1 远小于特征边的 weight~100~500）。
    // 分三档处理：<=8° 正常权重；8-15° 降为弱约束（H 分解有小误差但方向对）；
    // >15° 判定为误匹配，不加入（避免把极点/赤道节点拉歪）。
    const kept = [];
    for (const e of rawEdges) {
        const expected = matMul(matTranspose(prior[e.b]), prior[e.a]);
        const d = rotAngleDeg(e.m, expected);
        if (d > 15) {
            droppedByPrior += 1;
            continue;
        }
        kept.push({ ...e, weight: d > 8 ? Math.max(1, Math.round(e.weight * 0.2)) : e.weight });
    }
    for (const [a, b] of missing) {
        kept.push({ a, b, m: matMul(matTranspose(prior[b]), prior[a]), weight: 1 });
    }
    const rotations = optimizeRotations(prior, kept, 200);
    // 相对约束有整体旋转自由度：把结果钉回陀螺仪先验的全局朝向上，否则整张
    // 全景可能偏北几度。节点 0 通常在开拍时已正北附近，锚它即可。
    if (rotations.length > 0) {
        const gauge = matMul(prior[0], matTranspose(rotations[0]));
        for (let i = 0; i < rotations.length; i += 1)
            rotations[i] = matMul(gauge, rotations[i]);
    }
    let maxCorrection = 0;
    for (let i = 0; i < rotations.length; i += 1) {
        maxCorrection = Math.max(maxCorrection, rotAngleDeg(rotations[i], prior[i]));
    }
    // 4) 曝光系数（低分辨率灰度 warp 采样）
    const gains = estimateGains(cv, feats, rotations, width, height, longFov);
    for (const f of feats) {
        f.kp.delete();
        f.des.delete();
        f.gray.delete();
    }
    // 5) 主 warp + 金字塔累加
    const LEVELS = 5;
    const dims = [[width, height]];
    for (let l = 1; l < LEVELS; l += 1) {
        const [w, h] = dims[l - 1];
        if (w < 16 || h < 8)
            break;
        dims.push([Math.ceil(w / 2), Math.ceil(h / 2)]);
    }
    const levels = dims.length;
    const sums = dims.map(([w, h]) => ({
        c: cv.Mat.zeros(h, w, cv.CV_32FC4),
        w: cv.Mat.zeros(h, w, cv.CV_32FC1),
    }));
    const dir = buildDir(width, height);
    const FEATHER = Math.max(8, Math.round(width / 2048 * 48));
    let used = 0;
    let skipped = 0;
    for (let i = 0; i < sources.length; i += 1) {
        try {
            const image = await sources[i].loadImage();
            const pw = image.width;
            const ph = image.height;
            const focal = 0.5 * Math.max(pw, ph) / Math.tan(longFov * DEG / 2);
            const map = buildMap(rotations[i], dir, width, height, focal, pw / 2, ph / 2, pw, ph);
            const uM = matFromF32(cv, height, width, map.u);
            const vM = matFromF32(cv, height, width, map.v);
            // Keep RGBA end to end: the result goes straight to canvas putImageData.
            const src = cv.matFromImageData(image);
            const warped = new cv.Mat();
            cv.remap(src, warped, uM, vM, cv.INTER_LINEAR);
            src.delete();
            uM.delete();
            vM.delete();
            const mask8 = new cv.Mat(height, width, cv.CV_8UC1);
            mask8.data.set(map.mask.map((m) => (m ? 255 : 0)));
            const dist = new cv.Mat();
            cv.distanceTransform(mask8, dist, cv.DIST_L2, 3);
            mask8.delete();
            const wMat = dist;
            const wd = wMat.data32F;
            for (let p = 0; p < wd.length; p += 1) {
                const d = wd[p] / FEATHER;
                wd[p] = d > 1 ? 1 : d;
            }
            const warpedF = new cv.Mat();
            warped.convertTo(warpedF, cv.CV_32FC4, 1 / 255, 0);
            warped.delete();
            // 曝光 gain 原地乘
            if (gains[i] !== 1) {
                const cd = warpedF.data32F;
                const g = gains[i];
                for (let p = 0; p < cd.length; p += 1)
                    cd[p] *= g;
            }
            // 金字塔累加。curC/curW 起始指向本函数自己的 warpedF/wMat，
            // 之后每次缩层产生的副本也归我们；统一在缩层前和循环后释放，
            // 漏掉任一份都会在 20 张全分辨率下累计成几百 MB 的泄漏。
            let curC = warpedF;
            let curW = wMat;
            let owned = true;
            for (let l = 0; l < levels; l += 1) {
                const [dw, dh] = dims[l];
                if (curC.cols !== dw || curC.rows !== dh) {
                    const nc = new cv.Mat();
                    cv.resize(curC, nc, new cv.Size(dw, dh), 0, 0, cv.INTER_AREA);
                    const nw = new cv.Mat();
                    cv.resize(curW, nw, new cv.Size(dw, dh), 0, 0, cv.INTER_AREA);
                    if (owned) {
                        curC.delete();
                        curW.delete();
                    }
                    curC = nc;
                    curW = nw;
                    owned = true;
                }
                const wch = new cv.MatVector();
                wch.push_back(curW);
                wch.push_back(curW);
                wch.push_back(curW);
                wch.push_back(curW);
                const w3 = new cv.Mat();
                cv.merge(wch, w3);
                wch.delete();
                const prod = new cv.Mat();
                cv.multiply(curC, w3, prod);
                cv.add(sums[l].c, prod, sums[l].c);
                cv.add(sums[l].w, curW, sums[l].w);
                prod.delete();
                w3.delete();
                if (l === levels - 1)
                    break;
                const nc = new cv.Mat();
                cv.pyrDown(curC, nc);
                const nw = new cv.Mat();
                cv.pyrDown(curW, nw);
                if (owned) {
                    curC.delete();
                    curW.delete();
                }
                curC = nc;
                curW = nw;
                owned = true;
            }
            if (owned) {
                curC.delete();
                curW.delete();
            }
            used += 1;
            onProgress?.(`拼接照片 ${i + 1}/${sources.length}`);
        }
        catch (error) {
            skipped += 1;
            onProgress?.(`跳过照片 ${i + 1}（${error instanceof Error ? error.message : String(error)}）`);
        }
    }
    if (used === 0)
        throw new Error('没有可用的照片');
    // 6) 每层 blend + Laplacian collapse
    const blends = [];
    let covered = 0;
    for (let l = 0; l < levels; l += 1) {
        const [dw, dh] = dims[l];
        const eps = cv.Mat.ones(dh, dw, cv.CV_32FC1);
        eps.data32F.fill(1e-6);
        const w2 = new cv.Mat();
        cv.add(sums[l].w, eps, w2);
        eps.delete();
        const wch = new cv.MatVector();
        wch.push_back(w2);
        wch.push_back(w2);
        wch.push_back(w2);
        wch.push_back(w2);
        const w3 = new cv.Mat();
        cv.merge(wch, w3);
        wch.delete();
        const b = new cv.Mat();
        cv.divide(sums[l].c, w3, b);
        w2.delete();
        w3.delete();
        if (l === 0) {
            const wd = sums[l].w.data32F;
            for (let p = 0; p < wd.length; p += 1)
                if (wd[p] > 0.001)
                    covered += 1;
        }
        sums[l].c.delete();
        sums[l].w.delete();
        blends.push(b);
    }
    let result = blends[levels - 1];
    const temps = [];
    for (let l = levels - 2; l >= 0; l -= 1) {
        const [dw, dh] = dims[l];
        const size = new cv.Size(dw, dh);
        const up = new cv.Mat();
        cv.pyrUp(result, up, size);
        const coarse = new cv.Mat();
        cv.pyrUp(blends[l + 1], coarse, size);
        const lap = new cv.Mat();
        cv.subtract(blends[l], coarse, lap);
        const next = new cv.Mat();
        cv.add(up, lap, next);
        temps.push(up, coarse, lap);
        if (result !== blends[levels - 1])
            temps.push(result);
        result = next;
    }
    temps.forEach((m) => m.delete());
    blends.forEach((m) => m.delete());
    const out8 = new cv.Mat();
    result.convertTo(out8, cv.CV_8UC4, 255, 0);
    result.delete();
    const pixels = new Uint8ClampedArray(width * height * 4);
    pixels.set(out8.data);
    out8.delete();
    return {
        width,
        height,
        pixels,
        coverage: covered / (width * height),
        used,
        skipped,
        edgesUsed: kept.length,
        edgesDropped: rawEdges.length - kept.length,
        maxCorrectionDeg: maxCorrection,
    };
}
