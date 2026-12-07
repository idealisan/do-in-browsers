import { Camera } from './camera.js';
import { BUILD_ID, BUILT_AT } from './build-info.js';
import { CaptureController } from './capture.js';
import type { CaptureHooks } from './capture.js';
import { loadCv } from './cv.js';
import { errorMessage } from './errors.js';
import { persistShot, withTimeout } from './imaging.js';
import { Planner, displayFocal, levelBasis, preferContain } from './planner.js';
import { SensorTracker, screenAngle } from './sensors.js';
import type { Direction } from './sensors.js';
import { Storage } from './storage.js';
import { PanoAccumulator } from './stitch.js';
import { stitchWithWasm } from './wasm-stitch.js';
import type { CaptureSession, ShotMeta, TargetNode } from './types.js';

type Mode = 'setup' | 'capturing' | 'paused' | 'complete';

/** Aligned targets are drawn larger than the rest. */
const ALIGNED_RADIUS = 44;
/** Comfortable touch target, not a measured size. */
const NODE_RADIUS = 11;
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
  btnStitch: el<HTMLButtonElement>('btnStitch'),
  btnDownloadPano: el<HTMLButtonElement>('btnDownloadPano'),
  panoViewWrap: el<HTMLElement>('panoViewWrap'),
  panoView: el<HTMLCanvasElement>('panoView'),
  panoBadge: el<HTMLElement>('panoBadge'),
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
      screenAngle: screenAngle(),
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
  // On iOS every canvas resize throws the backing store away. Only draw
  // after the element actually has a size, otherwise the first frame after a
  // rotation can be cleared and the next resize clears the dots again.
  const ready = width >= 2 && height >= 2;

  const stage = ui.stage;
  if (ready && mode === 'capturing' && sensors.orientationFresh()) {
    // The full camera axes, roll included: the dots must sit where the world
    // sits in the preview, not on an artificial level frame. The focal comes
    // from the real preview frame and the fit the video element is using, so
    // a cover crop or a letterboxed frame never shifts the dots.
    const basis = sensors.basis();
    const fit = preferContain(video.videoWidth, video.videoHeight, width, height)
      ? 'contain'
      : 'cover';
    stage.classList.toggle('fit-contain', fit === 'contain');
    const focal = displayFocal(
      video.videoWidth, video.videoHeight, width, height, planner.longFov, fit,
    );
    const aligned = controller.alignedNode();
    for (const node of planner.nodes) {
      if (node.captured) continue;
      const projected = planner.project(node, basis, width, height, focal);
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

  if (ready && Date.now() < flashUntil) {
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
  resetPanoPanel();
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
      '照片保存在浏览器 IndexedDB；下方可生成本地 360° 全景。',
    ].join('\n');
  } catch (error) {
    ui.resultList.textContent = `读取已存照片失败：${errorMessage(error)}`;
  }
}

/** Vertical field of view of the on-page panorama viewer, in degrees. */
const PANO_VIEW_FOV = 65;
const PANO_WIDTH = 2048;
const STITCH_DECODE_LONG_SIDE = 1024;
let panoCanvas: HTMLCanvasElement | null = null;
let panoYaw = 0;
let panoPitch = 0;
let panoDrag: { x: number; y: number; yaw: number; pitch: number } | null = null;
let stitching = false;

function resetPanoPanel(): void {
  panoCanvas = null;
  panoDrag = null;
  panoYaw = 0;
  panoPitch = 0;
  stitching = false;
  ui.panoViewWrap.classList.add('hidden');
  ui.btnDownloadPano.classList.add('hidden');
  ui.btnStitch.disabled = false;
  ui.panoBadge.textContent = '拖动查看';
}

/** Decode one stored JPEG; maxLongSide <= 0 keeps the full resolution. */
async function decodeShot(blob: Blob, maxLongSide = STITCH_DECODE_LONG_SIDE): Promise<ImageData> {
  let width = 0;
  let height = 0;
  let source: CanvasImageSource;
  let release: (() => void) | null = null;
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    width = bitmap.width;
    height = bitmap.height;
    source = bitmap;
    release = () => bitmap.close();
  } else {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.src = url;
    await image.decode();
    width = image.naturalWidth;
    height = image.naturalHeight;
    source = image;
    release = () => URL.revokeObjectURL(url);
  }
  try {
    const scale = maxLongSide > 0 ? Math.min(1, maxLongSide / Math.max(width, height)) : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round(width * scale));
    canvas.height = Math.max(2, Math.round(height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('无法创建解码画布');
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    release?.();
  }
}

/** Show a finished equirect panorama in the result sheet and enable download. */
function showPanoResult(
  width: number,
  height: number,
  pixels: Uint8ClampedArray<ArrayBuffer>,
  coverage: number,
): void {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建全景画布');
  context.putImageData(new ImageData(pixels, width, height), 0, 0);
  panoCanvas = canvas;
  panoYaw = 0;
  panoPitch = 0;
  ui.panoViewWrap.classList.remove('hidden');
  ui.btnDownloadPano.classList.remove('hidden');
  ui.panoBadge.textContent = `${(coverage * 100).toFixed(0)}% 覆盖 · 拖动查看`;
  drawPanoView();
}

