import { Camera } from './camera.js';
import { Planner } from './planner.js';
import { SensorTracker, normalizeDegrees } from './sensors.js';
import { Storage } from './storage.js';
import type { CaptureSession, ShotMeta, TargetNode } from './types.js';

type Mode = 'setup' | 'capturing' | 'paused' | 'complete';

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
  progressFill: el<HTMLElement>('progressFill'),
  hint: el<HTMLElement>('hint'),
  setup: el<HTMLElement>('setup'),
  setupInfo: el<HTMLElement>('setupInfo'),
  result: el<HTMLElement>('result'),
  resultSummary: el<HTMLElement>('resultSummary'),
  resultList: el<HTMLElement>('resultList'),
  debugLog: el<HTMLElement>('debugLog'),
  cameraSelect: el<HTMLSelectElement>('cameraSelect'),
  btnCameraPermission: el<HTMLButtonElement>('btnCameraPermission'),
  btnEnumerate: el<HTMLButtonElement>('btnEnumerate'),
  btnUltraWide: el<HTMLButtonElement>('btnUltraWide'),
  btnCamera: el<HTMLButtonElement>('btnCamera'),
  btnOrientation: el<HTMLButtonElement>('btnOrientation'),
  btnMotion: el<HTMLButtonElement>('btnMotion'),
  btnSensors: el<HTMLButtonElement>('btnSensors'),
  btnReady: el<HTMLButtonElement>('btnReady'),
  btnStart: el<HTMLButtonElement>('btnStart'),
  btnPause: el<HTMLButtonElement>('btnPause'),
  btnResume: el<HTMLButtonElement>('btnResume'),
  btnCancel: el<HTMLButtonElement>('btnCancel'),
  btnSetup: el<HTMLButtonElement>('btnSetup'),
  btnCopyDebug: el<HTMLButtonElement>('btnCopyDebug'),
  btnExport: el<HTMLButtonElement>('btnExport'),
  btnRestart: el<HTMLButtonElement>('btnRestart'),
};

const camera = new Camera(video);
const sensors = new SensorTracker();
const planner = new Planner();
const storage = new Storage();

let mode: Mode = 'setup';
let session: CaptureSession = newSession();
let target: TargetNode | null = null;
let stableSince = 0;
let lastCaptureAt = 0;
let flashUntil = 0;

