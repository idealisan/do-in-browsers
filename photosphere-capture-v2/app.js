/*
 * PhotoSphere Capture — first probe build.
 *
 * Goal: on iPhone Safari, discover which cameras are actually exposed, show
 * them in a select, and preview the chosen one. Nothing is captured yet.
 *
 * iOS Safari notes baked into this file:
 *  - getUserMedia requires a secure context (HTTPS; localhost is fine).
 *  - Device labels and deviceIds are masked until the user grants permission.
 *  - `deviceId: {exact}` is not reliable on iOS, so every exact attempt falls
 *    back to `facingMode: {ideal}` and finally to a plain video constraint.
 *  - `playsinline` + `muted` + `autoplay` are required for inline video.
 */

const el = {
  standaloneBadge: document.getElementById('standaloneBadge'),
  envBadges: document.getElementById('envBadges'),
  btnProbe: document.getElementById('btnProbe'),
  btnRefresh: document.getElementById('btnRefresh'),
  btnStop: document.getElementById('btnStop'),
  cameraSelect: document.getElementById('cameraSelect'),
  preview: document.getElementById('preview'),
  previewPlaceholder: document.getElementById('previewPlaceholder'),
  trackInfo: document.getElementById('trackInfo'),
  deviceList: document.getElementById('deviceList'),
  rawJson: document.getElementById('rawJson'),
  log: document.getElementById('log'),
  resolutionBadge: document.getElementById('resolutionBadge'),
  cameraCountBadge: document.getElementById('cameraCountBadge'),
  deviceCountText: document.getElementById('deviceCountText'),
  modeBadge: document.getElementById('modeBadge'),
  btnSensors: document.getElementById('btnSensors'),
  btnSensorsStop: document.getElementById('btnSensorsStop'),
  btnOrientation: document.getElementById('btnOrientation'),
  btnMotion: document.getElementById('btnMotion'),
  btnCopyDebug: document.getElementById('btnCopyDebug'),
  btnResolution: document.getElementById('btnResolution'),
  btnUltraWide: document.getElementById('btnUltraWide'),
  resolutionProbe: document.getElementById('resolutionProbe'),
  sensorPermission: document.getElementById('sensorPermission'),
  sensorStatusBadge: document.getElementById('sensorStatusBadge'),
  sHeading: document.getElementById('sHeading'),
  sAlpha: document.getElementById('sAlpha'),
  sBeta: document.getElementById('sBeta'),
  sGamma: document.getElementById('sGamma'),
  sRotationRate: document.getElementById('sRotationRate'),
  sAcceleration: document.getElementById('sAcceleration'),
};

let currentStream = null;
let lastDevices = [];
let autoSelected = false;

// iPhone Pro 上的 label 例如 "Back Ultra Wide Camera" / "后置超广角相机"。
const ULTRA_WIDE_PATTERNS = [/ultra\s*wide/i, /ultra-wide/i, /ultrawide/i, /超广角/i];
const BACK_PATTERNS = [/back/i, /rear/i, /environment/i, /后置/i, /后摄/i];

function log(message, level = '') {
  const line = document.createElement('div');
  line.className = 'line' + (level ? ' ' + level : '');
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  line.textContent = `[${time}] ${message}`;
  el.log.appendChild(line);
  el.log.scrollTop = el.log.scrollHeight;
}

function badge(text, level = '') {
  const span = document.createElement('span');
  span.className = 'badge' + (level ? ' ' + level : '');
  span.textContent = text;
  return span;
}