/** WASM path: OpenCV feature alignment + warp + multiband blend. */
async function generatePanoWasm(cv: unknown, metas: ShotMeta[]): Promise<void> {
  const sources = metas.map((meta) => ({
    meta,
    // Full resolution for warping; features are downscaled inside. Decoded
    // one shot at a time so twenty 12 MP frames never sit in memory at once.
    loadImage: async () => decodeShot((await storage.loadShot(meta)).blob, 0),
  }));
  const result = await stitchWithWasm(cv as never, sources, planner.nodes, {
    width: PANO_WIDTH,
    longFov: planner.longFov,
    onProgress: (message) => { ui.panoBadge.textContent = message; },
  });
  showPanoResult(result.width, result.height, result.pixels, result.coverage);
  log(
    `全景完成（WASM）：${result.width}×${result.height}，${result.used} 张，` +
    `覆盖 ${(result.coverage * 100).toFixed(0)}%` +
    (result.skipped ? `，跳过 ${result.skipped} 张` : '') +
    `，匹配边 ${result.edgesUsed}/${result.edgesUsed + result.edgesDropped}` +
    `，姿态最大修正 ${result.maxCorrectionDeg.toFixed(1)}°`,
  );
  if (result.coverage < 0.6) log('全景覆盖率偏低：可能有些方向没有拍到');
}

