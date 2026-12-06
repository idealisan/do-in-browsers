const ULTRA_WIDE = [/ultra\s*wide/i, /ultra-wide/i, /ultrawide/i, /超广角/i];
const BACK = [/back/i, /rear/i, /environment/i, /后置/i, /后摄/i];
/** Owns the camera stream, device list and still-photo capture. */
export class Camera {
    video;
    stream = null;
    devices = [];
    track = null;
    onLog = null;
    constructor(video) {
        this.video = video;
    }
    log(message) {
        if (this.onLog)
            this.onLog(message);
    }
    /** getUserMedia is what actually triggers iOS camera permission. */
    async requestPermission() {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' } },
            audio: false,
        });
        this.stop();
        this.stream = stream;
        this.track = stream.getVideoTracks()[0] ?? null;
        this.video.srcObject = stream;
        await this.video.play();
        return stream;
    }
    async enumerate() {
        if (!navigator.mediaDevices?.enumerateDevices)
            return this.devices;
        const all = await navigator.mediaDevices.enumerateDevices();
        this.devices = all
            .filter((device) => device.kind === 'videoinput')
            .map((device) => ({
            deviceId: device.deviceId,
            label: device.label || '未命名摄像头',
            groupId: device.groupId,
        }));
        return this.devices;
    }
    findUltraWide() {
        return this.devices.find((device) => ULTRA_WIDE.some((p) => p.test(device.label)) &&
            BACK.some((p) => p.test(device.label))) ||
            this.devices.find((device) => ULTRA_WIDE.some((p) => p.test(device.label))) ||
            null;
    }
    stop() {
        if (!this.stream)
            return;
        this.stream.getTracks().forEach((track) => track.stop());
        this.stream = null;
        this.track = null;
        this.video.srcObject = null;
    }
    async open(deviceId) {
        this.stop();
        // Ask for a portrait frame when the page is portrait. A hard-coded 4:3
        // landscape frame gets cropped by the tall preview box and the visible
        // field shrinks to roughly 50° across, which makes aiming at the next
        // node nearly impossible. iOS honours the aspect it supports best.
        const portrait = typeof innerWidth === 'number' && typeof innerHeight === 'number'
            ? innerHeight >= innerWidth
            : true;
        const width = portrait ? 3024 : 4032;
        const height = portrait ? 4032 : 3024;
        const attempts = [
            {
                deviceId: { exact: deviceId },
                width: { ideal: width },
                height: { ideal: height },
                aspectRatio: { ideal: width / height },
            },
            { deviceId: { exact: deviceId } },
        ];
        let stream = null;
        let failure = null;
        for (const video of attempts) {
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
                break;
            }
            catch (error) {
                // Log once: the second attempt repeats the same failure, and two
                // identical lines read like a retry that succeeded.
                failure ??= error.name || 'Error';
            }
        }
        if (failure)
            this.log(`打开失败：${failure}`);
        if (!stream)
            throw new Error('无法打开摄像头');
        this.stream = stream;
        this.track = stream.getVideoTracks()[0] ?? null;
        this.video.srcObject = stream;
        await this.video.play();
        await this.applyMaxResolution();
    }
    /** Ask for the real hardware limit reported by capabilities. */
    async applyMaxResolution() {
        if (!this.track || typeof this.track.getCapabilities !== 'function')
            return;
        const caps = this.track.getCapabilities();
        let width = caps.width?.max;
        let height = caps.height?.max;
        if (!width || !height)
            return;
        // Capabilities report the sensor's native (usually landscape) maximum.
        // Applying it as-is forces a landscape frame even in portrait, so swap
        // the pair to keep the screen's aspect.
        if (typeof innerWidth === 'number' && innerHeight > innerWidth && width > height) {
            [width, height] = [height, width];
        }
        try {
            await this.track.applyConstraints({
                width: { ideal: width },
                height: { ideal: height },
            });
            this.log(`分辨率上限：${width}×${height}`);
        }
        catch (error) {
            this.log(`应用最高分辨率失败：${error.name}`);
        }
    }
    capabilities() {
        if (!this.track || typeof this.track.getCapabilities !== 'function')
            return {};
        return this.track.getCapabilities();
    }
    settings() {
        if (!this.track || typeof this.track.getSettings !== 'function')
            return {};
        return this.track.getSettings();
    }
    /** Prefer ImageCapture for full-resolution stills; canvas is a fallback. */
    async takePhoto() {
        if (this.video.videoWidth === 0 || this.video.videoHeight === 0) {
            throw new Error('预览尚未就绪');
        }
        const width = this.video.videoWidth;
        const height = this.video.videoHeight;
        const ImageCtor = window.ImageCapture;
        if (ImageCtor && this.track) {
            try {
                const capture = new ImageCtor(this.track);
                const blob = await capture.takePhoto();
                return { blob, width, height };
            }
            catch (error) {
                this.log(`ImageCapture 失败，回退 canvas：${error.name || error}`);
            }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context)
            throw new Error('无法创建 canvas');
        context.drawImage(this.video, 0, 0, width, height);
        const blob = await new Promise((resolve, reject) => {
            canvas.toBlob((result) => result ? resolve(result) : reject(new Error('编码失败')), 'image/jpeg', 0.95);
        });
        return { blob, width, height };
    }
}
