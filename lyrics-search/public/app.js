const SOURCES = [
  { id: "all", label: "全部来源" },
  { id: "qq", label: "QQ音乐" },
  { id: "kugou", label: "酷狗音乐" },
  { id: "netease", label: "网易云音乐" },
  { id: "lrclib", label: "Lrclib" },
];

const FORMATS = [
  { id: "lrc-line", label: "逐行 LRC" },
  { id: "lrc-word", label: "逐字 LRC" },
  { id: "lrc-enhanced", label: "增强 LRC" },
  { id: "srt", label: "SRT 字幕" },
  { id: "ass", label: "ASS 卡拉OK" },
  { id: "txt", label: "纯文本 TXT" },
];

const state = {
  source: "all",
  page: 1,
  query: "",
  results: [],
  lyrics: null,
  format: "lrc-line",
  filename: "",
};

const $ = (id) => document.getElementById(id);
let searchToken = 0;
let exportToken = 0;
let toastTimer = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function formatDuration(ms) {
  if (!ms || ms <= 0) return "--:--";
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatTime(ms) {
  if (ms === null || ms === undefined) return "--:--.--";
  const centiseconds = Math.floor(ms / 10);
  const minutes = Math.floor(centiseconds / 6000);
  const seconds = Math.floor((centiseconds % 6000) / 100);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds % 100).padStart(2, "0")}`;
}

function lineText(line) {
  return (line.words || []).map((word) => word.text).join("");
}

function showToast(message) {
  const element = $("toast");
  element.textContent = message;
  element.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 2600);
}

async function request(path, options = {}) {
  const response = await fetch(path, options);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("服务器返回了无效响应");
  }
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function renderSourceTabs() {
  $("source-tabs").innerHTML = SOURCES.map(
    (source) =>
      `<button type="button" class="source-tab${source.id === state.source ? " active" : ""}" data-source="${source.id}">${escapeHtml(source.label)}</button>`,
  ).join("");
}

function renderFormats() {
  $("format-options").innerHTML = FORMATS.map(
    (format) =>
      `<button type="button" class="format-option${format.id === state.format ? " active" : ""}" data-format="${format.id}">${escapeHtml(format.label)}</button>`,
  ).join("");
}

function renderErrors(errors) {
  $("error-banners").innerHTML = (errors || [])
    .map((error) => {
      const label = SOURCES.find((source) => source.id === error.source)?.label ?? error.source;
      return `<div class="error-banner">${escapeHtml(label)} 搜索失败：${escapeHtml(error.message)}（其余来源的结果仍可查看）</div>`;
    })
    .join("");
}

function renderResults(results) {
  const container = $("results");
  $("result-count").textContent = results.length ? `${results.length} 首` : "";
  if (results.length === 0) {
    container.innerHTML = '<div class="empty">没有找到歌词结果，换个关键词试试。</div>';
    return;
  }
  container.innerHTML = results
    .map((track, index) => {
      const meta = [track.artist, track.album].filter(Boolean).join(" · ") || "未知歌手";
      return `<button type="button" class="result" data-index="${index}">
        <span class="source-badge badge-${escapeHtml(track.source)}">${escapeHtml(SOURCES.find((s) => s.id === track.source)?.label ?? track.source)}</span>
        <span class="result-main"><span class="result-title">${escapeHtml(track.title)}</span><span class="result-meta">${escapeHtml(meta)}</span></span>
        <span class="result-duration">${formatDuration(track.duration)}</span>
        <span class="result-arrow">›</span>
      </button>`;
    })
    .join("");
}

function renderPager(data) {
  const hasMore = data.results.length >= 20;
  $("pager").innerHTML = `
    <button type="button" data-page="prev" ${state.page <= 1 ? "disabled" : ""}>上一页</button>
    <span class="page-label">第 ${state.page} 页</span>
    <button type="button" data-page="next" ${hasMore ? "" : "disabled"}>下一页</button>`;
}

async function doSearch(page = 1) {
  const keyword = $("keyword").value.trim();
  if (!keyword) return;
  const token = ++searchToken;
  state.query = keyword;
  state.page = page;
  $("search-button").disabled = true;
  $("search-button").textContent = "搜索中…";
  $("error-banners").innerHTML = "";
  $("results-section").classList.remove("hidden");
  $("results").innerHTML = '<div class="skeleton">' + '<div class="skeleton-row"></div>'.repeat(4) + "</div>";
  $("result-count").textContent = "";
  $("pager").innerHTML = "";

  try {
    const query = new URLSearchParams({ q: keyword, source: state.source, page: String(page) });
    const data = await request(`/api/search?${query}`);
    if (token !== searchToken) return;
    state.results = data.results;
    renderErrors(data.errors);
    renderResults(data.results);
    renderPager(data);
  } catch (error) {
    if (token !== searchToken) return;
    $("results").innerHTML = `<div class="empty">搜索失败：${escapeHtml(error.message)}</div>`;
  } finally {
    if (token === searchToken) {
      $("search-button").disabled = false;
      $("search-button").textContent = "搜索歌词";
    }
  }
}

function renderPreview() {
  const lyrics = state.lyrics;
  if (!lyrics) return;
  const container = $("preview-lines");
  const rows = [];
  const withTrans = $("include-trans").checked;
  const withRoma = $("include-roma").checked;

  for (const line of lyrics.orig || []) {
    const text =
      lyrics.kinds?.orig === "word" && line.words.length > 1
        ? line.words.map((word) => `<span class="preview-word">${escapeHtml(word.text)}</span>`).join("")
        : escapeHtml(lineText(line));
    rows.push({ start: line.start ?? Number.MAX_SAFE_INTEGER, html: text, className: "" });
  }
  if (withTrans) {
    for (const line of lyrics.trans || []) {
      if (lineText(line)) rows.push({ start: line.start ?? Number.MAX_SAFE_INTEGER, html: escapeHtml(lineText(line)), className: "aux" });
    }
  }
  if (withRoma) {
    for (const line of lyrics.roma || []) {
      if (lineText(line)) rows.push({ start: line.start ?? Number.MAX_SAFE_INTEGER, html: escapeHtml(lineText(line)), className: "aux-roma" });
    }
  }
  rows.sort((a, b) => a.start - b.start);
  container.innerHTML =
    rows
      .map(
        (row) =>
          `<div class="preview-line ${row.className}"><span class="preview-time">${formatTime(row.start === Number.MAX_SAFE_INTEGER ? null : row.start)}</span><span class="preview-text">${row.html || "&nbsp;"}</span></div>`,
      )
      .join("") || '<div class="empty">这首歌没有可预览的歌词内容。</div>';
}

async function updateExport() {
  if (!state.lyrics) return;
  const token = ++exportToken;
  const options = { trans: $("include-trans").checked, roma: $("include-roma").checked };
  try {
    const data = await request("/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: state.lyrics, format: state.format, options }),
    });
    if (token !== exportToken) return;
    $("preview-text").value = data.text;
    state.filename = data.filename;
    $("export-filename").textContent = `文件名：${data.filename}`;
    $("download-button").disabled = false;
  } catch (error) {
    if (token !== exportToken) return;
    showToast(`生成文件内容失败：${error.message}`);
  }
}

async function loadLyric(track) {
  document.querySelectorAll(".result").forEach((element) => element.classList.remove("selected"));
  document.querySelector(`.result[data-index="${state.results.indexOf(track)}"]`)?.classList.add("selected");

  state.lyrics = null;
  state.filename = "";
  $("preview-text").value = "";
  $("export-filename").textContent = "";
  $("download-button").disabled = true;
  $("detail-section").classList.remove("hidden");
  $("detail-title").textContent = track.title;
  const label = SOURCES.find((source) => source.id === track.source)?.label ?? track.source;
  $("detail-meta").textContent = `${label} · ${track.artist || "未知歌手"}${track.album ? ` · ${track.album}` : ""} · ${formatDuration(track.duration)}`;
  $("kind-badge").textContent = "正在获取歌词…";
  $("lyric-note").textContent = "";
  $("preview-lines").innerHTML = '<div class="loading">正在获取歌词，请稍候…</div>';

  try {
    const lyrics = await request("/api/lyric", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ track }),
    });
    state.lyrics = lyrics;
    const kindLabel = { word: "逐字歌词", line: "逐行歌词", plain: "纯文本歌词" }[lyrics.kinds?.orig] || "歌词";
    $("kind-badge").textContent = kindLabel;
    $("lyric-note").textContent = lyrics.note || "";
    renderPreview();
    await updateExport();
    $("detail-section").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    $("kind-badge").textContent = "获取失败";
    $("preview-lines").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
    showToast(error.message);
  }
}

function download() {
  if (!state.filename || !$("preview-text").value) {
    showToast("请先选择歌曲并生成歌词内容");
    return;
  }
  const blob = new Blob([$("preview-text").value], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = state.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`已开始下载 ${state.filename}`);
}

async function copy() {
  const text = $("preview-text").value;
  if (!text) {
    showToast("没有可复制的歌词内容");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast("歌词已复制到剪贴板");
  } catch {
    const textarea = $("preview-text");
    textarea.select();
    document.execCommand("copy");
    showToast("歌词已复制到剪贴板");
  }
}

function bindEvents() {
  $("search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void doSearch(1);
  });

  $("keyword").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void doSearch(1);
    }
  });

  $("source-tabs").addEventListener("click", (event) => {
    const button = event.target.closest("[data-source]");
    if (!button) return;
    state.source = button.dataset.source;
    renderSourceTabs();
    if (state.query) void doSearch(1);
  });

  document.querySelectorAll("[data-example]").forEach((button) => {
    button.addEventListener("click", () => {
      $("keyword").value = button.dataset.example;
      void doSearch(1);
    });
  });

  $("results").addEventListener("click", (event) => {
    const button = event.target.closest("[data-index]");
    if (!button) return;
    const track = state.results[Number(button.dataset.index)];
    if (track) void loadLyric(track);
  });

  $("pager").addEventListener("click", (event) => {
    const button = event.target.closest("[data-page]");
    if (!button || button.disabled) return;
    void doSearch(button.dataset.page === "next" ? state.page + 1 : Math.max(1, state.page - 1));
  });

  $("format-options").addEventListener("click", (event) => {
    const button = event.target.closest("[data-format]");
    if (!button) return;
    state.format = button.dataset.format;
    renderFormats();
    void updateExport();
  });

  $("include-trans").addEventListener("change", () => {
    renderPreview();
    void updateExport();
  });
  $("include-roma").addEventListener("change", () => {
    renderPreview();
    void updateExport();
  });

  $("close-detail").addEventListener("click", () => {
    $("detail-section").classList.add("hidden");
    state.lyrics = null;
    document.querySelectorAll(".result").forEach((element) => element.classList.remove("selected"));
  });

  $("download-button").addEventListener("click", download);
  $("copy-button").addEventListener("click", () => void copy());
}

renderSourceTabs();
renderFormats();
bindEvents();
