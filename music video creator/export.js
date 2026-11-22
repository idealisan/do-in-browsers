'use strict';

/* =========================================================
   Direct MP4 export (press A)
   Renders the stage into a canvas frame by frame, encodes with
   WebCodecs via Mediabunny, then downloads the finished file.
   ========================================================= */

const EXPORT_FPS = 30;
const EXPORT_SIZE = { landscape: [1280, 720], portrait: [720, 1280] };

let exporting = false;
let exportCanceled = false;
let exportOutput = null;

const exportEls = {
  overlay: $('#renderOverlay'),
  stageText: $('#renderStage'),
  fill: $('#renderFill'),
  pct: $('#renderPct'),
  cancel: $('#renderCancel'),
};

/* ---------- small drawing helpers ---------- */

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

const FONT_STACK = 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

/* Greedy wrap: break on spaces for latin text, on characters for CJK. */
function wrapText(ctx, text, maxWidth) {
  const result = [];
  let line = '';
  const flush = () => { if (line) { result.push(line); line = ''; } };
  for (const ch of text) {
    const trial = line + ch;
    if (ctx.measureText(trial).width <= maxWidth || !line) {
      line = trial;
    } else if (ch === ' ') {
      line = trial;
    } else {
      const space = line.lastIndexOf(' ');
      if (space > 0 && ctx.measureText(line.slice(0, space)).width > maxWidth * .35) {
        result.push(line.slice(0, space));
        line = line.slice(space + 1) + ch;
      } else {
        flush();
        line = ch;
      }
    }
  }
  flush();
  return result.length ? result : [''];
}

/* ---------- layout (mirrors style.css, in pixels) ---------- */
/* CSS percentage padding is relative to the *width* of the stage. */

function makeLayout(w, h) {
  const portrait = state.orientation === 'portrait';
  const padX = w * .10;
  const lineH = portrait ? w * .081 + h * .0338 : w * .045 + h * .00605;
  const linePad = portrait ? h * .013 : h * .0055;
  const lyricFont = portrait ? w * .054 : w * .03;

  if (portrait) {
    const padTop = h * .15, padBottom = w * .11;
    const contentW = w - 2 * padX;
    const gap = h * .03;
    const coverSize = contentW * .62;
    const titleSize = w * .064, artistSize = w * .04, albumSize = w * .032;
    const metaH = titleSize * 1.2 + h * .01 + artistSize * 1.2 + h * .006 + albumSize * 1.2;
    const metaY = padTop + coverSize + gap;
    const lyricY = metaY + metaH + gap;
    return {
      portrait: true, lyricFont, lineH, linePad,
      centered: true,
      cover: { x: (w - coverSize) / 2, y: padTop, size: coverSize, radius: w * .014, plus: w * .10, small: w * .032 },
      meta: { x: padX, y: metaY, w: contentW, title: titleSize, artist: artistSize, album: albumSize,
              artistGap: h * .01, albumGap: h * .006 },
      lyrics: { x: padX, y: lyricY, w: contentW, h: Math.max(1, h - padBottom - lyricY), ph: w * .034 },
    };
  }

  const padY = w * .09;
  const contentH = h - 2 * padY;
  const gapX = w * .04, gapY = h * .02;
  const lyricCq = parseFloat(els.stage.style.getPropertyValue('--lyric-col')) || 46;
  const coverCq = parseFloat(els.stage.style.getPropertyValue('--cover-col')) || 30;
  const lyricW = w * lyricCq / 100;
  const coverColW = w * coverCq / 100;
  const titleSize = w * .034, artistSize = w * .021, albumSize = w * .017;
  const metaH = titleSize * 1.2 + h * .007 + artistSize * 1.2 + h * .005 + albumSize * 1.2;
  const coverRowH = contentH - gapY - metaH;
  const coverSize = Math.min(coverColW, coverRowH);
  return {
    portrait: false, lyricFont, lineH, linePad,
    centered: els.lyricsBox.classList.contains('is-compact'),
    cover: { x: padX + (coverColW - coverSize) / 2, y: padY + Math.max(0, (coverRowH - coverSize) / 2),
             size: coverSize, radius: w * .014, plus: w * .05, small: w * .017 },
    meta: { x: padX, y: padY + coverRowH + gapY, w: coverColW, title: titleSize, artist: artistSize,
            album: albumSize, artistGap: h * .007, albumGap: h * .005 },
    lyrics: { x: padX + coverColW + gapX, y: padY, w: lyricW, h: contentH, ph: w * .02 },
  };
}