function mediaSupported() {
  return !!(navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === 'function' &&
    typeof navigator.mediaDevices.enumerateDevices === 'function');
}

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function updateEnvironment() {
  el.envBadges.innerHTML = '';
  el.envBadges.appendChild(badge(
    window.isSecureContext ? '安全上下文 ✓' : '非安全上下文 ✗',
    window.isSecureContext ? 'ok' : 'err'
  ));
  el.envBadges.appendChild(badge(
    mediaSupported() ? '媒体 API ✓' : '媒体 API 不可用 ✗',
    mediaSupported() ? 'ok' : 'err'
  ));
  el.envBadges.appendChild(badge(isIOS() ? 'iOS 设备' : '非 iOS 设备', isIOS() ? 'warn' : ''));
  const browser = isIOS() ? 'iOS Safari' :
    /Macintosh/.test(navigator.userAgent) ? 'macOS Safari' : '其他浏览器';
  el.envBadges.appendChild(badge(browser));

  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  el.standaloneBadge.textContent = standalone ? 'PWA 独立模式' : '网页模式';
  el.standaloneBadge.className = 'badge' + (standalone ? ' ok' : '');

  if (!window.isSecureContext || !mediaSupported()) {
    log('当前环境不能调用摄像头：请使用 HTTPS（或 localhost）并确认浏览器支持 getUserMedia。', 'error');
    el.btnProbe.disabled = true;
    el.btnRefresh.disabled = true;
  }
}

function guessFacing(device) {
  const label = (device.label || '').toLowerCase();
  if (/front|user|前置|face|自拍/.test(label)) return 'user';
  if (/back|rear|environment|后置|后摄|wide|ultra|tele/.test(label)) return 'environment';
  return 'unknown';
}

function isUltraWide(device) {
  return ULTRA_WIDE_PATTERNS.some((pattern) => pattern.test(device.label || ''));
}

function isBackCamera(device) {
  return BACK_PATTERNS.some((pattern) => pattern.test(device.label || ''));
}

// Prefer a rear ultra-wide camera; fall back to any ultra-wide label.
function findPreferredDevice(devices) {
  return devices.find((d) => isUltraWide(d) && isBackCamera(d)) ||
    devices.find((d) => isUltraWide(d)) || null;
}

function labelLooksMasked(device) {
  const label = device.label || '';
  return label === '' || /^camera\s*\d+$/i.test(label);
}

function stopStream() {
  if (!currentStream) return;
  currentStream.getTracks().forEach((track) => track.stop());
  currentStream = null;
  el.preview.srcObject = null;
  el.preview.classList.remove('active');
  el.previewPlaceholder.style.display = '';
  el.trackInfo.innerHTML = '';
  log('已停止预览');
}

async function requestPermissionStream() {
  const attempts = [
    { name: 'facingMode=environment', constraints: { video: { facingMode: { ideal: 'environment' } }, audio: false } },
    { name: 'facingMode=user', constraints: { video: { facingMode: { ideal: 'user' } }, audio: false } },
    { name: 'video=true', constraints: { video: true, audio: false } },
  ];
  for (const attempt of attempts) {
    try {
      log(`尝试获取权限：${attempt.name} …`);
      const stream = await navigator.mediaDevices.getUserMedia(attempt.constraints);
      log(`权限获取成功：${attempt.name}`, 'ok');
      return stream;
    } catch (err) {
      log(`${attempt.name} 失败：${err.name} ${err.message || ''}`, 'error');
    }
  }
  return null;
}

async function refreshDevices({ requestPermission = false } = {}) {
  if (!mediaSupported()) return [];

  if (requestPermission && !currentStream) {
    const stream = await requestPermissionStream();
    if (!stream) {
      log('未能取得摄像头权限，设备标签可能仍然是遮蔽状态。', 'error');
    } else {
      currentStream = stream;
      attachStream(stream);
    }
  }

  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (err) {
    log(`枚举失败：${err.name} ${err.message || ''}`, 'error');
    return [];
  }
  lastDevices = devices.filter((d) => d.kind === 'videoinput');
  renderDevices(lastDevices);
  populateSelect(lastDevices);
  el.rawJson.textContent = JSON.stringify(devices, null, 2);
  el.cameraCountBadge.textContent = `${lastDevices.length} 个`;
  el.deviceCountText.textContent = `(${lastDevices.length})`;
  log(`枚举完成：共 ${devices.length} 个设备，其中摄像头 ${lastDevices.length} 个`, 'ok');

  if (!autoSelected && lastDevices.length > 0) {
    const preferred = findPreferredDevice(lastDevices);
    if (preferred) {
      autoSelected = true;
      const value = `device:${preferred.deviceId}`;
      el.cameraSelect.value = value;
      log(`默认选中：${preferred.label || '未命名摄像头'}（后置超广角）`, 'ok');
      if (requestPermission) {
        await openCamera(value);
      }
    } else {
      autoSelected = true; // 已枚举但没有明确标签，尊重用户手动选择
      log('没有匹配到"后置超广角"，保持默认选项', 'warn');
    }
  }
  return lastDevices;
}

