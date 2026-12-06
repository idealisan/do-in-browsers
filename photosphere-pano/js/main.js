import { Camera } from './camera.js';
import { Planner, angularDistance } from './planner.js';
import { SensorTracker } from './sensors.js';
import { Storage } from './storage.js';
/** Align tolerance in degrees, measured as great-circle distance. */
const ALIGN_DEGREES = 12;
/** Must rotate this far from the last shot before the next one can fire. */
const MOVE_DEGREES = 25;
/**
 * Angular speed (deg/s) above which the device counts as moving. Sensor
 * samples are ~50-60 Hz, so a single hand tremor easily reads as 40-80 deg/s;
 * a phone actually being swung covers 200+ deg/s.
 */
const STILL_SPEED = 80;
/**
 * How long the target must stay aligned before the shutter fires. The speed
 * gate keeps a moving phone from shooting, so a shorter hold only trims the
 * dead time between the user stopping and the shutter.
 */
const HOLD_MS = 300;
function el(id) {
    const node = document.getElementById(id);
    if (!node)
        throw new Error(`missing element #${id}`);
    return node;
}
const video = el('preview');
const canvas = el('overlay');
const maybeContext = canvas.getContext('2d');
if (!maybeContext)
    throw new Error('无法创建 2D context');
const context = maybeContext;
const ui = {
    status: el('status'),
    progressText: el('progressText'),
    hint: el('hint'),
    setup: el('setup'),
    setupInfo: el('setupInfo'),
    result: el('result'),
    resultSummary: el('resultSummary'),
    resultList: el('resultList'),
    debugLog: el('debugLog'),
    cameraSelect: el('cameraSelect'),
    btnReady: el('btnReady'),
    stage: el('stage'),
    btnCancel: el('btnCancel'),
    btnCopyDebug: el('btnCopyDebug'),
    btnExport: el('btnExport'),
    btnRestart: el('btnRestart'),
};
const camera = new Camera(video);
const sensors = new SensorTracker();
const planner = new Planner();
const storage = new Storage();
let mode = 'setup';
const ACTIVE_SESSION_KEY = 'photosphere-pano.activeSession';
let currentSessionId = readActiveSession();
let session = newSession();
let target = null;
let stableSince = 0;
let lastCaptureAt = 0;
let flashUntil = 0;
let captureFailures = 0;
let phase = 'waitingSensor';
let lastShotYaw = 0;
let lastShotPitch = 0;
let hasShot = false;
function newSession() {
    return {
        id: currentSessionId,
        startedAt: Date.now(),
        total: planner.total,
        captured: 0,
        finished: false,
    };
}
/** The session id survives an iOS reload, so stored photos can be resumed. */
function readActiveSession() {
    try {
        const stored = localStorage.getItem(ACTIVE_SESSION_KEY);
        if (stored)
            return stored;
    }
    catch {
        // Private mode or storage disabled: fall back to a fresh id.
    }
    const created = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
        localStorage.setItem(ACTIVE_SESSION_KEY, created);
    }
    catch {
        // ignore
    }
    return created;
}
function errorMessage(error) {
    if (error instanceof Error)
        return error.message || error.name;
    if (error && typeof error === 'object') {
        const record = error;
        const name = record.name !== undefined ? String(record.name) : '';
        const message = record.message !== undefined ? String(record.message) : '';
        if (name || message)
            return name && message ? `${name}: ${message}` : (message || name);
        const code = record.code !== undefined ? String(record.code) : '';
        if (code)
            return `错误码 ${code}`;
        const type = error.constructor?.name;
        if (type && type !== 'Object')
            return type;
        try {
            const json = JSON.stringify(error);
            if (json && json !== '{}')
                return json.slice(0, 200);
        }
        catch {
            // fall through
        }
    }
    return String(error ?? '未知错误');
}
function log(message) {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${time}] ${message}`;
    ui.debugLog.textContent += line + '\n';
    ui.setupInfo.textContent = line;
}
camera.onLog = log;
function setMode(next) {
    mode = next;
    ui.status.textContent = next === 'capturing' ? '拍摄中' :
        next === 'paused' ? '已暂停' : next === 'complete' ? '已完成' : '准备';
}
function progress() {
    return planner.total === 0 ? 0 : (planner.capturedCount / planner.total) * 100;
}
function updateProgress() {
    const value = Math.round(progress());
    ui.progressText.textContent = `${value}%`;
    session.captured = planner.capturedCount;
}
function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
}
function sensorFresh() {
    // Only the orientation stream proves a usable pose; a motion sample alone
    // must not refresh this, otherwise heading stays at 0 forever.
    return sensors.orientationFresh();
}
// Any preset node can be photographed; the user may skip to a non-adjacent one.
function alignedNode() {
    if (!sensorFresh())
        return null;
    const view = sensors.view();
    let best = null;
    let bestAngle = ALIGN_DEGREES;
    for (const node of planner.nodes) {
        if (node.captured)
            continue;
        // Great-circle distance stays meaningful near the zenith and nadir,
        // where a yaw window would be degenerate.
        const angle = angularDistance(view.yaw, view.pitch, node.yaw, node.pitch);
        if (angle <= bestAngle) {
            bestAngle = angle;
            best = node;
        }
    }
    return best;
}
function draw() {
    resizeCanvas();
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    context.clearRect(0, 0, width, height);
    if (mode === 'capturing' && sensorFresh()) {
        const view = sensors.view();
        const aligned = alignedNode();
        for (const node of planner.nodes) {
            if (node.captured)
                continue;
            const projected = planner.project(node, view.yaw, view.pitch, width, height);
            if (!projected.visible)
                continue;
            const isAligned = node === aligned;
            context.beginPath();
            context.arc(projected.x, projected.y, isAligned ? 44 : 18, 0, Math.PI * 2);
            context.fillStyle = isAligned ? '#3ddc84' : '#f5a623';
            context.fill();
        }
    }
    if (Date.now() < flashUntil) {
        context.fillStyle = 'rgba(255,255,255,0.55)';
        context.fillRect(0, 0, width, height);
    }
}
function describeDirection(node) {
    const view = sensors.view();
    const yawError = node.yaw - view.yaw;
    const pitchError = node.pitch - view.pitch;
    const horizontal = Math.abs(yawError) > 6
        ? (yawError > 0 ? '向右旋转' : '向左旋转') : '水平已对准';
    const vertical = Math.abs(pitchError) > 6
        ? (pitchError > 0 ? '向上抬手机' : '向下压手机') : '俯仰已对准';
    const stable = sensors.rotationMagnitude() < STILL_SPEED ? '保持稳定…' : '请放慢速度';
    return `${horizontal} · ${vertical} · ${stable}`;
}
function chooseTarget() {
    const view = sensors.view();
    const next = planner.nextTarget(view.yaw, view.pitch);
    if (next && next !== target) {
        target = next;
        stableSince = 0;
    }
}
/** Reject if a promise does not settle in time, with a readable reason. */
function withTimeout(promise, ms, reason) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(reason)), ms);
        promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
}
/**
 * Write the full-resolution JPEG, falling back to a size-limited copy.
 * WebKit can abort the transaction when a single blob is large, so a failed
 * full-size write is retried smaller instead of losing the shot.
 */
async function persistShot(meta, blob, width, height) {
    // WebKit hands ImageCapture.takePhoto() back as a PNG; storing that would
    // multiply the size of every shot, so re-encode once to JPEG.
    const stored = blob.type === 'image/jpeg'
        ? blob
        : await encodeJpeg(blob, width, height, 1, 0.92);
    try {
        await storage.saveShot({ meta, blob: stored });
        return;
    }
    catch (error) {
        log(`存储完整照片失败（${errorMessage(error)}），改存压缩版本`);
    }
    const limited = await limitBlobSize(stored, 3 * 1024 * 1024, width, height);
    const fallbackMeta = {
        ...meta,
        width: limited.width,
        height: limited.height,
    };
    await storage.saveShot({ meta: fallbackMeta, blob: limited.blob });
}
/** Decode a still and re-encode it as JPEG at the requested scale/quality. */
async function encodeJpeg(source, width, height, scale, quality) {
    const url = URL.createObjectURL(source);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        if (!context)
            throw new Error('无法创建 canvas');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return await new Promise((resolve, reject) => {
            canvas.toBlob((result) => result ? resolve(result) : reject(new Error('编码失败')), 'image/jpeg', quality);
        });
    }
    finally {
        URL.revokeObjectURL(url);
    }
}
/** Re-encode a JPEG down to roughly maxBytes or smaller resolution. */
async function limitBlobSize(blob, maxBytes, width, height) {
    let current = blob;
    let currentWidth = width;
    let currentHeight = height;
    for (const scale of [1, 0.8, 0.6, 0.4]) {
        for (const quality of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4]) {
            if (!(scale === 1 && quality === 0.9)) {
                current = await encodeJpeg(blob, width, height, scale, quality);
                currentWidth = Math.max(1, Math.round(width * scale));
                currentHeight = Math.max(1, Math.round(height * scale));
            }
            if (current.size <= maxBytes) {
                return { blob: current, width: currentWidth, height: currentHeight };
            }
        }
    }
    return { blob: current, width: currentWidth, height: currentHeight };
}
async function captureNode(node) {
    if (phase === 'capturing' || node.captured)
        return;
    // Lock immediately, before the async photo call, so no other frame can
    // trigger a second shot while this one is still being taken.
    phase = 'capturing';
    target = null;
    stableSince = 0;
    ui.hint.textContent = '拍摄中…';
    // Capture the pose at shutter press; the photo call and the JPEG encode
    // take long enough that reading sensors afterwards records a moved hand.
    const shutterAt = Date.now();
    const pose = sensors.snapshot();
    const view = sensors.view();
    try {
        const photo = await camera.takePhoto();
        const settings = camera.settings();
        const meta = {
            id: `${session.id}-${node.index}-${shutterAt}`,
            sessionId: session.id,
            nodeIndex: node.index,
            timestamp: shutterAt,
            attitude: pose,
            deviceId: String(settings.deviceId ?? camera.devices[0]?.deviceId ?? ''),
            width: photo.width,
            height: photo.height,
        };
        // A stalled IndexedDB transaction would otherwise leave the UI stuck on
        // "拍摄中" forever; surface it as a capture failure instead.
        await withTimeout(persistShot(meta, photo.blob, photo.width, photo.height), 8000, '存储超时');
        planner.markCaptured(node.index);
        session.captured = planner.capturedCount;
        await storage.saveSession(session);
        // Load immediately: a promise resolved later can be starved by the rAF
        // loop on WebKit, which would leave the UI stuck on 拍摄中.
        log(`存储写入完成：node=${node.index}`);
        flashUntil = Date.now() + 160;
        lastCaptureAt = Date.now();
        captureFailures = 0;
        hasShot = true;
        lastShotYaw = view.yaw;
        lastShotPitch = view.pitch;
        phase = 'waitingMove';
        log(`拍摄 ${node.index + 1}/${planner.total}：${photo.width}×${photo.height}`);
        updateProgress();
        if (planner.capturedCount >= planner.total)
            finish();
    }
    catch (error) {
        captureFailures += 1;
        lastCaptureAt = Date.now();
        stableSince = 0;
        phase = 'waitingMove';
        log(`拍照失败：${errorMessage(error)}`);
        ui.hint.textContent = '拍照失败，请重新对准';
        if (captureFailures >= 3) {
            setMode('paused');
            stopHardware();
            ui.setup.classList.remove('hidden');
            log('连续拍照失败，已停止；可查看下方信息后重试');
        }
    }
}
function movedEnough() {
    if (!hasShot)
        return true;
    const view = sensors.view();
    return angularDistance(view.yaw, view.pitch, lastShotYaw, lastShotPitch) >= MOVE_DEGREES;
}
function checkAutoCapture(now) {
    if (mode !== 'capturing')
        return;
    if (!sensorFresh()) {
        phase = 'waitingSensor';
        ui.hint.textContent = '正在读取方向…';
        return;
    }
    // A sensor gap, a shot in flight and the post-shot pause all settle here.
    // Resolve the move gate first, then fall through, so the first fresh frame
    // already starts the hold timer instead of being thrown away.
    if (phase === 'waitingSensor' || phase === 'waitingMove') {
        if (hasShot && !movedEnough()) {
            phase = 'waitingMove';
            stableSince = 0;
            ui.hint.textContent = '请转向下一个黄色圆点';
            return;
        }
        phase = 'seeking';
        chooseTarget();
        stableSince = 0;
    }
    if (phase === 'capturing') {
        ui.hint.textContent = '拍摄中…';
        return;
    }
    // Post-shot cooldown. Freeze the hint here so it keeps pointing at the same
    // dot while the pause is running.
    if (now - lastCaptureAt < 500) {
        ui.hint.textContent = target ? describeDirection(target) : '请转向下一个黄色圆点';
        return;
    }
    const node = alignedNode();
    if (!node) {
        stableSince = 0;
        ui.hint.textContent = target ? describeDirection(target) : '将相机对准黄色圆点';
        return;
    }
    target = node;
    const speed = sensors.rotationMagnitude();
    ui.hint.textContent = speed < STILL_SPEED ? '保持稳定…' : '请放慢速度';
    if (speed >= STILL_SPEED) {
        stableSince = 0;
        return;
    }
    if (stableSince === 0)
        stableSince = now;
    if (now - stableSince >= HOLD_MS)
        void captureNode(node);
}
function loop() {
    draw();
    checkAutoCapture(Date.now());
    requestAnimationFrame(loop);
}
function finish() {
    session.finished = true;
    void storage.saveSession(session);
    stopHardware();
    setMode('complete');
    ui.result.classList.remove('hidden');
    ui.resultSummary.textContent = `共 ${planner.capturedCount} 张，${progress().toFixed(0)}% 覆盖`;
    ui.resultList.textContent = `session: ${session.id}\nready for stitching (next phase)`;
    ui.hint.textContent = '拍摄完成';
}
/** Release the camera and sensors so iOS drops the green indicator. */
function stopHardware() {
    camera.stop();
    sensors.stop();
}
function debugInfo() {
    return [
        '=== PhotoSphere Pano ===',
        `url: ${location.href}`,
        `ua: ${navigator.userAgent}`,
        `secure: ${window.isSecureContext}`,
        `viewport: ${innerWidth}x${innerHeight} dpr=${devicePixelRatio}`,
        `session: ${JSON.stringify(session)}`,
        `phase: ${phase}, target: ${target?.index ?? 'none'}`,
        `camera devices: ${JSON.stringify(camera.devices)}`,
        `camera settings: ${JSON.stringify(camera.settings())}`,
        `camera capabilities: ${JSON.stringify(camera.capabilities())}`,
        `preview: ${video.videoWidth}x${video.videoHeight}`,
        `sensors: ${JSON.stringify(sensors.snapshot())}`,
        `view: yaw=${sensors.attitude.heading.toFixed(1)} pitch=${sensors.pitch().toFixed(1)} compass=${sensors.attitude.compass ?? 'n/a'}`,
        `raw: alpha=${sensors.attitude.alpha.toFixed(1)} beta=${sensors.attitude.beta.toFixed(1)} gamma=${sensors.attitude.gamma.toFixed(1)}`,
        `permissions: orientation=${sensors.orientationPermission} motion=${sensors.motionPermission}`,
        `planner: hFov=${planner.hFov} vFov=${planner.vFov} total=${planner.total} projection=perspective`,
        `nodes: ${JSON.stringify(planner.nodes)}`,
        `logs:\n${ui.debugLog.textContent}`,
    ].join('\n');
}
async function populateCameras() {
    await camera.enumerate();
    ui.cameraSelect.innerHTML = '';
    for (const device of camera.devices) {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label;
        ui.cameraSelect.appendChild(option);
    }
    const preferred = camera.findUltraWide();
    if (preferred) {
        ui.cameraSelect.value = preferred.deviceId;
        log(`默认选中：${preferred.label}`);
    }
}
ui.cameraSelect.addEventListener('change', () => {
    if (mode !== 'capturing')
        return;
    const deviceId = ui.cameraSelect.value;
    if (!deviceId || deviceId === camera.settings().deviceId)
        return;
    void camera.open(deviceId).then(() => log(`已切换摄像头：${ui.cameraSelect.selectedOptions[0]?.textContent ?? deviceId}`), (error) => log(`切换摄像头失败：${errorMessage(error)}`));
});
async function startAll() {
    ui.btnReady.disabled = true;
    try {
        // All permission calls are started before the first await so they remain
        // inside the user gesture on iOS.
        const results = await Promise.allSettled([
            camera.requestPermission(),
            sensors.requestOrientation(),
            sensors.requestMotion(),
        ]);
        const names = ['摄像头', '方向', '运动'];
        results.forEach((result, index) => {
            log(`${names[index]}：${result.status === 'fulfilled' ? '已授权' : '未授权'}`);
        });
        await populateCameras();
        const preferred = camera.findUltraWide() ?? camera.devices[0] ?? null;
        if (preferred) {
            ui.cameraSelect.value = preferred.deviceId;
            await camera.open(preferred.deviceId);
            log(`使用摄像头：${preferred.label}`);
        }
        sensors.start();
        session = newSession();
        planner.reset();
        // Resume a session that iOS reloaded: photos already in IndexedDB stay
        // captured, so the user never re-shoots a node that is already stored.
        let resumed = 0;
        try {
            const stored = await storage.storedNodes(session.id);
            for (const index of stored) {
                planner.markCaptured(index);
                resumed += 1;
            }
        }
        catch (error) {
            log(`读取已有拍摄记录失败：${errorMessage(error)}`);
        }
        updateProgress();
        ui.setup.classList.add('hidden');
        ui.result.classList.add('hidden');
        setMode('capturing');
        stableSince = 0;
        lastCaptureAt = 0;
        captureFailures = 0;
        phase = 'waitingSensor';
        hasShot = resumed > 0;
        target = null;
        chooseTarget();
        log(resumed > 0 ? `继续拍摄：已有 ${resumed} 张` : '开始拍摄');
        if (planner.capturedCount >= planner.total)
            finish();
    }
    catch (error) {
        log(`无法开始：${errorMessage(error)}`);
        setMode('setup');
        ui.setup.classList.remove('hidden');
        stopHardware();
    }
    finally {
        ui.btnReady.disabled = false;
    }
}
ui.btnReady.addEventListener('click', startAll);
ui.btnCancel.addEventListener('click', () => {
    setMode('setup');
    stopHardware();
    ui.setup.classList.remove('hidden');
    ui.hint.textContent = '将相机对准圆点';
});
ui.btnCopyDebug.addEventListener('click', async () => {
    const text = debugInfo();
    // Expose the same text locally so an automated check can read state the
    // debug log does not print (phase, targets, stored node list).
    window.__debugText = text;
    if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
    }
    else {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }
    log('调试信息已复制');
});
ui.btnExport.addEventListener('click', async () => {
    const shots = await storage.listShots(session.id);
    const text = shots.map((shot) => JSON.stringify(shot.meta)).join('\n');
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${session.id}-metadata.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
});
ui.btnRestart.addEventListener('click', async () => {
    // A fresh session, so the finished one is not resumed.
    try {
        await storage.clearSession(currentSessionId);
    }
    catch (error) {
        log(`清理会话失败：${errorMessage(error)}`);
    }
    currentSessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
        localStorage.setItem(ACTIVE_SESSION_KEY, currentSessionId);
    }
    catch {
        // ignore
    }
    location.reload();
});
sensors.onUpdate = () => {
    if (mode === 'capturing' && target)
        ui.hint.textContent = describeDirection(target);
};
updateProgress();
setMode('setup');
populateCameras().catch((error) => {
    log(`枚举摄像头失败：${errorMessage(error)}`);
});
requestAnimationFrame(loop);
