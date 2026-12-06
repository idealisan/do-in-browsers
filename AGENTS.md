# AGENTS.md — do-in-browsers 工作区通用约定

适用于本仓库下所有任务与所有子代理。用户当时的口头指示优先于本文件。
用户偏好另有权威来源：user-pref MCP 的 `get_all_preferences`（每个任务开始时读取全部条目）。

## 1. 沟通与命令

- 用中文回复用户。
- 每个命令或动作执行前先用 `date` 打印当前时间，便于日后回溯操作时间线。格式：
  ```
  date '+[%F %T] 开始:<动作>' && <命令> ; date '+[%F %T] 结束:<动作>'
  ```
- 网络默认直连；确实不通时按当时的环境设置代理变量再重试，不要把具体代理地址写进仓库文件。

## 2. 不做删除 / 清理

禁止任何删除与清理动作，包括 `rm` / `rm -rf` / `git clean` / `git rm` / 清空目录等。
需要"干净起点"时新建目录，把需要的文件复制过去；需要删除时列出清单让用户确认。
把文件从仓库移到被忽略目录用 `mv`，不要用删除命令。

## 3. 临时文件

临时文件、截图、中间产物一律放在当前项目自己的 `TMP/` 目录（已 gitignore），不要提交，不要用系统临时目录或项目外目录。
注意：文件名如 `TMP-live.png` 不会被 `TMP/` 规则忽略，必须真正放进 `TMP/` 目录里。

## 4. 提交与推送

- 远端是 GitHub（`idealisan/do-in-browsers`）。完成一个小变更就尽快 commit + push，不要攒着。
- commit message 参考近 10 条风格：`feat(scope): ...` / `fix(scope): ...` / `docs(scope): ...` / `chore(scope): ...`。
- 禁止添加 `Co-authored-by`、`Signed-off-by`、`Generated-by` 或任何 AI Agent 署名 / trailer。
- 提交前显式 `git add <具体路径>`，不用 `git add -A` / `git add .`；提交后用 `git show --stat --oneline HEAD` 核对。
- 本仓库有 `.github/workflows/pano-ci.yml`：只做 TypeScript 编译与"提交产物是否匹配源码"校验。它不打包 Release；GitHub Pages 由 push 自动发布。
- 不要把 Release 当作 Web PWA 的默认发布步骤；是否需要 Release 由用户按当时指示决定。

## 5. 仓库结构

这是一个"浏览器里能做些什么"的多项目仓库，每个项目一个独立目录，互不干扰：

| 目录 | 状态 |
| --- | --- |
| `photosphere-pano/` | **当前主线产品**：iPhone PWA 球形全景拍摄应用，详见下文 |
| `photosphere-capture/`、`photosphere-capture-v2/` | 历史 Demo，已从 git 仓库移除并加入 `.gitignore`；本地若仍有残留不纳入版本管理 |
| `lyrics-search/` | Cloudflare Workers 静态应用（歌词搜索/下载），用 wrangler |
| `abstract-avatar/`、`music video creator/`、`SRTLRC maker/`、`Web Monitor/` | 已有项目，视为用户工作，不要随意覆盖或删除 |

## 6. photosphere-pano（主线产品）

