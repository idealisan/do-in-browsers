const DEG = Math.PI / 180;
/** Great-circle angle between two spherical directions, in degrees. */
export function angularDistance(yawA, pitchA, yawB, pitchB) {
    const a = pitchA * DEG;
    const b = pitchB * DEG;
    const delta = (yawB - yawA) * DEG;
    const dot = Math.cos(a) * Math.cos(b) * Math.cos(delta) + Math.sin(a) * Math.sin(b);
    return Math.acos(Math.max(-1, Math.min(1, dot))) / DEG;
}
/** Unit vector for a yaw/pitch pair. */
export function toVector(yaw, pitch) {
    const cp = Math.cos(pitch * DEG);
    return { x: cp * Math.sin(yaw * DEG), y: cp * Math.cos(yaw * DEG), z: Math.sin(pitch * DEG) };
}
/**
 * Pinhole projection into the camera frame. The camera axis (yaw, pitch)
 * maps to the viewport center; the focal length comes from the horizontal
 * FOV. Unlike a linear yaw/pitch offset this stays correct near the poles,
 * where the same yaw difference spans a much smaller on-screen distance.
 */
export class PerspectiveProjection {
    focal;
    constructor(hFov) {
        this.focal = (1 / Math.tan(hFov * DEG / 2)) * 0.5;
    }
    project(node, yaw, pitch, width, height) {
        const cy = Math.cos(yaw * DEG), sy = Math.sin(yaw * DEG);
        const cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
        const target = toVector(node.yaw, node.pitch);
        // Camera basis: forward, right, up.
        const fx = cp * sy, fy = cp * cy, fz = sp;
        const rx = cy, ry = -sy, rz = 0;
        const ux = -sp * sy, uy = -sp * cy, uz = cp;
        const forward = target.x * fx + target.y * fy + target.z * fz;
        const right = target.x * rx + target.y * ry + target.z * rz;
        const up = target.x * ux + target.y * uy + target.z * uz;
        const angle = Math.acos(Math.max(-1, Math.min(1, forward))) / DEG;
        if (forward <= 0.05) {
            return { x: 0, y: 0, visible: false, angle };
        }
        const x = width / 2 + (right / forward) * this.focal * width;
        const y = height / 2 - (up / forward) * this.focal * width;
        const margin = 40;
        const visible = x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
        return { x, y, visible, angle };
    }
}
/**
 * Builds a spherical shooting grid based on the ultra-wide camera FOV.
 * Nodes are world directions; capture state is kept by the caller.
 */
export class Planner {
    nodes = [];
    hFov;
    vFov;
    projection;
    // Effective FOV after iPhone ultra-wide lens correction: ~100° x 85°
    // (nominal is 108° x 92°, diagonal 120°). ~40% overlap gives 60° x 45°
    // steps, i.e. 6 columns x 4 rows plus the two poles = 26 shots.
    constructor(hFov = 100, vFov = 85, overlap = 0.4) {
        this.hFov = hFov;
        this.vFov = vFov;
        this.projection = new PerspectiveProjection(hFov);
        // Choose counts that divide 360/180 evenly. A fixed degree step leaves a
        // short remainder near the poles: with 50° rows the last row lands at 85°,
        // only 5° from the zenith node, producing two almost overlapping dots.
        const yawColumns = Math.max(3, Math.round(360 / (hFov * (1 - overlap))));
        const pitchRows = Math.max(2, Math.round(180 / (vFov * (1 - overlap))));
        const yawStep = 360 / yawColumns;
        const pitchStep = 180 / pitchRows;
        const minSeparation = 18;
        const candidates = [
            { yaw: 0, pitch: 90 },
            { yaw: 0, pitch: -90 },
        ];
        for (let row = 0; row < pitchRows; row += 1) {
            const pitch = -90 + pitchStep / 2 + row * pitchStep;
            for (let column = 0; column < yawColumns; column += 1) {
                candidates.push({ yaw: column * yawStep, pitch });
            }
        }
        // Safety net: never keep two targets closer than the minimum angle.
        let index = 0;
        for (const candidate of candidates) {
            const tooClose = this.nodes.some((node) => angularDistance(node.yaw, node.pitch, candidate.yaw, candidate.pitch) < minSeparation);
            if (tooClose)
                continue;
            this.nodes.push({ index: index++, yaw: candidate.yaw, pitch: candidate.pitch, captured: false });
        }
    }
    get total() { return this.nodes.length; }
    get capturedCount() { return this.nodes.filter((node) => node.captured).length; }
    nextTarget(yaw, pitch) {
        let best = null;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (const node of this.nodes) {
            if (node.captured)
                continue;
            const distance = angularDistance(yaw, pitch, node.yaw, node.pitch);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = node;
            }
        }
        return best;
    }
    project(node, yaw, pitch, width, height) {
        return this.projection.project(node, yaw, pitch, width, height);
    }
    markCaptured(index) {
        const node = this.nodes.find((candidate) => candidate.index === index);
        if (node)
            node.captured = true;
    }
    reset() {
        this.nodes.forEach((node) => { node.captured = false; });
    }
}