function newSession(): CaptureSession {
  return {
    id: `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    startedAt: Date.now(),
    total: planner.total,
    captured: 0,
    finished: false,
  };
}

function log(message: string): void {
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const line = `[${time}] ${message}`;
  ui.debugLog.textContent += line + '\n';
  ui.setupInfo.textContent = line;
}

camera.onLog = log;

function setMode(next: Mode): void {
  mode = next;
  ui.status.textContent = next === 'capturing' ? '拍摄中' :
    next === 'paused' ? '已暂停' : next === 'complete' ? '已完成' : '准备';
  ui.btnStart.disabled = next !== 'paused';
  ui.btnPause.disabled = next !== 'capturing';
  ui.btnResume.disabled = next !== 'paused';
  ui.btnCancel.disabled = next === 'setup' || next === 'complete';
}

function progress(): number {
  return planner.total === 0 ? 0 : (planner.capturedCount / planner.total) * 100;
}

function updateProgress(): void {
  const value = Math.round(progress());
  ui.progressText.textContent = `${value}%`;
  ui.progressFill.style.width = `${value}%`;
  session.captured = planner.capturedCount;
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

function drawNode(
  x: number, y: number, captured: boolean, isTarget: boolean, radius: number
): void {
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fillStyle = captured ? '#3ddc84' : '#ffffff44';
  context.fill();
  if (isTarget) {
    context.beginPath();
    context.arc(x, y, radius + 8, 0, Math.PI * 2);
    context.strokeStyle = '#4da3ff';
    context.lineWidth = 3;
    context.stroke();
  }
}

function draw(): void {
  resizeCanvas();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  context.clearRect(0, 0, width, height);

  const heading = sensors.attitude.heading;
  const pitch = sensors.pitch();

  for (const node of planner.nodes) {
    const projected = planner.project(node, heading, pitch, width, height);
    if (!projected.visible) continue;
    drawNode(projected.x, projected.y, node.captured, node === target, 7);
  }

  if (target) {
    const projected = planner.project(target, heading, pitch, width, height);
    const centerX = width / 2;
    const centerY = height / 2;
    context.beginPath();
    context.moveTo(centerX, centerY);
    context.lineTo(projected.x, projected.y);
    context.strokeStyle = '#4da3ffaa';
    context.lineWidth = 2;
    context.stroke();
  }

  if (Date.now() < flashUntil) {
    context.fillStyle = 'rgba(255,255,255,0.55)';
    context.fillRect(0, 0, width, height);
  }
}

function describeDirection(node: TargetNode): string {
  const yawError = normalizeDegrees(node.yaw - sensors.attitude.heading);
  const pitchError = node.pitch - sensors.pitch();
  const horizontal = Math.abs(yawError) > 6
    ? (yawError > 0 ? '向右旋转' : '向左旋转') : '水平已对准';
  const vertical = Math.abs(pitchError) > 6
    ? (pitchError > 0 ? '向上抬手机' : '向下压手机') : '俯仰已对准';
  const stable = sensors.rotationMagnitude() < 15 ? '保持稳定…' : '请放慢速度';
  return `${horizontal} · ${vertical} · ${stable}`;
}

function chooseTarget(): void {
  const next = planner.nextTarget(sensors.attitude.heading, sensors.pitch());
  if (next && next !== target) {
    target = next;
    stableSince = 0;
  }
}

async function captureCurrentTarget(): Promise<void> {
  if (!target) return;
  const node = target;
  try {
    const photo = await camera.takePhoto();
    const settings = camera.settings();
    const meta: ShotMeta = {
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
    target = null;
    log(`拍摄 ${node.index + 1}/${planner.total}：${photo.width}×${photo.height}`);
    updateProgress();
    if (planner.capturedCount >= planner.total) finish();
  } catch (error) {
    log(`拍照失败：${(error as Error).message}`);
  }
}

function checkAutoCapture(now: number): void {
  if (mode !== 'capturing') return;
  if (now - lastCaptureAt < 700) return;
  if (!target) chooseTarget();
  if (!target) return;

  const yawError = Math.abs(normalizeDegrees(target.yaw - sensors.attitude.heading));
  const pitchError = Math.abs(target.pitch - sensors.pitch());
  const stable = sensors.rotationMagnitude() < 15;
  ui.hint.textContent = describeDirection(target);

  if (yawError <= 9 && pitchError <= 9 && stable) {
    if (stableSince === 0) stableSince = now;
    if (now - stableSince >= 800) {
      void captureCurrentTarget();
    }
  } else {
    stableSince = 0;
  }
}

function loop(): void {
  draw();
  checkAutoCapture(Date.now());
  requestAnimationFrame(loop);
}

function finish(): void {
  session.finished = true;
  void storage.saveSession(session);
  setMode('complete');
  ui.result.classList.remove('hidden');
  ui.resultSummary.textContent = `共 ${planner.capturedCount} 张，${progress().toFixed(0)}% 覆盖`;
  ui.resultList.textContent = `session: ${session.id}\nready for stitching (next phase)`;
  ui.hint.textContent = '拍摄完成';
}

function debugInfo(): string {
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

async function openSelectedCamera(): Promise<void> {
  const id = ui.cameraSelect.value;
  if (!id) {
    log('请先枚举摄像头');
    return;
  }
  await camera.open(id);
  await populateCameras();
  log('摄像头已连接');
}

async function grantCameraAndEnumerate(): Promise<void> {
  try {
    await camera.requestPermission();
    log('摄像头权限已取得');
  } catch (error) {
    log(`摄像头权限失败：${(error as Error).message}`);
  }
  await populateCameras();
  log(`枚举到 ${camera.devices.length} 个摄像头`);
}

ui.btnCameraPermission.addEventListener('click', grantCameraAndEnumerate);
ui.btnEnumerate.addEventListener('click', grantCameraAndEnumerate);
ui.btnSetup.addEventListener('click', () => {
  if (mode === 'capturing') setMode('paused');
  ui.setup.classList.remove('hidden');
});
ui.btnUltraWide.addEventListener('click', async () => {
  await populateCameras();
  const preferred = camera.findUltraWide();
  if (preferred) {
    ui.cameraSelect.value = preferred.deviceId;
    await openSelectedCamera();
  } else {
    log('没有找到超广角相机');
  }
});
ui.btnCamera.addEventListener('click', async () => {
  try {
    await openSelectedCamera();
  } catch (error) {
    log(`连接失败：${(error as Error).message}`);
  }
});
ui.btnOrientation.addEventListener('click', async () => {
  log(await sensors.requestOrientation());
});
ui.btnMotion.addEventListener('click', async () => {
  log(await sensors.requestMotion());
});
ui.btnSensors.addEventListener('click', () => {
  sensors.start();
  log('传感器已启动');
});
ui.btnReady.addEventListener('click', async () => {
  try {
    if (!camera.stream) await openSelectedCamera();
    sensors.start();
    session = newSession();
    planner.reset();
    updateProgress();
    ui.setup.classList.add('hidden');
    ui.result.classList.add('hidden');
    setMode('capturing');
    chooseTarget();
    log('进入拍摄界面');
  } catch (error) {
    log(`无法进入拍摄：${(error as Error).message}`);
  }
});

ui.btnStart.addEventListener('click', () => {
  if (mode === 'paused') setMode('capturing');
});
ui.btnPause.addEventListener('click', () => {
  setMode('paused');
  ui.hint.textContent = '已暂停，点「继续」恢复';
});
ui.btnResume.addEventListener('click', () => {
  setMode('capturing');
  stableSince = 0;
  chooseTarget();
});
ui.btnCancel.addEventListener('click', () => {
  setMode('complete');
  ui.resultSummary.textContent = `已结束，完成 ${planner.capturedCount}/${planner.total} 张`;
  ui.result.classList.remove('hidden');
});
ui.btnCopyDebug.addEventListener('click', async () => {
  const text = debugInfo();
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
ui.btnRestart.addEventListener('click', () => location.reload());

sensors.onUpdate = () => {
  if (mode === 'capturing' && target) ui.hint.textContent = describeDirection(target);
};

updateProgress();
setMode('setup');
void populateCameras();
requestAnimationFrame(loop);
