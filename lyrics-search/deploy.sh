#!/usr/bin/env bash
# 交互式部署脚本：引导完成 Cloudflare 认证后执行 wrangler deploy。
# Token 只保存在当前进程的环境变量中，不会写入任何文件、也不会回显。
set -euo pipefail

cd "$(dirname "$0")"

BLUE=$'\033[34m'
GREEN=$'\033[32m'
YELLOW=$'\033[33m'
RESET=$'\033[0m'

say() { printf '%s\n' "$*"; }
info() { printf '%sℹ%s %s\n' "$BLUE" "$RESET" "$*"; }
ok() { printf '%s✓%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$RESET" "$*"; }

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  warn "未检测到 node / npm，请先安装 Node.js 18+ 后重试。"
  exit 1
fi

WRANGLER="$PWD/node_modules/.bin/wrangler"
if [[ ! -x "$WRANGLER" ]]; then
  info "首次运行，正在安装项目依赖…"
  npm install
fi

authenticated() {
  "$WRANGLER" whoami >/dev/null 2>&1
}

say ""
say "══════════════════════════════════════════════"
say "  Lyrics Fetch → Cloudflare Workers 部署向导"
say "══════════════════════════════════════════════"
say ""

if authenticated; then
  ok "检测到已有的 Cloudflare 登录状态。"
else
  say "请选择认证方式："
  say "  1) 浏览器登录（推荐，wrangler login）"
  say "  2) 使用 API Token（设置 CLOUDFLARE_API_TOKEN）"
  say "  3) 取消"
  say ""
  read -r -p "输入选项 [1/2/3]: " choice

  case "$choice" in
    1)
      info "正在打开浏览器进行登录；如果浏览器没有自动打开，请按终端提示操作。"
      if ! "$WRANGLER" login; then
        warn "登录失败，部署已取消。"
        exit 1
      fi
      ;;
    2)
      say "请在 Cloudflare 后台创建 API Token："
      say "  https://dash.cloudflare.com/profile/api-tokens"
      say "  需要的权限示例：Account → Workers Scripts → Edit；Account → Account Settings → Read。"
      say ""
      read -r -s -p "请粘贴 API Token（输入内容不会显示）: " cf_token
      printf '\n'
      if [[ -z "$cf_token" ]]; then
        warn "Token 为空，部署已取消。"
        exit 1
      fi
      export CLOUDFLARE_API_TOKEN="$cf_token"
      unset cf_token
      read -r -p "Account ID（可选；有多个账号时填写，直接回车跳过）: " cf_account
      if [[ -n "$cf_account" ]]; then
        export CLOUDFLARE_ACCOUNT_ID="$cf_account"
      fi
      ;;
    3|"")
      say "已取消。"
      exit 0
      ;;
    *)
      warn "无效选项，部署已取消。"
      exit 1
      ;;
  esac
fi

if ! authenticated; then
  warn "认证未通过，请检查登录状态或 Token 权限后重试。"
  exit 1
fi

say ""
info "当前 Cloudflare 账号信息："
"$WRANGLER" whoami || true

WORKER_NAME=$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' wrangler.jsonc | head -n 1)
say ""
read -r -p "确认部署 Worker \"${WORKER_NAME:-lyrics-search}\"？[Y/n] " confirm
if [[ "$confirm" =~ ^[Nn] ]]; then
  say "已取消。"
  exit 0
fi

say ""
info "开始部署…"
"$WRANGLER" deploy

say ""
ok "部署完成。"
say "Worker 地址通常形如： https://${WORKER_NAME:-lyrics-search}.<你的 workers.dev 子域>.workers.dev"
say "实际地址请见上方 wrangler 输出的 Published 行。"
