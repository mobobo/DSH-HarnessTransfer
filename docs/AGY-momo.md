# agy 只走 momoapi（Gemini 中转）：配置与使用

目标：让 **Antigravity CLI（`agy`）完全不碰 Google 账号**，只用 momoapi 的 Gemini 分组跑 gemini 模型；并且知道怎么在命令行和 DSH 里用它。

实测环境：agy **1.5.25**，momoapi `https://momoapi.asia`，Gemini 分组 key（0.6x），Linux 无头机（无桌面 keyring、无浏览器）。

---

## 0. 为什么不能让它走 Google 账号

agy 默认的 `consumer` 模式要用 Google 账号，本机这条路是死的（2026-12-09 实测）：

1. OAuth token `2026-12-03 20:52` 过期，无头环境 keyring 解不开，自动刷新失败 → 每次启动都开浏览器登录，登不进去；
2. 就算手动用 refresh_token 换到新 token，直连 `daily-cloudcode-pa.googleapis.com` 也 **dial tcp i/o timeout**（必须走代理 `127.0.0.1:18080`）；
3. 走代理后 token 生效（`loadCodeAssist`/`fetchAvailableModels` 都通），但账号本身被 Google 判不合格：

```
403 PERMISSION_DENIED: "Verify your account to continue."
Account ineligible: Your current account is not eligible for Antigravity.
```

结论：**别用官方账号**。agy 支持 `modelProvider: "gemini"`，直接打 Gemini API（我们指向 momo），这条路实测可用且不需要任何 Google 登录。

---

## 1. 一次性配置（三步）

### 1.1 告诉 agy 用 gemini provider

`~/.gemini/antigravity-cli/settings.json`：

```json
{"modelProvider":"gemini"}
```

> 这个文件会被 agy 升级或首次交互**重置成 `{}`**，一空就会退回 Google 账号模式（症状：满屏 `You are not logged into Antigravity`）。第 3 步的包装脚本会自动写回。

### 1.2 放好 key

`~/.config/momo-api/keys.env`（本机三家 CLI 共用这一个文件）：

```bash
export MOMO_OPENAI_API_KEY="sk-8c4a…25fe"   # OpenAI 分组
export GEMINI_API_KEY="sk-ea9b…3bd6"        # Gemini 分组（agy 读这个）
export GOOGLE_GEMINI_BASE_URL="https://momoapi.asia"
```

- `GEMINI_API_KEY`：momo **Gemini 分组**的 key（不是 Claude / OpenAI 分组的，用错会 404 `model_not_found`）
- `GOOGLE_GEMINI_BASE_URL`：agy 会拼 `/v1beta/models/<id>:streamGenerateContent`

### 1.3 让 shell 能读到

`~/.bashrc`（交互式）和 `~/.profile`（登录式 / ssh 命令 / 脚本）都加载一次：

```bash
if [ -f "$HOME/.config/momo-api/keys.env" ]; then
    set -a; . "$HOME/.config/momo-api/keys.env"; set +a
fi
```

> 只写 `.bashrc` 不够：`.bashrc` 开头通常有 `case $- in *i*) ;; *) return;; esac`，非交互 shell 会直接返回。DSH 的 bash 工具、ssh 远程命令都属于非交互。

---

## 2. 推荐用法：`agy-momo` 包装脚本

`agy-momo`（仓库里是 [`scripts/agy-momo.sh`](../scripts/agy-momo.sh)，本机装在 `~/.local/bin/agy-momo`）做三件事：

1. 加载 `keys.env`，校验 `GEMINI_API_KEY` 存在；
2. 检查 `settings.json`，没有 `"modelProvider":"gemini"` 就**自动写回**；
3. `exec agy "$@"`，参数原样透传。

```bash
agy-momo models                    # 看当前可用模型
agy-momo -p "解释一下这段代码"      # 单次提问
```

装法：

```bash
cp scripts/agy-momo.sh ~/.local/bin/agy-momo && chmod +x ~/.local/bin/agy-momo
```

---