/** Pure-JS fallback: pose projection without feature matching. */
async function generatePanoJs(metas: ShotMeta[]): Promise<void> {
  const accumulator = new PanoAccumulator({ width: PANO_WIDTH, longFov: planner.longFov });
  let done = 0;
  for (const meta of metas) {
    try {
      const shot = await storage.loadShot(meta);
      accumulator.add({ meta, image: await decodeShot(shot.blob) });
    } catch (error) {
      log(`全景：跳过节点 ${meta.nodeIndex + 1}（${errorMessage(error)}）`);
    }
    done += 1;
    ui.panoBadge.textContent = `拼接 ${done}/${metas.length}`;
    // Let the sheet repaint between shots; decoding is the slow part.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const result = accumulator.finish();
  if (result.used === 0) throw new Error('没有可用的照片');
  showPanoResult(result.width, result.height, result.pixels, result.coverage);
  log(
    `全景完成（纯 JS）：${result.width}×${result.height}，${result.used} 张，` +
    `覆盖 ${(result.coverage * 100).toFixed(0)}%` +
    (result.skipped ? `，跳过 ${result.skipped} 张` : ''),
  );
  if (result.coverage < 0.6) log('全景覆盖率偏低：可能有些方向没有拍到');
}

/** Stitch every stored shot into an equirectangular canvas, on this device. */
async function generatePano(): Promise<void> {
  if (stitching || !session.finished) return;
  stitching = true;
  ui.btnStitch.disabled = true;
  ui.panoBadge.textContent = '准备拼接…';
  try {
    const metas = await storage.shotMeta(session.id);
    metas.sort((left, right) => left.nodeIndex - right.nodeIndex);
    if (metas.length === 0) throw new Error('本次会话没有已存照片');
    // Prefer the OpenCV WASM pipeline: feature alignment fixes compass drift
    // and the WASM warp/blend is far faster than the pure-JS splat.
    ui.panoBadge.textContent = '加载拼接引擎…';
    const cv = await loadCv();
    if (cv) {
      try {
        await generatePanoWasm(cv, metas);
        return;
      } catch (error) {
        log(`WASM 拼接失败，回退纯 JS：${errorMessage(error)}`);
      }
    } else {
      log('OpenCV WASM 不可用，使用纯 JS 姿态投影');
    }
    ui.panoBadge.textContent = '读取照片…';
    await generatePanoJs(metas);
  } catch (error) {
    log(`生成全景失败：${errorMessage(error)}`);
    ui.panoBadge.textContent = '生成失败，可以重试';
  } finally {
    stitching = false;
    ui.btnStitch.disabled = false;
  }
}

/** Draw the viewport window of the equirect panorama; drag moves it. */
function drawPanoView(): void {
  if (!panoCanvas) return;
  const canvas = ui.panoView;
  const cssWidth = canvas.clientWidth;
  const cssHeight = canvas.clientHeight;
  if (!cssWidth || !cssHeight) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext('2d');
  if (!context) return;
  context.fillStyle = '#111';
  context.fillRect(0, 0, pixelWidth, pixelHeight);

  const source = panoCanvas;
  const ppd = pixelHeight / PANO_VIEW_FOV;
  const viewDegrees = Math.min(180, pixelWidth / ppd);
  const srcHeight = Math.min(source.height, (PANO_VIEW_FOV / 180) * source.height);
  const srcWidth = (viewDegrees / 360) * source.width;
  const srcY = Math.max(0, Math.min(
    source.height - srcHeight,
    ((90 - (panoPitch + PANO_VIEW_FOV / 2)) / 180) * source.height,
  ));
  const srcX = ((((panoYaw - viewDegrees / 2 + 180) / 360) * source.width) +
    source.width) % source.width;

  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  if (srcX + srcWidth <= source.width) {
    context.drawImage(
      source, srcX, srcY, srcWidth, srcHeight,
      0, 0, pixelWidth, pixelHeight,
    );
  } else {
    // Wrap across the 180th meridian: draw the two halves separately.
    const firstWidth = source.width - srcX;
    const firstDrawn = (firstWidth / srcWidth) * pixelWidth;
    context.drawImage(
      source, srcX, srcY, firstWidth, srcHeight,
      0, 0, firstDrawn, pixelHeight,
    );
    context.drawImage(
      source, 0, srcY, srcWidth - firstWidth, srcHeight,
      firstDrawn, 0, pixelWidth - firstDrawn, pixelHeight,
    );
  }
}

function panoPointerDown(event: PointerEvent): void {
  if (!panoCanvas) return;
  panoDrag = { x: event.clientX, y: event.clientY, yaw: panoYaw, pitch: panoPitch };
  ui.panoView.setPointerCapture(event.pointerId);
  ui.panoView.style.cursor = 'grabbing';
}

function panoPointerMove(event: PointerEvent): void {
  if (!panoDrag) return;
  const dpr = window.devicePixelRatio || 1;
  const ppd = (ui.panoView.height / dpr) / PANO_VIEW_FOV;
  const limit = 90 - PANO_VIEW_FOV / 2;
  panoYaw = ((panoDrag.yaw - (event.clientX - panoDrag.x) / ppd + 540) % 360 + 360) % 360 - 180;
  panoPitch = Math.max(-limit, Math.min(limit, panoDrag.pitch + (event.clientY - panoDrag.y) / ppd));
  drawPanoView();
}

function panoPointerUp(event: PointerEvent): void {
  panoDrag = null;
  ui.panoView.style.cursor = '';
  if (ui.panoView.hasPointerCapture(event.pointerId)) {
    ui.panoView.releasePointerCapture(event.pointerId);
  }
}

ui.btnStitch.addEventListener('click', () => { void generatePano(); });
ui.btnDownloadPano.addEventListener('click', () => {
  if (!panoCanvas) return;
  panoCanvas.toBlob((blob) => {
    if (!blob) {
      log('导出全景失败：编码为空');
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${session.id}-pano.jpg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    log(`全景图已导出：${(blob.size / 1024 / 1024).toFixed(1)} MB`);
  }, 'image/jpeg', 0.9);
});
ui.panoView.addEventListener('pointerdown', panoPointerDown);
ui.panoView.addEventListener('pointermove', panoPointerMove);
ui.panoView.addEventListener('pointerup', panoPointerUp);
ui.panoView.addEventListener('pointercancel', panoPointerUp);
ui.panoView.addEventListener('pointerleave', (event) => {
  if (panoDrag) panoPointerUp(event);
});
window.addEventListener('resize', () => drawPanoView());
window.addEventListener('orientationchange', () => setTimeout(drawPanoView, 250));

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
    `screen: angle=${screenAngle()} type=${typeof screen === 'undefined' ? 'n/a' : screen.orientation?.type ?? 'n/a'}`,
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
    `pano: ${panoCanvas ? `${panoCanvas.width}x${panoCanvas.height}` : 'none'}, stitching=${stitching}`,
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

/** Console only, never in the visible log: a failed open can carry device info. */
function consoleOnly(message: string): void {
  if (typeof console !== 'undefined') console.log(`[pano] ${message}`);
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
  let step = '申请权限';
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

    step = '枚举摄像头';
    await populateCameras();
    step = '打开摄像头';
    const preferred = camera.findUltraWide() ?? camera.devices[0] ?? null;
    if (preferred) {
      ui.cameraSelect.value = preferred.deviceId;
      await camera.open(preferred.deviceId);
      log(`使用摄像头：${preferred.label}`);
    }
    step = '启动传感器';
    sensors.start();

    // Always a fresh session: previously stored photos belong to an earlier,
    // possibly unrelated scene and must never be counted as this panorama.
    currentSessionId = newSessionId();
    session = newSession();
    planner.reset();
    finished = false;
    resetPanoPanel();
    updateProgress(0);
    ui.setup.classList.add('hidden');
    ui.result.classList.add('hidden');
    setMode('capturing');
    controller.begin();
    log('开始拍摄：0/20');
  } catch (error) {
    const message = errorMessage(error);
    const name = error instanceof Error ? `${error.name}${error instanceof DOMException ? `(${error.name})` : ''}` : typeof error;
    // Report which step failed: "无法开始" alone gave no hint whether it was
    // permission, enumeration or the camera open.
    log(`无法开始（${step}）：${message}`);
    consoleOnly(`无法开始（${step}）：${name}: ${message}`);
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
