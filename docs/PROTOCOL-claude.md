# Claude 直连协议形状（实测抓包）

`lib/backends/claude-direct.mjs` 的请求形状不是照文档猜的，是抓 Claude Code CLI 的真实请求对比出来的。

## 抓法

```bash
# 1) 本地抓包代理：记录 body + headers，再原样转发到上游
CAP_TAG=cc CAP_PORT=18998 python3 /tmp/cap-claude.py

# 2) 让 claude CLI 走代理（关键：CLAUDE_CONFIG_DIR 隔离，否则 ~/.claude/settings.json 里的 env 会覆盖）
mkdir -p /tmp/cc-cfg
cat > /tmp/cc-cfg/settings.json <<'JSON'
{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:18998","ANTHROPIC_AUTH_TOKEN":"<key>","ANTHROPIC_MODEL":"claude-opus-5-5","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1"}}
JSON
CLAUDE_CONFIG_DIR=/tmp/cc-cfg claude -p "say hi" --output-format json
```

上游即使 404/401 也没关系：请求已经落在 `/tmp/capcc/cc-NN.json` 里，形状照样能对比。

## CLI 2.1.335 的请求形状

| 项 | 值 |
| --- | --- |
| URL | `POST /v1/messages?beta=true` |
| 认证 | `authorization: Bearer <token>`（不是 `x-api-key`） |
| `anthropic-beta` | `claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24` |
| body keys | `model, messages, system, tools, metadata, max_tokens, thinking, context_management, output_config, stream` |
| `max_tokens` | `128000` |
| `thinking` | `{type:"adaptive", display:"omitted"}` |
| `output_config` | `{effort:"medium"}` |
| `context_management` | `{edits:[{type:"clear_thinking_20251015", keep:"all"}]}` |
| `metadata.user_id` | JSON 字符串：`{device_id, account_uuid, session_id}` |
| `system` | 多块：`x-anthropic-billing-header`（每版变，**不**打 cache 断点）+ 角色行 + 大系统提示（后两块都打 `cache_control: ephemeral`） |
| `tools` | **没有** per-tool 断点（system 断点已经覆盖 tools+system 这段前缀） |
| 用户轮 | 多个 text 块（git status 提醒、attribution 提醒、真正的用户输入），断点打在最后一轮内容上 |
| 中段 system | CLI 会把 `# Environment` 这类上下文作为 `role:"system"` 的 message 塞在用户轮之后，并带 `cache_control` |

Anthropic 的缓存前缀顺序是 `tools → system → messages`，所以断点位置决定命中范围：CLI 用「system 末尾 + 最新用户轮末尾」两个断点覆盖全前缀。

## claude-direct 的对齐方式

- URL、`anthropic-beta`、`authorization: Bearer`、`max_tokens`、`thinking`、`context_management`、`output_config`、`metadata.user_id` 全部照抄；同时多带一个 `x-api-key`，兼容只认这个头的网关。
- `system`：每个稳定块都打 `cache_control: ephemeral`（等价于 CLI 的第 2、3 块）。
- `tools`：不打 per-tool 断点（跟 CLI 一致，避免浪费一个只覆盖 tools 的断点）。
- 最新用户轮最后一个块打 `cache_control`。
- 思考模式、`effort` 做成设置项（`adaptive`/`off`，`low`/`medium`/`high`），默认值与 CLI 相同。

### 有意保留的差异

- 不伪造 `user-agent: claude-cli/...`、`x-app: cli`、`x-claude-code-session-id` 这些身份头：协议形状对齐就够，冒充 CLI 没必要。
- DSH 的 `role:"system"` / `developer` 消息一律折叠进顶层 `system`，不塞进 `messages` 中段。这样前缀只有一个稳定段，缓存更好命中，也避开中段 system 需要 beta 的兼容问题。
- `x-anthropic-billing-header` 不发（那是 CLI 的版本计费头，每版都变，只会破坏前缀稳定性）。

## 验证

1. 形状对比：让 `claude-direct` 指向抓包代理，比对落盘 JSON 的 key 集合 / 断点布局 / beta 头 —— 与 CLI 抓包一致。
2. 解析对比：本地 mock SSE（`/tmp/mock-anthropic-sse.mjs`）回放 thinking / text / tool_use / usage 事件，确认 `reasoning-delta`、`tool-call-delta` 参数拼装（两段 `input_json_delta` 合成 `{"command":"echo mock-claude"}`）、`cacheReadTokens`/`cacheWriteTokens`、`finish{tool-calls}` 都正确。
3. 端到端：等 momo 恢复 Claude 模型后再跑一轮真实工具调用（当前 `claude-*` 全部 404 `model_not_found`）。