## 3. 通过 agy 使用 Gemini

### 3.1 交互式

```bash
agy-momo
```

进入 TUI 后就是普通的交互式对话。模型和思考强度建议在启动时用 `--model` / `--effort` 指定（见 3.3），比在 TUI 里翻菜单稳。

### 3.2 单次（print）模式

```bash
agy-momo -p "把 README 里过时的命令找出来" --model gemini-4-neon
```

### 3.3 模型名与思考强度

agy 的模型目录是「**基础模型 + 强度后缀**」：

```
gemini-4-neon-low  / -medium / -high / -xhigh
gemini-4-carbon-low / -medium / -high
gemini-4-hydrogen-low / -medium / -high / -xhigh
gemini-4-argon-low / -medium / -high
gemini-3.8-flash-low / -medium / -high
gemini-3.7-flash-low / -medium / -high
gemini-3.6-flash-low / -medium / -high
gemini-3.1-pro-low / -high
```

两种等价写法：

```bash
agy-momo -p "..." --model gemini-4-neon-high      # 直接选带后缀的
agy-momo -p "..." --model gemini-4-neon --effort high   # 基础名 + --effort
```

`--effort` 取值：`low | medium | high | xhigh | max`（agy 自己的档位表；momo 侧实测 low/medium/high/xhigh 都 200）。

### 3.4 让它真的执行工具

```bash
agy-momo -p "用 bash 执行 echo agy-tool-ok，然后只回复输出" \
  --model gemini-4-neon --dangerously-skip-permissions
# → agy-tool-ok
```

不加 `--dangerously-skip-permissions` 时，print 模式遇到需要授权的工具会卡住。

### 3.5 结构化输出 / 脚本化

```bash
agy-momo -p "reply with exactly: json-ok" --model gemini-4-neon --output-format json
```

实测返回（含 token 用量，便于算成本）：

```json
{"conversation_id":"…","status":"SUCCESS","response":"json-ok\n","duration_seconds":24.9,
 "num_turns":1,"usage":{"input_tokens":9031,"output_tokens":2,"thinking_tokens":0,
 "cache_read_tokens":0,"total_tokens":9033}}
```

注意 `input_tokens` 有 9k —— 那是 agy 自带的系统提示与工具声明，跟 DSH 直连（`gemini-direct`）的开销不是一回事，做成本对比时别混。

### 3.6 常用参数速查

| 参数 | 作用 |
| --- | --- |
| `-p, --print <prompt>` | 单次执行并打印结果 |
| `--model <id>` | 选模型（基础名或带强度后缀） |
| `--effort <low\|medium\|high\|xhigh\|max>` | 思考强度 |
| `--mode <accept-edits\|auto\|plan>` | 执行模式（plan 只出方案不动手） |
| `--sandbox` | 沙箱模式，限制终端操作 |
| `--dangerously-skip-permissions` | 工具授权全放行（仅限可信任务） |
| `--add-dir <path>` | 把工作区外的目录挂进来（可重复） |
| `--output-format <text\|json\|stream-json>` | 输出格式 |
| `--continue` / `--conversation <id>` | 续上一次 / 指定会话 |
| `--print-timeout <dur>` | print 模式超时，`0` = 等到结束 |
| `--settings '<json>'` | 只对本次生效的 settings 覆盖 |

子命令：`models`（列模型）、`usage`（账号配额，gemini 模式下不可用，属正常）、`conversations`、`plugin`、`mcp`、`acp`。

---

## 4. 在 DSH 里用

两条路，互不影响：

**路线 A（推荐，当前启用）：`gemini-direct` 后端**
原生 Gemini 协议直连 momo，不经过 agy，工具调用已验证（`functionCall` 分片重组）。
设置项：`geminiDirectBaseUrl` = `https://momoapi.asia`，`geminiDirectApiKey` = Gemini 分组 key。

**路线 B：`antigravity` 后端（CLI 包装，当前 `disabled`）**
插件会注入同样的环境变量，所以不需要 shell 里有 key：

