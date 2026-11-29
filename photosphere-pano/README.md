# PhotoSphere Pano

iPhone Safari / PWA 球形全景摄影应用。正式产品目录，从 `photosphere-capture` Demo 迁移而来。

**地址**：https://idealisan.github.io/do-in-browsers/photosphere-pano/

## 当前阶段（第一优先级）

- 全屏摄像头预览（优先 0.5× 超广角）。
- 球面拍摄点规划：基于视场角与重叠率生成 360°×180° 球形网格，包含天顶与地面。
- 中央圆形瞄准区 + 球面节点投影：已完成绿色、待拍灰色、当前目标蓝色高亮。
- 方向引导：根据罗盘朝向与俯仰提示"向左/向右/向上/向下"，并显示是否稳定。
- 自动拍照：进入目标角度并保持稳定约 0.8 秒后自动触发，无需按快门。
- 支持暂停 / 继续 / 结束；照片与姿态元数据写入 IndexedDB。
- 一键复制调试信息。

拼接与 360° 预览属于后续阶段，当前完成页可导出原始照片元数据。

## 技术

- TypeScript（编译产物提交在 `js/`），HTML/CSS，无运行时依赖。
- MediaDevices API + DeviceOrientation / DeviceMotion API。
- `ImageCapture.takePhoto()` 优先，失败回退 canvas。
- IndexedDB 保存照片 Blob 与拍摄姿态。
- 刻意不注册 Service Worker：开发阶段避免 iOS Safari 复旧缓存；PWA 可安装性由 manifest + iOS meta 提供。

## 构建

```bash
cd photosphere-pano
npm install
npm run build
```

修改 `src/*.ts` 后必须重新构建并提交 `js/`。

## 使用

1. 打开页面，先点「启用摄像头权限」（`enumerateDevices()` 本身不会申请权限，必须先 `getUserMedia`）；然后「枚举摄像头」→「选超广角」→「连接摄像头」。
2. 分别点「方向权限」「运动权限」，再点「启动传感器」。
3. 点「进入拍摄」，按屏幕提示缓慢旋转手机；对准目标并保持稳定即自动拍摄。
4. 顶部显示整体进度，底部可暂停 / 继续 / 结束。