function makeLyricLayout(ctx, layout) {
  if (!state.lrc.length) return { items: [], padBlock: 0, contentH: 0 };
  ctx.font = `400 ${layout.lyricFont}px ${FONT_STACK}`;
  const items = state.lrc.map((item) => {
    const textLines = wrapText(ctx, item.text, layout.lyrics.w);
    return { item, textLines, height: textLines.length * layout.lineH + 2 * layout.linePad, offset: 0 };
  });
  let total = 0;
  for (const it of items) { it.offset = total; total += it.height; }
  const padBlock = layout.lyrics.w * .4; // .lyrics__track { padding-block: 40% }
  return { items, padBlock, contentH: padBlock * 2 + total };
}

/* ---------- visual layers ---------- */

function drawGlow(ctx, w, h, t) {
  const root = document.documentElement;
  const glow = parseFloat(getComputedStyle(root).getPropertyValue('--glow')) || 0;
  if (glow <= 0) return;
  const hueA = pulse.hueA, hueB = pulse.hueB;
  const sat = parseFloat(root.style.getPropertyValue('--c-sat')) || 72;

  const blobs = [
    { hue: hueA, size: w * .78, cx: -w * .12 + w * .39, cy: h * .02 + w * .39,
      period: 26, dx: w * .04, dy: h * .03, scale: .09, a1: .30, a2: .10,
      stops: [0, .42, .70], light1: 55, light2: 45 },
    { hue: hueB, size: w * .82, cx: w * 1.20 - w * .41, cy: h * 1.08 - w * .41,
      period: 32, dx: -w * .04, dy: -h * .025, scale: .07, a1: .26, a2: .09,
      stops: [0, .44, .72], light1: 52, light2: 42 },
  ];

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  for (const b of blobs) {
    const phase = (1 - Math.cos(2 * Math.PI * t / b.period)) / 2;
    const cx = b.cx + b.dx * phase, cy = b.cy + b.dy * phase;
    const r = b.size * .5 * (1 + b.scale * phase);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, `hsla(${b.hue}, ${sat}%, ${b.light1}%, ${b.a1 * glow})`);
    g.addColorStop(b.stops[1], `hsla(${b.hue}, ${sat}%, ${b.light2}%, ${b.a2 * glow})`);
    g.addColorStop(b.stops[2], 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
  }
  ctx.restore();
}

function drawVignette(ctx, w, h) {
  ctx.save();
  ctx.translate(w * .5, h * .45);
  ctx.scale(w * 1.2, h * 1.2);
  const g = ctx.createRadialGradient(0, 0, .4, 0, 0, 1);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,.75)');
  ctx.fillStyle = g;
  ctx.fillRect(-1.2, -1.2, 2.4, 2.4);
  ctx.restore();
}

function drawCover(ctx, l, coverImg) {
  const c = l.cover;
  ctx.save();
  roundRectPath(ctx, c.x, c.y, c.size, c.size, c.radius);
  ctx.clip();
  if (coverImg) {
    const iw = coverImg.naturalWidth, ih = coverImg.naturalHeight;
    const scale = Math.max(c.size / iw, c.size / ih);
    const sw = c.size / scale, sh = c.size / scale;
    ctx.drawImage(coverImg, (iw - sw) / 2, (ih - sh) / 2, sw, sh, c.x, c.y, c.size, c.size);
  } else {
    ctx.fillStyle = 'rgba(255,255,255,.03)';
    ctx.fillRect(c.x, c.y, c.size, c.size);
    ctx.strokeStyle = 'rgba(255,255,255,.2)';
    ctx.lineWidth = Math.max(1, c.size * .004);
    ctx.setLineDash([c.size * .012, c.size * .009]);
    roundRectPath(ctx, c.x + 1, c.y + 1, c.size - 2, c.size - 2, c.radius);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#6c707d';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `200 ${c.plus}px ${FONT_STACK}`;
    ctx.fillText('＋', c.x + c.size / 2, c.y + c.size / 2 - c.small);
    ctx.font = `400 ${c.small}px ${FONT_STACK}`;
    ctx.fillText('点击上传封面', c.x + c.size / 2, c.y + c.size / 2 + c.plus * .7);
  }
  ctx.restore();
  if (coverImg) {
    ctx.strokeStyle = 'rgba(255,255,255,.08)';
    ctx.lineWidth = Math.max(1, c.size * .003);
    roundRectPath(ctx, c.x + .5, c.y + .5, c.size - 1, c.size - 1, c.radius);
    ctx.stroke();
  }
}