| 设置项 | 映射 | 说明 |
| --- | --- | --- |
| `antigravityBin` | agy 路径 | 留空 = PATH 里的 `agy` |
| `antigravityGeminiKey` | `GEMINI_API_KEY` | Gemini 分组 key |
| `antigravityGeminiBaseUrl` | `GOOGLE_GEMINI_BASE_URL` | `https://momoapi.asia` |
| `antigravityProxy` | `HTTPS_PROXY` | 只有走 Google 账号模式才需要（`http://127.0.0.1:18080`） |
| `antigravityAddDirs` | `--add-dir` | 多个用 `;` 分隔 |

> 注意：插件**不会**替你写 `settings.json` 的 `modelProvider`，所以走路线 B 之前先确认它是 `{"modelProvider":"gemini"}`，或者直接用 `agy-momo` 作为 `antigravityBin`。

---

## 5. 验证清单

```bash
# 1) 配置对不对
cat ~/.gemini/antigravity-cli/settings.json      # → {"modelProvider":"gemini"}
echo $GEMINI_API_KEY $GOOGLE_GEMINI_BASE_URL     # → sk-ea9b… https://momoapi.asia

# 2) 模型目录（应列出 20+ 个 gemini-4-*/3.x 模型）
agy-momo models

# 3) 纯文本
agy-momo -p "reply with exactly: agy-ok" --model gemini-4-neon

# 4) 工具执行
agy-momo -p "用 bash 执行 echo agy-tool-ok，然后只回复输出" --model gemini-4-neon --dangerously-skip-permissions
```

四项都过 = 这条链路健康。2026-12-09 实测全部通过。

---

## 6. 排错表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 满屏 `You are not logged into Antigravity` / 开浏览器登录 | `settings.json` 被重置成 `{}`，agy 退回 Google 账号模式 | 用 `agy-momo`（自动写回），或手动写 `{"modelProvider":"gemini"}` |
| `modelProvider is set to "gemini" ... but GEMINI_API_KEY ... is not set` | 当前 shell 没加载 keys.env（非交互 shell） | 用 `agy-momo`，或 `source ~/.config/momo-api/keys.env` |
| `dial tcp 172.217.x.x:443: i/o timeout` | 又在走 Google 账号后端 | 同上：检查 `settings.json` 的 modelProvider |
| `Account ineligible: ... Verify your account` | Google 账号被风控（只有账号模式会出现） | 与我们无关；保持 gemini 模式即可 |
| `agy usage` 报 `usage is not available with a Gemini API key` | 正常现象：API key 模式没有账号配额 | 忽略；要看用量去 momo 后台 |
| `Error: timed out waiting for available models` | 在账号模式且直连 Google 超时 | 切回 gemini 模式 |

---

## 7. 边界与注意

- **不要混用两种模式**：账号模式下 agy 会尝试登录 Google、写 keyring、访问 `daily-cloudcode-pa.googleapis.com`；混用只会让日志变脏、启动变慢。
- `~/.gemini/antigravity-cli/antigravity-oauth-token` 里的 token 过期**无害**，gemini 模式根本不读它；不要为了它反复登录。
- momo 的 Gemini 分组是**独立 key**（`sk-ea9b…`），拿 OpenAI / Claude 分组的 key 会 404 `model_not_found ... in this group`。
- agy 升级后先跑一次 `agy-momo models`，确认 `settings.json` 没被重置。

---

## 附：实测模型清单（2026-12-09）

```
gemini-4-neon-low / -medium / -high / -xhigh
gemini-4-carbon-low / -medium / -high
gemini-4-hydrogen-low / -medium / -high / -xhigh
gemini-4-argon-low / -medium / -high
gemini-3.8-flash-low / -medium / -high
gemini-3.7-flash-low / -medium / -high
gemini-3.6-flash-low / -medium / -high
gemini-3.1-pro-low / -high
```

（momo 的 `/v1/models` 只列基础名 `gemini-4-neon` 等，强度后缀是 agy 自己展开的。）
