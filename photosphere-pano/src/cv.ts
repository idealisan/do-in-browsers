/**
 * 按需加载 vendor/opencv.js（官方 OpenCV WASM 构建，约 10 MB）。
 *
 * 只在点击"生成 360° 全景"时加载一次，不进首屏；加载失败返回 null，
 * 调用方回退到纯 JS 的姿态投影拼接。官方构建没有 TS 类型声明，这里用 any。
 * 不注册 Service Worker，因此这个文件每次冷启动都会重新下载；
 * 只面向 iPhone Pro，可接受。
 */
export type Cv = any;

let cvPromise: Promise<Cv | null> | null = null;

export function loadCv(): Promise<Cv | null> {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve) => {
    const w = window as unknown as {
      cv?: Cv;
      Module?: Record<string, unknown> & { Mat?: unknown };
    };
    if (w.cv && w.cv.Mat) { resolve(w.cv); return; }
    let settled = false;
    const finish = (value: Cv | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    w.Module = {
      onRuntimeInitialized: () => finish((w.Module ?? w.cv) as Cv),
      onAbort: () => finish(null),
    };
    const script = document.createElement('script');
    script.src = './vendor/opencv.js';
    script.async = true;
    script.onerror = () => finish(null);
    // 兜底：30 秒内运行时没初始化成功就放弃（回退纯 JS）
    setTimeout(() => finish(null), 30000);
    document.head.appendChild(script);
  });
  return cvPromise;
}
