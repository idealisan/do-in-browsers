import { Camera } from './camera.js';
import { BUILD_ID, BUILT_AT } from './build-info.js';
import { CaptureController } from './capture.js';
import type { CaptureHooks } from './capture.js';
import { errorMessage } from './errors.js';
import { persistShot, withTimeout } from './imaging.js';
import { Planner, levelBasis } from './planner.js';
import { SensorTracker } from './sensors.js';
import type { Direction } from './sensors.js';
import { Storage } from './storage.js';
import type { CaptureSession, ShotMeta, TargetNode } from './types.js';

type Mode = 'setup' | 'capturing' | 'paused' | 'complete';

/** Aligned targets are drawn larger than the rest. */
const ALIGNED_RADIUS = 44;
const NODE_RADIUS = 18;
/** A stalled IndexedDB write must surface as a failure, not a hung UI. */
const STORE_TIMEOUT_MS = 8000;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

const video = el<HTMLVideoElement>('preview');
const canvas = el<HTMLCanvasElement>('overlay');
const maybeContext = canvas.getContext('2d');
if (!maybeContext) throw new Error('无法创建 2D context');
const context: CanvasRenderingContext2D = maybeContext;

const ui = {
  status: el<HTMLElement>('status'),
  progressText: el<HTMLElement>('progressText'),
  hint: el<HTMLElement>('hint'),
  setup: el<HTMLElement>('setup'),
  setupInfo: el<HTMLElement>('setupInfo'),
  result: el<HTMLElement>('result'),
  resultSummary: el<HTMLElement>('resultSummary'),
  resultList: el<HTMLElement>('resultList'),
  debugLog: el<HTMLElement>('debugLog'),
  cameraSelect: el<HTMLSelectElement>('cameraSelect'),
  btnReady: el<HTMLButtonElement>('btnReady'),
  stage: el<HTMLElement>('stage'),
  btnCancel: el<HTMLButtonElement>('btnCancel'),
  btnCopyDebug: el<HTMLButtonElement>('btnCopyDebug'),
  btnExport: el<HTMLButtonElement>('btnExport'),
  btnRestart: el<HTMLButtonElement>('btnRestart'),
  buildInfo: el<HTMLElement>('buildInfo'),
  resultBuildInfo: el<HTMLElement>('resultBuildInfo'),
};

const camera = new Camera(video);
const sensors = new SensorTracker();
const planner = new Planner();
const storage = new Storage();

let mode: Mode = 'setup';
let currentSessionId = newSessionId();
let session: CaptureSession = newSession();

function newSession(): CaptureSession {
  return {
    id: currentSessionId,
    startedAt: Date.now(),
    total: planner.total,
    captured: 0,
    finished: false,
  };
}

/**
 * Every start gets a brand-new session id. Photos already in IndexedDB are
 * never picked up again: an old session may be a different place, a different
 * scene or a failed attempt, and silently counting its photos would show a
 * finished panorama that was never actually shot. A reload therefore starts
 * from 0/20; the old session's photos stay in their own records.
 */