function renderDevices(devices) {
  el.deviceList.innerHTML = '';
  if (devices.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'device';
    empty.textContent = '没有找到 videoinput 设备';
    el.deviceList.appendChild(empty);
    return;
  }
  devices.forEach((device, index) => {
    const row = document.createElement('div');
    row.className = 'device' + (isUltraWide(device) ? ' preferred' : '');
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = `${index + 1}. ${device.label || '（标签被浏览器遮蔽）'}${isUltraWide(device) ? ' ★' : ''}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [
      `deviceId: ${device.deviceId || '(empty)'}`,
      `groupId: ${device.groupId || '(empty)'}`,
      `facing 推测: ${guessFacing(device)}`,
      labelLooksMasked(device) ? '标签状态: 未授权/遮蔽' : '标签状态: 可见',
    ].join(' · ');
    row.appendChild(name);
    row.appendChild(meta);
    el.deviceList.appendChild(row);
  });
}

function populateSelect(devices) {
  const previous = el.cameraSelect.value;
  el.cameraSelect.innerHTML = '';

  const groupDefault = document.createElement('optgroup');
  groupDefault.label = '默认约束（facingMode）';
  [
    ['facing:environment', '默认：后置 / environment'],
    ['facing:user', '默认：前置 / user'],
  ].forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    groupDefault.appendChild(option);
  });
  el.cameraSelect.appendChild(groupDefault);

  const groupDevices = document.createElement('optgroup');
  groupDevices.label = `枚举到的摄像头 (${devices.length})`;
  devices.forEach((device, index) => {
    const option = document.createElement('option');
    option.value = `device:${device.deviceId}`;
    const facing = guessFacing(device);
    option.textContent = `${device.label || `摄像头 ${index + 1}（标签遮蔽）`}  [${facing}]`;
    groupDevices.appendChild(option);
  });
  el.cameraSelect.appendChild(groupDevices);

  if (previous && [...el.cameraSelect.options].some((o) => o.value === previous)) {
    el.cameraSelect.value = previous;
  }
}

async function openCamera(value) {
  stopStream();
  if (!value) return;

  const attempts = [];
  if (value.startsWith('device:')) {
    const deviceId = value.slice('device:'.length);
    const device = lastDevices.find((d) => d.deviceId === deviceId);
    attempts.push({
      name: `deviceId exact (${deviceId.slice(0, 12)}…)`,
      constraints: { video: { deviceId: { exact: deviceId } }, audio: false },
    });
    const facing = device ? guessFacing(device) : 'unknown';
    if (facing !== 'unknown') {
      attempts.push({
        name: `facingMode ideal (${facing})`,
        constraints: { video: { facingMode: { ideal: facing } }, audio: false },
      });
    }
  } else if (value.startsWith('facing:')) {
    const facing = value.slice('facing:'.length);
    attempts.push({
      name: `facingMode ideal (${facing})`,
      constraints: { video: { facingMode: { ideal: facing } }, audio: false },
    });
  }
  attempts.push({ name: 'video=true 兜底', constraints: { video: true, audio: false } });

  // Try high-resolution ideal constraints first, then the original attempts as
  // fallbacks (WebKit may ignore or reject width/height constraints).
  const hiRes = attempts.map((attempt) => {
    const video = attempt.constraints.video;
    const highVideo = (video && typeof video === 'object')
      ? { ...video, width: { ideal: 3840 }, height: { ideal: 2160 } }
      : { width: { ideal: 3840 }, height: { ideal: 2160 } };
    return {
      name: attempt.name + ' + 高分辨率',
      constraints: { ...attempt.constraints, video: highVideo },
    };
  }).concat(attempts);

  for (const attempt of hiRes) {
    try {
      log(`打开摄像头：${attempt.name} …`);
      const stream = await navigator.mediaDevices.getUserMedia(attempt.constraints);
      currentStream = stream;
      attachStream(stream);
      log(`打开成功：${attempt.name}`, 'ok');
      // Labels can become visible once a stream is live.
      await refreshDevices();
      return;
    } catch (err) {
      log(`${attempt.name} 失败：${err.name} ${err.message || ''}`, 'error');
    }
  }
  log('所有约束都打不开摄像头。', 'error');
}

function attachStream(stream) {
  const video = el.preview;
  video.srcObject = stream;
  video.classList.add('active');
  el.previewPlaceholder.style.display = 'none';
  video.play().catch(() => log('video.play() 被浏览器拦截，请点击页面后再试。', 'error'));

  const track = stream.getVideoTracks()[0];
  if (!track) return;
  const settings = track.getSettings ? track.getSettings() : {};
  const capabilities = track.getCapabilities ? track.getCapabilities() : {};
  const constraints = track.getConstraints ? track.getConstraints() : {};

  video.addEventListener('loadedmetadata', () => {
    showTrackInfo(settings, capabilities, constraints, video);
  }, { once: true });
  showTrackInfo(settings, capabilities, constraints, video);
  track.addEventListener('ended', () => {
    log('摄像头轨道结束（可能被系统回收或权限撤销）', 'error');
    stopStream();
  });
}

function showTrackInfo(settings, capabilities, constraints, video) {
  if (video.videoWidth && video.videoHeight) {
    el.resolutionBadge.textContent = `${video.videoWidth}×${video.videoHeight}`;
  }
  const capMax = capabilities && capabilities.width && capabilities.height
    ? `${capabilities.width.max} × ${capabilities.height.max}` : '(未提供)';
  const rows = [
    ['分辨率', `${video.videoWidth || '?'} × ${video.videoHeight || '?'}`],
    ['能力上限', capMax],
    ['label', settings.label || '(隐藏)'],
    ['deviceId', settings.deviceId || '(未提供)'],
    ['groupId', settings.groupId || '(未提供)'],
    ['facingMode', settings.facingMode || '(未提供)'],
    ['frameRate', settings.frameRate != null ? String(settings.frameRate) : '(未提供)'],
    ['width / height', `${settings.width ?? '?'} / ${settings.height ?? '?'}`],
    ['constraints', JSON.stringify(constraints)],
    ['capabilities', JSON.stringify(capabilities)],
  ];
  el.trackInfo.innerHTML = '';
  rows.forEach(([key, value]) => {
    const k = document.createElement('div');
    k.className = 'k';
    k.textContent = key;
    const v = document.createElement('div');
    v.className = 'v';
    v.textContent = value;
    el.trackInfo.appendChild(k);
    el.trackInfo.appendChild(v);
  });
}

/* ---------- 方向与运动传感器 ---------- */
let sensorsListening = false;
let lastSensorPaint = 0;
let lastSensorLog = 0;
const sensorData = {
  heading: null, alpha: null, beta: null, gamma: null,
  compass: null, compassAccuracy: null, rotationRate: null, acceleration: null,
  orientationPermission: 'unknown', motionPermission: 'unknown',
};

const RESOLUTION_PRESETS = [
  { name: '4K', width: 3840, height: 2160 },
  { name: '1080p', width: 1920, height: 1080 },
  { name: '720p', width: 1280, height: 720 },
  { name: '默认', width: 640, height: 480 },
];

function fmtSensor(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function setSensorStatus(text, level = '') {
  el.sensorStatusBadge.textContent = text;
  el.sensorStatusBadge.className = 'badge' + (level ? ' ' + level : '');
}

function paintSensors() {
  const now = performance.now();
  if (now - lastSensorPaint < 100) return;
  lastSensorPaint = now;

  el.sHeading.textContent = fmtSensor(sensorData.heading, 1) + '°';
  el.sAlpha.textContent = `alpha ${fmtSensor(sensorData.alpha, 1)}°` +
    (Number.isFinite(sensorData.compass)
      ? ` / 罗盘 ${fmtSensor(sensorData.compass, 1)}°`
      : ' / 罗盘 不可用');
  el.sBeta.textContent = fmtSensor(sensorData.beta, 1) + '°';
  el.sGamma.textContent = fmtSensor(sensorData.gamma, 1) + '°';
  el.sRotationRate.textContent = sensorData.rotationRate
    ? sensorData.rotationRate.map((v) => fmtSensor(v, 1)).join(' / ') + ' °/s'
    : '—';
  el.sAcceleration.textContent = sensorData.acceleration
    ? sensorData.acceleration.map((v) => fmtSensor(v, 2)).join(' / ') + ' m/s²'
    : '—';

  if (now - lastSensorLog > 1000) {
    lastSensorLog = now;
    log(`朝向 ${fmtSensor(sensorData.heading, 1)}° · beta ${fmtSensor(sensorData.beta, 1)}° · gamma ${fmtSensor(sensorData.gamma, 1)}°`);
  }
}

function onOrientation(event) {
  sensorData.alpha = event.alpha;
  sensorData.beta = event.beta;
  sensorData.gamma = event.gamma;
  sensorData.compass = event.webkitCompassHeading;
  sensorData.compassAccuracy = event.webkitCompassAccuracy;
  sensorData.heading = Number.isFinite(event.webkitCompassHeading)
    ? event.webkitCompassHeading
    : Number.isFinite(event.alpha) ? (360 - event.alpha) % 360 : null;
  paintSensors();
}

function onMotion(event) {
  const rate = event.rotationRate;
  const acc = event.acceleration;
  sensorData.rotationRate = rate ? [rate.alpha, rate.beta, rate.gamma] : null;
  sensorData.acceleration = acc ? [acc.x, acc.y, acc.z] : null;
  paintSensors();
}

function updateSensorPermissionText() {
  el.sensorPermission.textContent =
    `方向：${sensorData.orientationPermission} / 运动：${sensorData.motionPermission}`;
}

// iOS requires each requestPermission() call to happen inside its own user
// gesture, so orientation and motion are deliberately separate buttons.
async function requestOrientationPermission() {
  log('正在请求方向传感器权限…');
  setSensorStatus('请求方向中…', 'warn');
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function') {
      const result = await DeviceOrientationEvent.requestPermission();
      sensorData.orientationPermission = result;
      log(`方向权限：${result}`, result === 'granted' ? 'ok' : 'error');
    } else {
      sensorData.orientationPermission = typeof DeviceOrientationEvent !== 'undefined' ? 'auto' : 'unsupported';
      log(`方向权限：${sensorData.orientationPermission}`, sensorData.orientationPermission === 'auto' ? 'ok' : 'error');
    }
  } catch (err) {
    sensorData.orientationPermission = 'error:' + err.name;
    log(`方向权限请求失败：${err.name} ${err.message || ''}`, 'error');
  }
  updateSensorPermissionText();
  setSensorStatus(
    sensorData.orientationPermission === 'granted' || sensorData.orientationPermission === 'auto'
      ? '方向已授权' : '方向未授权',
    sensorData.orientationPermission === 'granted' || sensorData.orientationPermission === 'auto' ? 'ok' : 'err'
  );
}

async function requestMotionPermission() {
  log('正在请求运动传感器权限…');
  setSensorStatus('请求运动中…', 'warn');
  try {
    if (typeof DeviceMotionEvent !== 'undefined' &&
        typeof DeviceMotionEvent.requestPermission === 'function') {
      const result = await DeviceMotionEvent.requestPermission();
      sensorData.motionPermission = result;
      log(`运动权限：${result}`, result === 'granted' ? 'ok' : 'error');
    } else {
      sensorData.motionPermission = typeof DeviceMotionEvent !== 'undefined' ? 'auto' : 'unsupported';
      log(`运动权限：${sensorData.motionPermission}`, sensorData.motionPermission === 'auto' ? 'ok' : 'error');
    }
  } catch (err) {
    sensorData.motionPermission = 'error:' + err.name;
    log(`运动权限请求失败：${err.name} ${err.message || ''}`, 'error');
  }
  updateSensorPermissionText();
  setSensorStatus(
    sensorData.motionPermission === 'granted' || sensorData.motionPermission === 'auto'
      ? '运动已授权' : '运动未授权',
    sensorData.motionPermission === 'granted' || sensorData.motionPermission === 'auto' ? 'ok' : 'err'
  );
}

function startSensors() {
  if (!sensorsListening) {
    window.addEventListener('deviceorientation', onOrientation, true);
    window.addEventListener('devicemotion', onMotion, true);
    sensorsListening = true;
    setSensorStatus('监听中', 'ok');
    log('方向与运动传感器监听已启动（若权限未授权则可能没有数据）', 'ok');
  } else {
    log('传感器已经在监听');
  }
  updateSensorPermissionText();
}

function stopSensors() {
  if (!sensorsListening) return;
  window.removeEventListener('deviceorientation', onOrientation, true);
  window.removeEventListener('devicemotion', onMotion, true);
  sensorsListening = false;
  ['heading', 'alpha', 'beta', 'gamma', 'compass', 'compassAccuracy',
    'rotationRate', 'acceleration'].forEach((key) => { sensorData[key] = null; });
  el.sHeading.textContent = '—';
  el.sAlpha.textContent = '—';
  el.sBeta.textContent = '—';
  el.sGamma.textContent = '—';
  el.sRotationRate.textContent = '—';
  el.sAcceleration.textContent = '—';
  setSensorStatus('已停止');
  log('传感器监听已停止');
}

el.btnOrientation.addEventListener('click', requestOrientationPermission);
el.btnMotion.addEventListener('click', requestMotionPermission);
el.btnSensors.addEventListener('click', startSensors);
el.btnSensorsStop.addEventListener('click', stopSensors);

async function probeResolution() {
  if (!currentStream) {
    const value = el.cameraSelect.value;
    if (!value) {
      log('请先枚举并选择一个摄像头', 'error');
      return;
    }
    await openCamera(value);
  }
  const track = currentStream && currentStream.getVideoTracks()[0];
  if (!track) {
    log('没有可用的视频轨道', 'error');
    return;
  }

  const supported = navigator.mediaDevices.getSupportedConstraints
    ? navigator.mediaDevices.getSupportedConstraints() : {};
  log(`支持的约束：${Object.keys(supported).join(', ')}`);

  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const maxW = caps.width && caps.width.max;
  const maxH = caps.height && caps.height.max;
  if (maxW && maxH) {
    log(`摄像头能力上限：${maxW}×${maxH}（${(maxW * maxH / 1e6).toFixed(1)} MP）`, 'ok');
  }

  // 关键：不要同时给 width/height 和 aspectRatio。iOS 会把 16:9 的 ideal
  // 宽高比套到竖屏传感器上，结果得到 2160×3840，反而低于 4032×3024。
  const presets = [];
  if (maxW && maxH) {
    presets.push({ name: '能力上限', width: maxW, height: maxH });
  }
  RESOLUTION_PRESETS.forEach((p) => presets.push(p));

  const results = [];
  for (const preset of presets) {
    const constraints = {};
    if (supported.width) constraints.width = { ideal: preset.width };
    if (supported.height) constraints.height = { ideal: preset.height };
    try {
      if (track.applyConstraints && Object.keys(constraints).length > 0) {
        await track.applyConstraints(constraints);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
      const settings = track.getSettings ? track.getSettings() : {};
      const width = el.preview.videoWidth || settings.width;
      const height = el.preview.videoHeight || settings.height;
      results.push({ name: preset.name, width, height, settings });
      log(`${preset.name} → ${width || '?'}×${height || '?'}`, 'ok');
    } catch (err) {
      log(`${preset.name} 失败：${err.name} ${err.message || ''}`, 'error');
    }
  }

  const best = results
    .filter((r) => r.width && r.height)
    .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
  if (best) {
    el.resolutionProbe.textContent = `${best.name}: ${best.width}×${best.height}`;
    log(`最高可用分辨率：${best.width}×${best.height}（${best.name}）`, 'ok');
    // 探测结束后把轨道留在最高档，后续抓帧直接用这个分辨率。
    try {
      await track.applyConstraints({ width: { ideal: best.width }, height: { ideal: best.height } });
    } catch (err) {
      log(`锁定最高分辨率失败：${err.name}`, 'error');
    }
  } else {
    el.resolutionProbe.textContent = '探测失败';
  }
}

function collectDebugInfo() {
  const track = currentStream && currentStream.getVideoTracks()[0];
  return [
    '=== PhotoSphere Capture 调试信息 ===',
    `time: ${new Date().toISOString()}`,
    `url: ${location.href}`,
    `userAgent: ${navigator.userAgent}`,
    `secureContext: ${window.isSecureContext}`,
    `standalone: ${navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches}`,
    `viewport: ${window.innerWidth}x${window.innerHeight}, dpr=${window.devicePixelRatio}`,
    `document scroll: ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`,
    `screen: ${screen.width}x${screen.height}`,
    `mediaDevices: ${mediaSupported()}`,
    `supportedConstraints: ${JSON.stringify(navigator.mediaDevices && navigator.mediaDevices.getSupportedConstraints ? navigator.mediaDevices.getSupportedConstraints() : {})}`,
    `devices: ${JSON.stringify(lastDevices, null, 2)}`,
    `track settings: ${track && track.getSettings ? JSON.stringify(track.getSettings()) : 'N/A'}`,
    `track capabilities: ${track && track.getCapabilities ? JSON.stringify(track.getCapabilities()) : 'N/A'}`,
    `preview: ${el.preview.videoWidth}x${el.preview.videoHeight}`,
    `resolution probe: ${el.resolutionProbe.textContent}`,
    `sensors: ${JSON.stringify(sensorData)}`,
    `logs:\n${el.log.innerText}`,
  ].join('\n');
}

async function copyDebugInfo() {
  const text = collectDebugInfo();
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    log('调试信息已复制到剪贴板', 'ok');
    el.btnCopyDebug.textContent = '已复制 ✓';
    setTimeout(() => { el.btnCopyDebug.textContent = '一键复制全部调试信息'; }, 2000);
  } catch (err) {
    log(`复制失败：${err.name} ${err.message || ''}`, 'error');
  }
}

async function selectUltraWide() {
  if (lastDevices.length === 0) await refreshDevices();
  const preferred = findPreferredDevice(lastDevices);
  if (!preferred) {
    log('没有找到后置超广角相机', 'error');
    return;
  }
  autoSelected = true;
  el.cameraSelect.value = `device:${preferred.deviceId}`;
  log(`切换到：${preferred.label}`, 'ok');
  await openCamera(el.cameraSelect.value);
}

el.btnUltraWide.addEventListener('click', selectUltraWide);
el.btnResolution.addEventListener('click', probeResolution);
el.btnCopyDebug.addEventListener('click', copyDebugInfo);

el.btnProbe.addEventListener('click', async () => {
  el.btnProbe.disabled = true;
  try {
    await refreshDevices({ requestPermission: true });
  } finally {
    el.btnProbe.disabled = false;
  }
});

el.btnRefresh.addEventListener('click', async () => {
  await refreshDevices();
});

el.btnStop.addEventListener('click', stopStream);

el.cameraSelect.addEventListener('change', () => {
  autoSelected = true;
  openCamera(el.cameraSelect.value);
});

if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    log('设备发生变化，重新枚举');
    refreshDevices();
  });
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js')
    .then(() => log('Service Worker 已注册', 'ok'))
    .catch((err) => log(`Service Worker 注册失败：${err.message}`, 'error'));
}

updateEnvironment();
log('PhotoSphere 摄像头探测页已就绪');
