# 歌词搜索与下载（Lyrics Fetch）

一个部署在 **Cloudflare Workers** 上的歌词搜索 / 预览 / 下载页面。只做「搜歌词 → 看歌词 → 下载歌词」这一件事，没有桌面歌词、本地文件匹配、翻译、歌单批量下载等其他功能。

功能参考了 [chenmozhijin/LDDC](https://github.com/chenmozhijin/LDDC) 的音乐平台接口思路（QQ 音乐 / 酷狗 / 网易云的歌词获取与解密方式），但代码、GUI 与导出逻辑均为本项目独立实现，未复用其 GUI 或源码。

## 功能

- 同时搜索 **QQ 音乐、酷狗音乐、网易云音乐、Lrclib**，可切换单个来源；单个来源失败不影响其他结果。
- 支持逐字歌词（酷狗 KRC、网易云 YRC）与逐行歌词（QQ / Lrclib / 普通 LRC）。
- 在线预览歌词、译文与罗马音（若来源提供）。
- 导出格式：
  - 逐行 LRC / 逐字 LRC / 增强型 LRC
  - SRT 字幕
  - ASS 卡拉OK（带 `\kf` 逐字计时）
  - 纯文本 TXT
- 一键复制或下载，文件名自动生成（`歌手 - 歌曲.扩展名`）。
- 响应式页面，移动端可用；无第三方前端框架与运行时依赖。

## 快速开始

```bash
cd lyrics-search
npm install
npm run dev        # http://localhost:8787（默认端口）
```

部署：

```bash
./deploy.sh          # 交互式向导：引导登录 / 输入 API Token，然后自动部署
# 或
npm run deploy:guided
# 也可以直接（已登录时）
npm run deploy
```

`deploy.sh` 会：

1. 检查依赖，必要时自动 `npm install`；
2. 检测现有登录状态，未登录时让你选择「浏览器登录」或「API Token」；
3. 使用 Token 时只在本进程内设置 `CLOUDFLARE_API_TOKEN`（可选 `CLOUDFLARE_ACCOUNT_ID`），不写入文件、不回显 Token；
4. 验证身份后确认并执行 `wrangler deploy`。

Token 可在 https://dash.cloudflare.com/profile/api-tokens 创建，权限至少需要 `Account → Workers Scripts → Edit` 和 `Account → Account Settings → Read`。部署后 Workers 会同时托管 API 与静态页面（`public/`）。

其他命令：

```bash
npm test           # 解析与导出逻辑单元测试
npm run typecheck  # TypeScript 检查
npm run types      # 修改 wrangler.jsonc 后重新生成 Env 类型
```

## API

Worker 只处理 `/api/*`，其余路径交给静态资源。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回可用来源 |
| `GET` | `/api/search?q=关键词&source=all\|qq\|kugou\|netease\|lrclib&page=1` | 并行搜索，返回 `{ results, errors }` |
| `POST` | `/api/lyric` | body: `{ track }`，返回归一化后的歌词 JSON |
| `POST` | `/api/export` | body: `{ data, format, options }`，返回 `{ text, filename }` |

`track` 来自搜索结果，原样回传即可。`format` 可选值：`lrc-line`、`lrc-word`、`lrc-enhanced`、`srt`、`ass`、`txt`；`options` 为 `{ trans: boolean, roma: boolean }`。

## 目录结构

```
lyrics-search/
├── src/
│   ├── index.ts            # Worker 路由与错误处理
│   ├── sources/            # 四个音乐平台的搜索 / 歌词接口适配
│   ├── lyrics/             # LRC / KRC / YRC 解析与各格式导出
│   └── lib/                # HTTP、Base64、inflate、输入校验
├── public/                 # 单页 UI（HTML / CSS / 原生 JS）
├── test/                   # Vitest 单元测试
├── wrangler.jsonc          # Workers + 静态资源配置
└── README.md
```

## 实现说明

- **QQ 音乐**：`client_search_cp` 搜索，`fcg_query_lyric_new.fcg` 获取 Base64 编码的 LRC / 翻译。
- **酷狗音乐**：`msearch.kugou.com` 搜索（带备用域名），`lyrics.kugou.com` 取候选歌词；KRC 使用 XOR + `DecompressionStream("deflate")` 在 Worker 内解密，得到逐字歌词及可选的译文 / 罗马音元数据。
- **网易云音乐**：`api/search/get/web` 搜索，`api/song/lyric` 获取 LRC / 翻译 / 罗马音，若存在 YRC 则优先使用逐字歌词。
- **Lrclib**：公开 API，搜索结果已包含同步 / 纯文本歌词，无需额外请求。
- 上游接口随时可能变动，某个来源失效时页面会显示对应错误提示，其他来源仍可用。

歌词版权归原作者及平台所有，请仅用于个人学习与备份。
