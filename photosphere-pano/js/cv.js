let cvPromise = null;
export function loadCv() {
    if (cvPromise)
        return cvPromise;
    cvPromise = new Promise((resolve) => {
        const w = window;
        if (w.cv && w.cv.Mat) {
            resolve(w.cv);
            return;
        }
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            resolve(value);
        };
        w.Module = {
            onRuntimeInitialized: () => finish((w.Module ?? w.cv)),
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
