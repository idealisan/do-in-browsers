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
/** Basis for a level camera looking at (yaw, pitch); used for tests. */
export function levelBasis(yaw, pitch) {
    const cy = Math.cos(yaw * DEG), sy = Math.sin(yaw * DEG);
    const cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
    return {
        right: { x: cy, y: -sy, z: 0 },
        up: { x: -sp * sy, y: -sp * cy, z: cp },
        forward: { x: cp * sy, y: cp * cy, z: sp },
    };
}
/**
 * Pinhole projection into the camera frame. The optical axis maps to the
 * viewport centre, and the image's own right/up axes decide where a world
 * direction lands. Unlike a linear yaw/pitch offset this stays correct near
 * the poles, where the same yaw difference spans a much smaller on-screen
 * distance, and it follows the preview when the phone is rolled.
 *
 * The focal length comes from the long side of the preview: in portrait that
 * is the vertical FOV, in landscape the horizontal one. Using the horizontal
 * FOV unconditionally squeezes the short side to about 60° in portrait, which
 * shrinks the ring of dots around the poles on screen.
 */
export class PerspectiveProjection {
    longFov;
    focal;
    constructor(longFov) {
        this.longFov = longFov;
        this.focal = (1 / Math.tan(longFov * DEG / 2)) * 0.5;
    }
    project(node, basis, width, height) {
        const target = toVector(node.yaw, node.pitch);
        const forward = dot(target, basis.forward);
        const right = dot(target, basis.right);
        const up = dot(target, basis.up);
        const angle = Math.acos(Math.max(-1, Math.min(1, forward))) / DEG;
        if (forward <= 0.05) {
            return { x: 0, y: 0, visible: false, angle };
        }
        // The long side of the viewport defines the focal length; the short side
        // then follows from the aspect ratio, which is what a camera does.
        const longSide = Math.max(width, height);
        const x = width / 2 + (right / forward) * this.focal * longSide;
        const y = height / 2 - (up / forward) * this.focal * longSide;
        const margin = 40;
        const visible = x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
        return { x, y, visible, angle };
    }
}
function dot(a, b) {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}
/** Row latitudes for the ultra-wide: upper ring, horizon, lower ring. */
const ROW_PITCHES = [60, 0, -60];
/**
 * Builds a spherical shooting grid based on the ultra-wide camera FOV.
 * Nodes are world directions; capture state is kept by the caller.
 */
export class Planner {
    nodes = [];
    /** FOV of the preview's long side (vertical in portrait). */
    longFov;
    projection;
    // The ultra-wide's long side is ~95° after lens correction (nominal
    // 108°x92°, diagonal 120°); the short side is ~75°. 6 columns x 3 rows plus
    // the two poles = 20 shots. Rows at 60°/0°/-60° put the ring around each
    // pole 30° away instead of 22.5°, so the poles no longer crowd with dots;
    // 6 columns leave ~15° of side overlap.
    constructor(longFov = 95) {
        this.longFov = longFov;
        this.projection = new PerspectiveProjection(longFov);
        // Rows go through the zenith, the equator and the nadir, 60° apart for the
        // ultra-wide: that keeps every hop equal (30°) instead of crowding a ring
        // next to the poles, and one row covers the horizon. Deriving the row
        // count from the FOV lands on 4 and leaves a 13° band around the equator
        // that no shot covers. Six columns keep the step at 60°, which is the
        // coarsest count that still covers the horizon with a 75° short side.
        const yawColumns = 6;
        const yawStep = 360 / yawColumns;
        const minSeparation = 18;
        const candidates = [
            { yaw: 0, pitch: 90 },
            { yaw: 0, pitch: -90 },
        ];
        for (const pitch of ROW_PITCHES) {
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
    project(node, basis, width, height) {
        return this.projection.project(node, basis, width, height);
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