- 地址：`https://idealisan.github.io/do-in-browsers/photosphere-pano/`
- TypeScript 源码在 `src/`，编译产物在 `js/`。修改 TS 后必须 `npm run build` 并把 `js/` 一起提交；线上直接跑 ES Module，没有构建服务。
- **不要注册 Service Worker**：iOS Safari 会在 24 小时内复用缓存的 SW 脚本，开发阶段会把用户困在旧版本。PWA 可安装性由 manifest + iOS meta 提供。
- iOS Safari 关键点：
  - `getUserMedia()` 才是触发摄像头授权的动作；`enumerateDevices()` 本身不会申请权限，授权前设备名/ID 是遮蔽的。
  - 表单控件字号至少 16px，否则聚焦时 Safari 自动放大页面；`viewport` 用 `width=device-width, initial-scale=1, viewport-fit=cover`。
  - `html, body` 限制 `overflow-x: hidden` 与 `max-width: 100%`，长文本用 `overflow-wrap: anywhere`。
  - `DeviceOrientationEvent.requestPermission()` / `DeviceMotionEvent.requestPermission()` 必须分别在用户手势里调用。
  - 黄点投影必须用完整旋转矩阵（Rz(alpha)·Rx(beta)·Ry(gamma)）算出**后置摄像头光轴**的 yaw/pitch；不要直接把 `webkitCompassHeading` 或 `90-beta` 当相机朝向，那描述的是设备轴，会导致黄点移动方向反掉。
  - 投影还要用同一次姿态的**三轴基向量**（`sensors.basis()` / `cameraBasis()`：像面 right、up 与光轴 forward），不要只传 yaw/pitch 重建水平像面。抬手时手机会有 10°~25° 横滚，水平像面会让黄点斜着滑（AC：只抬头时黄点沿屏幕竖直方向移动）。
  - iPhone 超广角 0.5× 标称 108°×92° / 对角 120°，畸变校正后长边约 95°、短边约 75°；取 3 行（60° / 0° / -60°，必须含赤道行）× 6 列 + 天顶/地面 = 20 个点，极点最近一圈 30°，节点最小角距 29°。CI 用 `npm run check:planner` 校验（最小角距 ≥25°、共 20 点、行纬度固定）。
- 黄点焦距必须由真实视频帧尺寸 + `object-fit`（cover/contain）算出（`displayFocal`），裁切过多时改 `contain`；相机按屏幕方向请求竖/横构图。横屏还要用 `screenAngle()` 旋转像面基向量，并把角度写进 `ShotMeta` 供拼接使用。
- 拼接按快门姿态做逆投影（`src/stitch.ts`，`npm run check:stitch`），不做特征匹配；照片只在手机本地处理。
- 拍摄主流程：全屏预览 → 球面网格节点投影 → 方向引导 → 进入目标角度并保持稳定约 0.3 秒自动拍照 → 照片与姿态写 IndexedDB。
- 每次点「申请全部权限并拍摄」都开新会话（新 session id、0/20）；不按旧会话自动续拍，旧照片不参与新全景。拍满 20 张必须触发 `onComplete()` 进入完成页并释放硬件。
- 项目规范与验收标准见 `docs/photosphere-pano/001-项目规范.md`（对准用大圆角距 12°、拍后转离 25°、快门瞬间取姿态、退出释放硬件、IndexedDB 不直接存 Blob 等）。
- 拼接与 360° 预览是后续阶段，目前完成页只导出原始照片元数据。
- 本机验证：`cd photosphere-pano && npm run build`；然后用 Safari 打开页面截图检查，必要时通过页面"复制全部调试信息"拿真机数据。

## 7. GitHub Pages

- Pages 从仓库根目录发布，URL 形如 `https://idealisan.github.io/do-in-browsers/<目录>/`。
- 每个需要发布的目录放一个 `.nojekyll` 文件，避免 Jekyll 处理。
- 新版本若遭遇 iOS SW 缓存，优先换一个同级新目录发布，而不是要求用户在手机上强制刷新。

## 8. 本机隐私

提交到远程的任何内容都不得包含本机绝对路径、本机用户名或其他可暴露开发机隐私的信息。用相对路径或通用占位描述本地资源。

## 9. 其他偏好（仅在适用时）

- Go 桌面程序发布时构建 3 个桌面系统 × 2 种 CPU 架构，共 6 个二进制产物（darwin/linux/windows × amd64/arm64）。
- macOS 软件通常打包为 `.app`，而不是控制台二进制；命令行专用工具除外。
- 若项目有 GitHub Actions workflow，完成一个功能后触发 Release 以跑 CI；本仓库当前没有 workflow。
