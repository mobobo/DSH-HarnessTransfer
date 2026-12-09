#!/usr/bin/env bash
# agy-momo — 让 Antigravity CLI（agy）只走 momoapi 的 Gemini 中转。
#
# 作用：
#   1. 保证 ~/.gemini/antigravity-cli/settings.json 是 {"modelProvider":"gemini"}
#      （agy 升级/首次交互会把它重置成 {}，一空就跑去要 Google 账号登录）
#   2. 注入 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL
#   3. 把参数原样交给 agy
#
# 用法：agy-momo [agy 的参数...]
#   agy-momo models
#   agy-momo -p "用 bash 跑 echo hi" --model gemini-4-neon --dangerously-skip-permissions
set -euo pipefail

SETTINGS="${HOME}/.gemini/antigravity-cli/settings.json"
KEY_FILE="${HOME}/.config/momo-api/keys.env"

# key 优先从 keys.env 读，其次沿用环境变量
if [ -f "$KEY_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$KEY_FILE"
  set +a
fi

if [ -z "${GEMINI_API_KEY:-}" ]; then
  echo "agy-momo: GEMINI_API_KEY 未设置（检查 ${KEY_FILE}）" >&2
  exit 78
fi
: "${GOOGLE_GEMINI_BASE_URL:=https://momoapi.asia}"
export GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL

# settings.json 必须声明 gemini provider，否则 agy 会去走 Google 账号
mkdir -p "$(dirname "$SETTINGS")"
if ! grep -q '"modelProvider"[[:space:]]*:[[:space:]]*"gemini"' "$SETTINGS" 2>/dev/null; then
  printf '{"modelProvider":"gemini"}\n' > "$SETTINGS"
  echo "agy-momo: settings.json 里没有 gemini provider，已写回" >&2
fi

exec agy "$@"