function newSessionId(): string {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function log(message: string): void {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const line = `[${time}] ${message}`;
  ui.debugLog.textContent += line + '\n';
  ui.setupInfo.textContent = line;
}

camera.onLog = log;

// Short and copyable: the source hash is what tells a cached old page from the
// new bundle, the time is there to read at a glance.
function buildLabel(): string {
  return `build ${BUILD_ID} · ${BUILT_AT}`;
}
ui.buildInfo.textContent = buildLabel();
ui.resultBuildInfo.textContent = buildLabel();

/** Take, encode and store one photo; the controller owns the state machine. */
async function shutter(node: TargetNode, view: Direction, shutterAt: number): Promise<void> {
  // Snapshot before any await: the photo round-trip outlives the aim.
  const pose = sensors.snapshot();
  pose.heading = view.yaw;
  try {
    const photo = await camera.takePhoto();
    const settings = camera.settings();
    const meta: ShotMeta = {
      id: `${session.id}-${node.index}-${shutterAt}`,
      sessionId: session.id,
      nodeIndex: node.index,
      timestamp: shutterAt,
      attitude: pose,
      deviceId: String(settings.deviceId ?? camera.devices[0]?.deviceId ?? ''),
      width: photo.width,
      height: photo.height,
    };
    await withTimeout(
      persistShot(storage, log, meta, photo.blob, photo.width, photo.height),
      STORE_TIMEOUT_MS,
      '存储超时',
    );
    session.captured = planner.capturedCount + 1;
    await storage.saveSession(session);
    // The controller marks the node only after this hook resolves, so count
    // this shot explicitly instead of reading planner.capturedCount.
    log(`拍摄 ${node.index + 1}/${planner.total}：${photo.width}×${photo.height}`);
    updateProgress(session.captured);
  } catch (error) {
    log(`拍照失败：${errorMessage(error)}`);
    throw error;
  }
}

const hooks: CaptureHooks = {
  onShutter: shutter,
  onTarget: () => { /* the hint and dots are derived from the controller */ },
  onHint: (text) => { ui.hint.textContent = text; },
  onFlash: (until) => { flashUntil = until; },
  onFatal: () => {
    setMode('paused');
    stopHardware();
    ui.setup.classList.remove('hidden');
    log('连续拍照失败，已停止；可查看下方信息后重试');
  },
  onComplete: () => finish(),
};

const controller = new CaptureController(planner, sensors, hooks);
let flashUntil = 0;

function setMode(next: Mode): void {
  mode = next;
  ui.status.textContent = next === 'capturing' ? '拍摄中' :
    next === 'paused' ? '已暂停' : next === 'complete' ? '已完成' : '准备';
}

function progress(): number {
  return planner.total === 0 ? 0 : (planner.capturedCount / planner.total) * 100;
}

function updateProgress(captured = planner.capturedCount): void {
  const value = planner.total === 0 ? 0 : (captured / planner.total) * 100;
  ui.progressText.textContent = `${Math.round(value)}%`;
  session.captured = captured;
}

function resizeCanvas(): void {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function draw(): void {
  resizeCanvas();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  context.clearRect(0, 0, width, height);

  if (mode === 'capturing' && sensors.orientationFresh()) {
    // The full camera axes, roll included: the dots must sit where the world
    // sits in the preview, not on an artificial level frame.
    const basis = sensors.basis();
    const aligned = controller.alignedNode();
    for (const node of planner.nodes) {
      if (node.captured) continue;
      const projected = planner.project(node, basis, width, height);
      if (!projected.visible) continue;
      const isAligned = node === aligned;
      context.beginPath();
      context.arc(
        projected.x, projected.y,
        isAligned ? ALIGNED_RADIUS : NODE_RADIUS,
        0, Math.PI * 2,
      );
      context.fillStyle = isAligned ? '#3ddc84' : '#f5a623';
      context.fill();
    }
  }

  if (Date.now() < flashUntil) {
    context.fillStyle = 'rgba(255,255,255,0.55)';
    context.fillRect(0, 0, width, height);
  }
}

function loop(): void {
  draw();
  if (mode === 'capturing') controller.tick(Date.now());
  requestAnimationFrame(loop);
}

let finished = false;

function finish(): void {
  // onComplete fires once from the controller, but a resumed session and a
  // second shot racing the same frame could still call in; the sheet must not
  // be redrawn or the hardware stopped twice.
  if (finished) return;
  finished = true;
  session.finished = true;
  void storage.saveSession(session);
  stopHardware();
  setMode('complete');
  ui.result.classList.remove('hidden');
  ui.resultSummary.textContent =
    `共 ${planner.capturedCount}/${planner.total} 张，${progress().toFixed(0)}% 覆盖`;
  ui.hint.textContent = '拍摄完成';
  void describeResult();
}

/** Read back the stored nodes so the result sheet reports what is really there. */
async function describeResult(): Promise<void> {
  try {
    const metas = await storage.shotMeta(session.id);
    const indices = metas.map((meta) => meta.nodeIndex).sort((a, b) => a - b);
    const missing = planner.nodes
      .filter((node) => !indices.includes(node.index))
      .map((node) => node.index);
    ui.resultList.textContent = [
      `session: ${session.id}`,
      `已存节点: ${indices.join(', ') || '无'}`,
      missing.length > 0 ? `缺少节点: ${missing.join(', ')}` : '20 个节点全部已存',
      '照片保存在浏览器 IndexedDB；拼接与 360° 预览属于下一阶段。',
    ].join('\n');
  } catch (error) {
    ui.resultList.textContent = `读取已存照片失败：${errorMessage(error)}`;
  }
}

/** Release the camera and sensors so iOS drops the green indicator. */
function stopHardware(): void {
  camera.stop();
  sensors.stop();
}

function debugInfo(): string {
  const view = sensors.view();
  const basis = sensors.basis();
  const level = levelBasis(view.yaw, view.pitch);
  const roll = Math.atan2(
    basis.right.x * level.up.x + basis.right.y * level.up.y + basis.right.z * level.up.z,
    basis.right.x * level.right.x + basis.right.y * level.right.y + basis.right.z * level.right.z,
  ) * 180 / Math.PI;
  return [
    '=== PhotoSphere Pano ===',
    `build: ${BUILD_ID} @ ${BUILT_AT}`,
    `url: ${location.href}`,
    `ua: ${navigator.userAgent}`,
    `secure: ${window.isSecureContext}`,
    `viewport: ${innerWidth}x${innerHeight} dpr=${devicePixelRatio}`,
    `session: ${JSON.stringify(session)}`,
    `phase: ${controller.phase}, target: ${controller.target?.index ?? 'none'}`,
    `camera devices: ${JSON.stringify(camera.devices)}`,
    `camera settings: ${JSON.stringify(camera.settings())}`,
    `camera capabilities: ${JSON.stringify(camera.capabilities())}`,
    `preview: ${video.videoWidth}x${video.videoHeight}`,
    `sensors: ${JSON.stringify(sensors.snapshot())}`,
    `view: yaw=${view.yaw.toFixed(1)} pitch=${view.pitch.toFixed(1)} compass=${sensors.attitude.compass ?? 'n/a'}`,
    `roll: ${roll.toFixed(1)}° (像面相对水平线的横滚，黄点跟随它)`,
    `raw: alpha=${sensors.attitude.alpha.toFixed(1)} beta=${sensors.attitude.beta.toFixed(1)} gamma=${sensors.attitude.gamma.toFixed(1)}`,
    `permissions: orientation=${sensors.orientationPermission} motion=${sensors.motionPermission}`,
    `planner: longFov=${planner.longFov} total=${planner.total} projection=perspective`,
    `nodes: ${JSON.stringify(planner.nodes)}`,
    `logs:\n${ui.debugLog.textContent}`,
  ].join('\n');
}

async function populateCameras(): Promise<void> {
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
  if (mode !== 'capturing') return;
  const deviceId = ui.cameraSelect.value;
  if (!deviceId || deviceId === camera.settings().deviceId) return;
  void camera.open(deviceId).then(
    () => log(`已切换摄像头：${ui.cameraSelect.selectedOptions[0]?.textContent ?? deviceId}`),
    (error: unknown) => log(`切换摄像头失败：${errorMessage(error)}`),
  );
});

async function startAll(): Promise<void> {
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

    // Always a fresh session: previously stored photos belong to an earlier,
    // possibly unrelated scene and must never be counted as this panorama.
    currentSessionId = newSessionId();
    session = newSession();
    planner.reset();
    finished = false;
    updateProgress(0);
    ui.setup.classList.add('hidden');
    ui.result.classList.add('hidden');
    setMode('capturing');
    controller.begin();
    log('开始拍摄：0/20');
  } catch (error) {
    log(`无法开始：${errorMessage(error)}`);
    setMode('setup');
    ui.setup.classList.remove('hidden');
    stopHardware();
  } finally {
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
  (window as unknown as { __debugText?: string }).__debugText = text;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  } else {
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
  // Clear this session's photos, then come back to the setup sheet; the next
  // start creates its own fresh session id anyway.
  try {
    await storage.clearSession(currentSessionId);
  } catch (error) {
    log(`清理会话失败：${errorMessage(error)}`);
  }
  location.reload();
});
sensors.onUpdate = () => {
  if (mode === 'capturing' && controller.target) {
    ui.hint.textContent = controller.describe(controller.target);
  }
};

updateProgress(0);
setMode('setup');
populateCameras().catch((error: unknown) => {
  log(`枚举摄像头失败：${errorMessage(error)}`);
});
requestAnimationFrame(loop);
