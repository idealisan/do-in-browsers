# PhotoSphere Pano

iPhone Safari / PWA 球形全景摄影应用。正式产品目录，从 `photosphere-capture` Demo 迁移而来。

**地址**：https://idealisan.github.io/do-in-browsers/photosphere-pano/

## 当前阶段（第一优先级）

- 全屏摄像头预览（优先 0.5× 超广角）。
- 球面拍摄点规划：基于视场角与重叠率生成 360°×180° 球形网格，包含天顶与地面。
- 拍摄时投影所有未拍节点为黄色圆点；用户可从任意点开始，也可跳到不相邻的点。
- 等有效方向传感器数据后才开始；对准任一黄点并保持稳定约 0.6 秒自动拍一张。
- 拍照期间加锁，不会重复触发；拍完必须转离上一个拍摄点超过 25° 才允许下一张。
- 右下角 `×` 返回设置页；照片与姿态元数据写入 IndexedDB。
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

1. 打开页面，下拉框默认选中「后置超广角相机」，如需更换可手动选择。
2. 点唯一的主按钮「申请全部权限并拍摄」：内部会同时触发摄像头、方向、运动权限申请，并连接所选相机、启动传感器。
3. 界面只保留一个黄色目标圆和一个白色对准圈；把黄色圆对进白色圈并保持稳定即自动拍照。
4. 右下角 `×` 返回设置页；全部拍完自动进入结束页。
5. 设置页底部有折叠的调试信息与「复制调试信息」按钮。