function drawMeta(ctx, l) {
  const m = l.meta;
  const rows = [
    { text: state.title || PLACEHOLDER.title, size: m.title, color: '#fff', weight: 650, gapAfter: m.artistGap },
    { text: state.artist || PLACEHOLDER.artist, size: m.artist, color: 'rgba(255,255,255,.72)', weight: 400, gapAfter: m.albumGap },
    { text: state.album || PLACEHOLDER.album, size: m.album, color: 'rgba(255,255,255,.72)', weight: 400, gapAfter: 0 },
  ];
  ctx.textBaseline = 'top';
  ctx.textAlign = l.portrait ? 'center' : 'left';
  const x = l.portrait ? m.x + m.w / 2 : m.x;
  let y = m.y;
  for (const row of rows) {
    ctx.font = `${row.weight} ${row.size}px ${FONT_STACK}`;
    ctx.fillStyle = row.color;
    ctx.fillText(row.text, x, y, m.w);
    y += row.size * 1.2 + row.gapAfter;
  }
}

function drawLyrics(ctx, l, lyric, t, w) {
  const area = l.lyrics;
  if (!lyric.items.length) {
    ctx.save();
    ctx.font = `400 ${area.ph}px ${FONT_STACK}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText('点击上传 LRC 歌词').width;
    const bx = area.x + area.w / 2 - tw / 2 - area.ph;
    const by = area.y + area.h / 2 - area.ph * 1.2;
    ctx.strokeStyle = 'rgba(255,255,255,.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 5]);
    roundRectPath(ctx, bx, by, tw + area.ph * 2, area.ph * 2.4, area.ph * .6);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#9b9fae';
    ctx.fillText('点击上传 LRC 歌词', area.x + area.w / 2, area.y + area.h / 2);
    ctx.restore();
    return;
  }

  // active line index
  let idx = -1;
  for (let i = state.lrc.length - 1; i >= 0; i--) {
    if (t >= state.lrc[i].time) { idx = i; break; }
  }
  const view = area.h;
  const targetFor = (i) => {
    if (i < 0) return 0;
    const it = lyric.items[i];
    const lineCenter = lyric.padBlock + it.offset + it.height / 2;
    const desired = view / 2 - lineCenter;
    return Math.max(-(lyric.contentH - view), Math.min(desired, view * .16));
  };
  const targetTy = targetFor(idx);
  const nowIdx = idx < 0 ? 0 : idx;
  if (lyric.anim.idx !== nowIdx) {
    lyric.anim.from = lyric.anim.current;
    lyric.anim.to = targetTy;
    lyric.anim.at = t;
    lyric.anim.idx = nowIdx;
  }
  const p = Math.max(0, Math.min(1, (t - lyric.anim.at) / .65));
  const eased = 1 - Math.pow(1 - p, 3);
  const ty = lyric.anim.from + (lyric.anim.to - lyric.anim.from) * eased;
  lyric.anim.current = ty;

  ctx.save();
  ctx.beginPath();
  ctx.rect(area.x, area.y, area.w, area.h);
  ctx.clip();
  ctx.textBaseline = 'middle';
  ctx.textAlign = l.centered ? 'center' : 'left';
  const textX = l.centered ? area.x + area.w / 2 : area.x;

  lyric.items.forEach((it, i) => {
    const isActive = i === idx;
    const isPass = i < idx;
    const scale = isActive ? (l.portrait ? 1.03 : 1.04) : 1;
    ctx.font = `400 ${l.lyricFont}px ${FONT_STACK}`;
    if (isActive) {
      ctx.shadowColor = `hsla(${pulse.hueA}, 90%, 70%, .45)`;
      ctx.shadowBlur = w * .03;
    } else {
      ctx.shadowBlur = 0;
    }
    it.textLines.forEach((line, li) => {
      const centerY = area.y + lyric.padBlock + it.offset + it.height / 2 +
        (li - (it.textLines.length - 1) / 2) * l.lineH + ty;
      const rel = (centerY - area.y) / view;
      let alpha = 1;
      if (rel < .22) alpha = Math.max(0, rel / .22);
      else if (rel > .78) alpha = Math.max(0, (1 - rel) / .22);
      const base = isActive ? 1 : (isPass ? .16 : .26);
      ctx.fillStyle = `rgba(255,255,255,${(base * alpha).toFixed(3)})`;
      ctx.save();
      ctx.translate(textX, centerY);
      ctx.scale(scale, scale);
      ctx.fillText(line, 0, 0);
      ctx.restore();
    });
  });
  ctx.restore();
}

function drawFrame(ctx, w, h, t, layout, lyric, coverImg, audioBuffer) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);

  drawGlow(ctx, w, h, t);
  drawVignette(ctx, w, h);

  // gentle audio-reactive breathing, sampled from the decoded PCM
  let level = 0;
  if (audioBuffer) {
    const data = audioBuffer.getChannelData(0);
    const sr = audioBuffer.sampleRate;
    const a = Math.max(0, Math.floor((t - .05) * sr));
    const b = Math.min(data.length, Math.floor((t + .05) * sr));
    let sum = 0, n = 0;
    for (let i = a; i < b; i += 8) { sum += data[i] * data[i]; n++; }
    if (n) level = Math.min(1, Math.sqrt(sum / n) * 2.5);
  }
  document.documentElement.style.setProperty('--pulse', (1 + level * .06).toFixed(3));

  drawCover(ctx, layout, coverImg);
  drawMeta(ctx, layout);
  drawLyrics(ctx, layout, lyric, t, w);
  document.documentElement.style.setProperty('--pulse', '1');
}

/* ---------- export flow ---------- */

function setProgress(pct, text) {
  exportEls.fill.style.width = `${(pct * 100).toFixed(1)}%`;
  exportEls.pct.textContent = `${Math.round(pct * 100)}%`;
  if (text) exportEls.stageText.textContent = text;
}

function loadCover() {
  if (!state.coverUrl) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = state.coverUrl;
  });
}

function decodeAudio(arrayBuffer) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  return ctx.decodeAudioData(arrayBuffer)
    .then((buf) => { ctx.close(); return buf; })
    .catch((err) => { ctx.close(); throw err; });
}

async function exportMp4() {
  if (exporting) return;
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined' ||
      typeof VideoFrame === 'undefined' || typeof AudioData === 'undefined') {
    toast('当前浏览器不支持视频合成，请用最新版 Chrome / Edge / Safari 打开');
    return;
  }
  if (!state.audioFile) {
    toast('还没有音乐，先回到编辑页上传一个音频文件吧');
    return;
  }

  exporting = true;
  exportCanceled = false;
  exportOutput = null;
  exportEls.overlay.hidden = false;
  exportEls.cancel.disabled = false;
  exportEls.cancel.textContent = '取消 (Esc)';
  setProgress(0, '正在解码音频…');

  let url = null;
  try {
    const mod = await import('./vendor/mediabunny.min.mjs');
    const {
      Output, Mp4OutputFormat, BufferTarget, CanvasSource, AudioBufferSource,
      Quality, getEncodableVideoCodecs, getEncodableAudioCodecs,
    } = mod;

    const [W, H] = EXPORT_SIZE[state.orientation] || EXPORT_SIZE.landscape;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { alpha: false });

    const audioBuffer = await decodeAudio(await state.audioFile.arrayBuffer());
    if (exportCanceled) throw new Error('canceled');
    const coverImg = await loadCover();
    if (exportCanceled) throw new Error('canceled');

    setProgress(0, '正在准备编码器…');
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    exportOutput = output;

    const vCodecs = await getEncodableVideoCodecs(undefined, { width: W, height: H });
    const vSupported = new Set(output.format.getSupportedVideoCodecs());
    const videoCodec = vCodecs.find((c) => c === 'avc' && vSupported.has(c)) ||
                       vCodecs.find((c) => vSupported.has(c));
    const aCodecs = await getEncodableAudioCodecs(undefined, {
      numberOfChannels: Math.min(2, audioBuffer.numberOfChannels),
      sampleRate: audioBuffer.sampleRate,
    });
    const aSupported = new Set(output.format.getSupportedAudioCodecs());
    const audioCodec = aCodecs.find((c) => c === 'aac' && aSupported.has(c)) ||
                       aCodecs.find((c) => aSupported.has(c));
    if (!videoCodec || !audioCodec) throw new Error('没有可用的视频/音频编码器');

    const videoSource = new CanvasSource(canvas, {
      codec: videoCodec,
      quality: new Quality({ bitrate: 4_000_000 }),
      keyFrameInterval: 2,
    });
    const audioSource = new AudioBufferSource({
      codec: audioCodec,
      quality: new Quality({ bitrate: 192_000 }),
    });
    output.addVideoTrack(videoSource, { frameRate: EXPORT_FPS });
    output.addAudioTrack(audioSource);

    if (state.title || state.artist) {
      output.setMetadataTags({ title: state.title || '', artist: state.artist || '' });
    }
    await output.start();

    // audio first (smaller footprint), then interleave-free video frames
    await audioSource.add(audioBuffer);
    audioSource.close();

    const layout = makeLayout(W, H);
    const lyric = makeLyricLayout(ctx, layout);
    lyric.anim = { idx: -1, from: 0, to: 0, at: 0, current: 0 };

    const totalFrames = Math.max(1, Math.ceil(audioBuffer.duration * EXPORT_FPS));
    for (let f = 0; f < totalFrames; f++) {
      if (exportCanceled) throw new Error('canceled');
      const t = f / EXPORT_FPS;
      drawFrame(ctx, W, H, t, layout, lyric, coverImg, audioBuffer);
      await videoSource.add(t, 1 / EXPORT_FPS);
      if ((f & 7) === 0 || f === totalFrames - 1) {
        setProgress((f + 1) / totalFrames * .95,
          `正在渲染画面 ${t.toFixed(1)}s / ${audioBuffer.duration.toFixed(1)}s`);
        await new Promise((r) => setTimeout(r, 0)); // keep UI responsive
      }
    }
    videoSource.close();

    setProgress(.97, '正在封装 MP4…');
    await output.finalize();
    if (exportCanceled) throw new Error('canceled');
    setProgress(1, '合成完成，正在下载…');

    const blob = new Blob([output.target.buffer], { type: 'video/mp4' });
    url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(state.title || 'Music')} - ${(state.artist || 'Unknown')}`
      .replace(/[\\/:*?"<>|]/g, '_') + '.mp4';
    document.body.appendChild(a);
    a.click();
    a.remove();

    exportEls.overlay.hidden = true;
    toast('MP4 已合成并开始下载');
  } catch (err) {
    if (exportOutput && exportOutput.state === 'started') {
      try { await exportOutput.cancel(); } catch { /* ignore */ }
    }
    exportEls.overlay.hidden = true;
    if (exportCanceled) toast('已取消合成');
    else {
      console.error('MP4 export failed', err);
      toast('合成失败：' + (err && err.message ? err.message : '未知错误'));
    }
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url), 60_000);
    exportOutput = null;
    exporting = false;
    exportCanceled = false;
  }
}

function cancelExport() {
  if (!exporting) return;
  exportCanceled = true;
  exportEls.stageText.textContent = '正在取消…';
  exportEls.cancel.disabled = true;
  exportEls.cancel.textContent = '取消中…';
}

exportEls.cancel.addEventListener('click', (e) => {
  e.stopPropagation();
  cancelExport();
});
