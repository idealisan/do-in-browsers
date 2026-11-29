# PhotoSphere Capture

一个 PWA 原型，目标是在 iPhone 的 Safari 里拍球形全景：通过不断旋转手机、连续拍多张照片再拼接。

**当前是第一版（设备探测）**：不做拍摄与拼接，只做一件事——搞清楚 iPhone Safari 到底暴露了哪些摄像头，并把它们列在下拉框里、能选一个做实时预览。

## GitHub Pages 部署

在仓库 `idealisan/do-in-browsers` 的 **Settings → Pages** 中：

- Source: **Deploy from a branch**
- Branch: **main**
- Folder: **`/photosphere-capture`**

保存后访问：`https://idealisan.github.io/do-in-browsers/`（HTTPS，可直接给 iPhone 用）。
目录里的 `.nojekyll` 用于关闭 Jekyll 处理，`manifest.webmanifest` / `sw.js` 会被原样发布。

## 运行

摄像头 API 需要安全上下文：

- 在本机打开：在项目目录执行 `python3 -m http.server 8080`，然后访问 `http://localhost:8080`。
- 在 iPhone 上打开：必须通过 **HTTPS**（localhost 只对设备自身有效）。可以部署到任意静态站点，或用内网 HTTPS 代理 / 隧道。

iPhone Safari 添加到主屏幕后，会以 PWA 独立模式运行（`apple-mobile-web-app-capable` + manifest）。

## 第一版功能

- 显示运行环境：是否安全上下文、媒体 API 是否可用、是否 iOS、是否 PWA 独立模式。
- `请求权限并枚举`：先向摄像头申请权限，再 `enumerateDevices()`，列出所有 `videoinput`。
- 下拉框包含：
  - 默认约束：`facingMode: environment`（后置）/ `user`（前置）
  - 每个枚举到的摄像头（带 deviceId）
- 授权后按关键词 `超广角 / Ultra Wide / ultrawide` 优先匹配**后置超广角相机**（同时要求 back / rear / 后置 关键词），自动选中并打开预览；枚举结果里该设备会显示 ★ 和绿色边框。
- 选中后立即预览：`<video autoplay playsinline muted>`，并显示轨道的 `getSettings()` / `getCapabilities()` / 实际分辨率。
- 原始 `enumerateDevices()` JSON 和带时间戳的日志。
- 传感器面板：iOS 上分别用两个按钮申请 `DeviceOrientationEvent` / `DeviceMotionEvent` 权限（iOS 要求每次 `requestPermission()` 都在独立的用户手势里），再点"开始监听"，实时显示朝向角（`webkitCompassHeading` 优先，否则由 `alpha` 推算）、`alpha/beta/gamma`、旋转速率与加速度。
- "探测最高分辨率"：先读 `getCapabilities()` 的真实上限（例如 4032×3024），再逐级申请并记录实际 `videoWidth × videoHeight`。注意不要同时给 `width/height` 和 `aspectRatio`，否则 iOS 会把 16:9 套到竖屏传感器上得到 2160×3840，反而低于能力上限。探测结束会把轨道留在最高档。
- "一键复制全部调试信息"：把环境、设备列表、轨道能力、传感器状态与日志打包到剪贴板，方便直接在真机上反馈问题。

## 移动端 / PWA 注意点

- `meta viewport` 使用 `width=device-width, initial-scale=1, viewport-fit=cover`，并配合 `env(safe-area-inset-*)`。
- 所有表单控件字号至少 16px，避免 iOS Safari 聚焦输入时自动放大页面。
- `html, body` 设 `overflow-x: hidden`、`width/max-width: 100%`，所有长文本用 `overflow-wrap: anywhere`，防止横向溢出。
- 预览优先排在页面最前；按钮触控区域不小于 44px。
- Service Worker 对导航采用 network-first，开发阶段不会被旧缓存挡住新版本（`CACHE` 版本号已递增到 v3）。

## iOS Safari 的已知情况（这一版特意做了处理）

1. **授权前标签是遮蔽的**：会看到 `Camera 1`、`Camera 2` 或空 label。必须先 `getUserMedia` 拿到权限，再重新 `enumerateDevices()`，才会出现 `Front Camera` / `Back Camera` 等真实名称。
2. **`deviceId: {exact}` 不一定可靠**：代码里先试 exact deviceId，失败后回落到 `facingMode: {ideal}`，最后回落到 `video: true`。
3. **`playsinline` 是必须的**：否则 iPhone 会全屏播放视频。
4. **多摄像头**：Pro 系列可能暴露后置超广角 / 长焦等多个 `videoinput`；这一版会把它们全部列出来，方便观察 Safari 到底给了几个、label 怎么写。
5. **权限撤销 / 系统回收**：轨道 `ended` 时会记日志并停止预览。

## 后续

- 按固定角度间隔连续抓帧（用 `<canvas>` 或 `ImageCapture`）
- 记录每张照片对应的设备方向（DeviceOrientation）
- 球面拼接（等距柱状投影）
- 导出 equirectangular 图片
