import { Camera } from './camera.js';
import { Planner } from './planner.js';
import { SensorTracker, clamp, normalizeDegrees } from './sensors.js';
import { Storage } from './storage.js';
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
let session = newSession();
let target = null;
let stableSince = 0;
let lastCaptureAt = 0;
let flashUntil = 0;
let captureFailures = 0;
function newSession() {
    return {
        id: `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        startedAt: Date.now(),
        total: planner.total,
        captured: 0,
        finished: false,
    };
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error ?? '未知错误');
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
function alignment() {
    if (!target)
        return { yaw: 999, pitch: 999, ok: false };
    const yaw = Math.abs(normalizeDegrees(target.yaw - sensors.attitude.heading));
    const pitch = Math.abs(target.pitch - sensors.pitch());
    return { yaw, pitch, ok: yaw <= 12 && pitch <= 12 };
}
function draw() {
    resizeCanvas();
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    context.clearRect(0, 0, width, height);
    if (target && mode === 'capturing') {
        const projected = planner.project(target, sensors.attitude.heading, sensors.pitch(), width, height);
        const x = clamp(projected.x, 54, width - 54);
        const y = clamp(projected.y, 54, height - 54);
        context.beginPath();
        context.arc(x, y, 44, 0, Math.PI * 2);
        context.fillStyle = alignment().ok ? '#3ddc84' : '#f5a623';
        context.fill();
    }
    if (Date.now() < flashUntil) {
        context.fillStyle = 'rgba(255,255,255,0.55)';
        context.fillRect(0, 0, width, height);
    }
}
function describeDirection(node) {
    const yawError = normalizeDegrees(node.yaw - sensors.attitude.heading);
    const pitchError = node.pitch - sensors.pitch();
    const horizontal = Math.abs(yawError) > 6
        ? (yawError > 0 ? '向右旋转' : '向左旋转') : '水平已对准';
    const vertical = Math.abs(pitchError) > 6
        ? (pitchError > 0 ? '向上抬手机' : '向下压手机') : '俯仰已对准';
    const stable = sensors.rotationMagnitude() < 25 ? '保持稳定…' : '请放慢速度';
    return `${horizontal} · ${vertical} · ${stable}`;
}
function chooseTarget() {
    const next = planner.nextTarget(sensors.attitude.heading, sensors.pitch());
    if (next && next !== target) {
        target = next;
        stableSince = 0;
    }
}
async function captureCurrentTarget() {
    if (!target)
        return;
    const node = target;
    try {
        const photo = await camera.takePhoto();
        const settings = camera.settings();
        const meta = {
            id: `${session.id}-${node.index}-${Date.now()}`,
            sessionId: session.id,
            nodeIndex: node.index,
            timestamp: Date.now(),
            attitude: sensors.snapshot(),
            deviceId: String(settings.deviceId ?? camera.devices[0]?.deviceId ?? ''),
            width: photo.width,
            height: photo.height,
        };
        await storage.saveShot({ meta, blob: photo.blob });
        planner.markCaptured(node.index);
        session.captured = planner.capturedCount;
        await storage.saveSession(session);
        flashUntil = Date.now() + 160;
        lastCaptureAt = Date.now();
        stableSince = 0;
        captureFailures = 0;
        target = null;
        log(`拍摄 ${node.index + 1}/${planner.total}：${photo.width}×${photo.height}`);
        updateProgress();
        if (planner.capturedCount >= planner.total)
            finish();
    }
    catch (error) {
        captureFailures += 1;
        lastCaptureAt = Date.now();
        stableSince = 0;
        log(`拍照失败：${errorMessage(error)}`);
        if (captureFailures >= 3) {
            setMode('paused');
            log('连续拍照失败，已暂停；可点 × 返回设置后重试');
        }
    }
}
function checkAutoCapture(now) {
    if (mode !== 'capturing')
        return;
    if (now - lastCaptureAt < 700)
        return;
    if (!target)
        chooseTarget();
    if (!target)
        return;
    const yawError = Math.abs(normalizeDegrees(target.yaw - sensors.attitude.heading));
    const pitchError = Math.abs(target.pitch - sensors.pitch());
    const stable = sensors.rotationMagnitude() < 25;
    ui.hint.textContent = describeDirection(target);
    if (yawError <= 12 && pitchError <= 12 && stable) {
        if (stableSince === 0)
            stableSince = now;
        if (now - stableSince >= 600) {
            void captureCurrentTarget();
        }
    }
    else {
        stableSince = 0;
    }
}
function loop() {
    draw();
    checkAutoCapture(Date.now());
    requestAnimationFrame(loop);
}
function finish() {
    session.finished = true;
    void storage.saveSession(session);
    setMode('complete');
    ui.result.classList.remove('hidden');
    ui.resultSummary.textContent = `共 ${planner.capturedCount} 张，${progress().toFixed(0)}% 覆盖`;
    ui.resultList.textContent = `session: ${session.id}\nready for stitching (next phase)`;
    ui.hint.textContent = '拍摄完成';
}
function debugInfo() {
    return [
        '=== PhotoSphere Pano ===',
        `url: ${location.href}`,
        `ua: ${navigator.userAgent}`,
        `secure: ${window.isSecureContext}`,
        `viewport: ${innerWidth}x${innerHeight} dpr=${devicePixelRatio}`,
        `session: ${JSON.stringify(session)}`,
        `camera devices: ${JSON.stringify(camera.devices)}`,
        `camera settings: ${JSON.stringify(camera.settings())}`,
        `camera capabilities: ${JSON.stringify(camera.capabilities())}`,
        `preview: ${video.videoWidth}x${video.videoHeight}`,
        `sensors: ${JSON.stringify(sensors.snapshot())}`,
        `permissions: orientation=${sensors.orientationPermission} motion=${sensors.motionPermission}`,
        `planner: hFov=${planner.hFov} vFov=${planner.vFov} total=${planner.total}`,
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
        updateProgress();
        ui.setup.classList.add('hidden');
        ui.result.classList.add('hidden');
        setMode('capturing');
        stableSince = 0;
        lastCaptureAt = 0;
        captureFailures = 0;
        chooseTarget();
        log('开始拍摄');
    }
    catch (error) {
        log(`无法开始：${errorMessage(error)}`);
    }
    finally {
        ui.btnReady.disabled = false;
    }
}
ui.btnReady.addEventListener('click', startAll);
ui.btnCancel.addEventListener('click', () => {
    setMode('setup');
    ui.setup.classList.remove('hidden');
    ui.hint.textContent = '将相机对准圆点';
});
ui.btnCopyDebug.addEventListener('click', async () => {
    const text = debugInfo();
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
ui.btnRestart.addEventListener('click', () => location.reload());
sensors.onUpdate = () => {
    if (mode === 'capturing' && target)
        ui.hint.textContent = describeDirection(target);
};
updateProgress();
setMode('setup');
void populateCameras();
requestAnimationFrame(loop);
