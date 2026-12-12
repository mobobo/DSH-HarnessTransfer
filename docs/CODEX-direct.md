# codex-direct 方案：绕开 codex CLI，直连 Responses 协议

目标：DSH 里选 `gpt-*` 模型时，**不 spawn codex CLI**，而是由插件自己以 OpenAI **Responses 协议**发请求，请求形状对齐 Codex CLI 的实测抓包；工具调用仍由 DSH 执行（模型返回 `function_call`，DSH 跑工具，再把 `function_call_output` 回传）。

实测环境：Codex CLI **0.169.0**（`wire_api = "responses"`），momoapi `https://momoapi.asia/v1`，OpenAI 分组 key（1.5x）。

---

## 1. 为什么要有这条路

| 维度 | codex CLI 后端（`codex`） | codex-direct（本方案） |
| --- | --- | --- |
| 进程 | 每次会话 spawn 一个 `codex` 子进程 | 无子进程，纯 HTTP |
| 工具 | codex 自己的工具集（`exec_command` 等） | **DSH 的工具集**（`bash`/`read`/`edit`…） |
| 卡片/审批/中断 | 经 CLI 事件翻译，链路长 | 原生 chunk，DSH 直接渲染 |
| 依赖 | 要装 codex、要版本兼容 | 只要 base URL + key |
| 缓存 | CLI 自己带 `prompt_cache_key` | 我们带 `prompt_cache_key = sessionId` |
| 失败面 | 子进程崩溃、握手超时、watchdog | HTTP 错误码 + SSE 解析 |

结论：**能用直连就用直连**；CLI 后端保留为回退（插件里 `dsh-codex-llm-cli` 那行，默认 `disabled`）。

---

## 2. 协议形状（实测抓包对照）

抓法见第 8 节。Codex CLI 0.169.0 与 codex-direct 在同一个任务上的请求：

| 项 | Codex CLI | codex-direct |
| --- | --- | --- |
| 方法/路径 | `POST /v1/responses` | 同 |
| 请求体大小（同任务） | 39.6 KB / 40.1 KB（两轮） | 0.6 KB（工具集不同，见下） |
| `model` | `gpt-6.2-sol` | 同 |
| `stream` / `store` | `true` / `false` | 同 |
| `prompt_cache_key` | 会话 UUID | **DSH 的 `sessionId`** |
| `reasoning` | `{effort:"xhigh", summary:"auto"}` | `{effort:<选中的档位>, summary:"auto"}` |
| `include` | `["reasoning.encrypted_content"]` | 同 |
| `tools` | 9 个（`exec_command`/`write_stdin`/`view_image`…）17.7 KB | DSH 的工具集（实测会话里 56 个 / 72 KB） |
| `tool_choice` / `parallel_tool_calls` | `auto` / `true` | 同 |
| `client_metadata` | 有（`turn_id`、`x-codex-turn-metadata`：installation/session/thread/window） | **不发**（见 §7） |
| `input` 项 | 2 条 developer（17.7 KB 系统提示 + 2.6 KB skills）+ 2 条 user（`<environment_context>` + 用户输入） | 与 DSH 消息一一对应：system→developer、user→user、assistant→`output_text`、tool-call→`function_call`、tool 结果→`function_call_output` |

> 请求体大小差得多是**工具集不同**造成的，不是协议差异：CLI 只声明 9 个自己的工具，DSH 会声明全部 56 个。

---

## 3. 字段映射

### 3.1 DSH 消息 → Responses `input`

| DSH | Responses item |
| --- | --- |
| `role: system` / `developer` | `{type:"message", role:"developer", content:[{type:"input_text",text}]}` |
| `role: user` | `{type:"message", role:"user", content:[{type:"input_text",text}…]}` |
| `role: assistant`（文本） | `{type:"message", role:"assistant", content:[{type:"output_text",text}]}` |
| `role: assistant`（`tool-call`） | `{type:"function_call", call_id, name, arguments}`（arguments 是 JSON 字符串） |
| `role: tool` | `{type:"function_call_output", call_id, output}` |

另外 `GenerateOptions.system`（一次性调用方，如标题生成）会被前置成一条 developer item。

### 3.2 工具声明

```json
{ "type": "function", "name": "bash", "description": "…",
  "parameters": { "type": "object", "properties": { … } }, "strict": false }
```

`strict: false` 与 CLI 一致：不让上游强校验 JSON Schema（DSH 的工具 schema 里有 `anyOf` 等写法，strict 模式会被拒）。

### 3.3 SSE 事件 → DSH chunk

| Responses 事件 | DSH chunk |
| --- | --- |
| `response.output_text.delta` | `block-start{text}` + `text-delta` |
| `response.reasoning_summary_text.delta` / `response.reasoning_text.delta` | `reasoning-delta` |
| `response.output_item.added`（`function_call`） | 记下 `call_id → name/index` |
| `response.function_call_arguments.delta` | `tool-call-delta`（增量） |
| `response.output_item.done`（`function_call`） | `block-start{tool-call}` + `block-end{block}` |
| `response.completed` | `usage{inputTokens, outputTokens, cacheReadTokens=input_tokens_details.cached_tokens}` |
| 流结束 | `finish{kind: tool-calls | stop}` |

---

## 4. 缓存与成本

- `prompt_cache_key = sessionId`：同一会话的所有请求共用一个缓存键，前缀（工具声明 + 系统提示 + 历史）命中服务端缓存。
- `store: false`：上游不保存会话，配合 `include: ["reasoning.encrypted_content"]` 让思考链路在多轮里仍然可续。
- 缓存命中率由 `usage.input_tokens_details.cached_tokens` 反映，插件把它作为 `cacheReadTokens` 上报，DSH 的成本面板能直接看到。

此前实测（同一会话稳态）：缓存命中 **93–94%**，每轮新增约 **151 tokens**（codex 抓包口径）；DSH 侧因为额外注入 runtime context / skill catalog，每轮新增约 **1,207 tokens** —— 这是 DSH 与 CLI 的主要成本差，不是协议差异。

> 注意：`prompt_cache_key` 只在**前缀稳定**时有效。改系统提示、改工具集、改模型都会让前缀变，第一轮必然 0% 命中。

---

## 5. 思考强度

模型目录里声明 7 档（`none → minimal → low → medium → high → xhigh → max`，默认 `medium`），逐档实测上游 `/v1/responses` 全部 200；`ultra` 不存在（400，官方支持列表最高到 `max`）。

选择后落到 `reasoning.effort`。因为带 `reasoning.summary: "auto"`，思考摘要会以 `reasoning-delta` 流回 DSH，界面上能看到"正在想什么"（实测一次 3×3 路径题拿到 25 字摘要 + 正确答案 `6`）。

---

## 6. 配置

### 6.1 插件设置项（`codex-direct` 那一栏）

| 设置 | 说明 |
| --- | --- |
| `models` | 模型选择器里显示哪些 id（逗号分隔） |
| `codexDirectBaseUrl` | Responses 端点，如 `https://momoapi.asia/v1`（必须支持 `/responses`） |
| `codexDirectApiKey` | key；留空则读 `MOMO_DSH_API_KEY` / `OPENAI_API_KEY` |

### 6.2 profile 行

```yaml
- id: dsh-codex-llm
  config:
    backend: codex-direct
    models: 'gpt-6.2-sol,gpt-6.3-astra,gpt-6.1-terra'
    codexDirectBaseUrl: 'https://momoapi.asia/v1'
```

### 6.3 key 的分组

momo 的 key 是**按分组**发的：OpenAI 分组（1.5x）、Claude Pro（0.75x）、Gemini（0.6x）。`codex-direct` 必须用 **OpenAI 分组**的 key，用错会：

```
404 {"error":{"message":"Model \"gpt-6.2-sol\" is not supported by any configured account in this group","type":"model_not_found"}}
```

`/v1/models` 也按分组返回：OpenAI 分组下能拿到 `gpt-6.2-sol`、`gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.1-terra` 等（**没有 `gpt-6.2-terra`**）。

---

## 7. 与 Codex CLI 的有意差异

| 差异 | 原因 |
| --- | --- |
| 不发 `client_metadata`（`turn_id` / `x-codex-turn-metadata`） | 那是 CLI 的遥测与窗口记账，服务端不依赖；发了反而要维护 installation_id 这类状态 |
| 不把系统提示塞进 `instructions` 字段 | Responses 的 developer message 等价且能参与缓存前缀，CLI 新版本也走 input items |
| 工具集是 DSH 的 | 这正是本方案的目的：工具由 DSH 执行，模型看到的就是 DSH 真实能做的 |
| 不重放 `reasoning` item | DSH 的会话里不保存加密思考块；`include` 只保证上游可返回，不保证我们回传 |

---

## 8. 怎么复测（抓包法）

```bash
# 1) 起一个记录 body 的转发代理（仓库里 scripts/cap-proxy.py）
CAP_TAG=cx CAP_PORT=18998 python3 scripts/cap-proxy.py

# 2) 让 codex CLI 走代理：复制一份 CODEX_HOME，只改 base_url
mkdir -p /tmp/codex-cap && cp ~/.codex/auth.json /tmp/codex-cap/
sed 's|https://momoapi.asia/v1|http://127.0.0.1:18998/v1|' ~/.codex/config.toml > /tmp/codex-cap/config.toml
CODEX_HOME=/tmp/codex-cap codex exec --skip-git-repo-check -s read-only "用 bash 执行 echo cx-baseline"

# 3) 让 codex-direct 也走代理（settings 里 baseUrl 指到 18998），跑一轮
node /tmp/codex-direct-cap.mjs

# 4) 对比 /tmp/capcc/cx-*.json 的 key 集合、tools 数量、input 结构
```

冒烟测试（不打代理，直连）：

```bash
node -e '
import("/path/to/lib/backends/codex-direct.mjs").then(async ({codexDirectBackend}) => {
  const settings = { codexDirectBaseUrl: "https://momoapi.asia/v1", codexDirectApiKey: process.env.K }
  const messages = [{role:"user", content:[{type:"text", text:"用 bash 执行 echo hi，然后只回复输出"}]}]
  const tools = [{name:"bash", description:"run", parameters:{type:"object", properties:{command:{type:"string"}}, required:["command"]}}]
  for await (const c of codexDirectBackend.stream({model:"gpt-6.2-sol", messages, tools, sessionId:"smoke-1"}, {settings})) {
    if (c.type === "block-end" && c.block?.type === "tool-call") console.log("tool:", c.block.arguments)
    if (c.type === "finish") console.log("finish:", JSON.stringify(c.reason))
  }
})'
```

---

## 9. 排错表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `404 model_not_found ... in this group` | key 用错分组，或模型该分组没有 | 换 OpenAI 分组的 key；`gpt-6.2-terra` 不存在，用 `gpt-6.2-sol`/`gpt-6.3-astra`/`gpt-6.1-terra` |
| `401` / `invalid_api_key` | key 为空或过期 | 设置项或 `MOMO_DSH_API_KEY` |
| 工具调用报 `unknown tool "tool"` | 走的是 chat-completions 兼容层而不是原生 `/responses` | 确认 `codexDirectBaseUrl` 指向支持 Responses 的 `/v1` |
| 思考区一直空白 | 上游没返回 reasoning summary | 确认请求里带了 `reasoning.summary: "auto"`（本实现已带） |
| 每轮都 0% 缓存 | 前缀在变（系统提示/工具集/模型变了），或上游没透传 `prompt_cache_key` | 固定工具集与系统提示；用 `cacheReadTokens` 观察 |
| 请求很慢/超时 | 长思考回合 | DSH 侧取消/重试；中转侧可调 `stream_idle_timeout_ms`（CLI 是 300000） |

---

## 10. 已知限制

- **思考块不重放**：多轮里我们不回传 `reasoning` item，模型看不到自己上一轮的加密思考（Claude/Gemini 同理）。对大多数任务无影响，对极长推理链可能有损。
- **图片输入**：当前 `inputModalities: ['text']`，多模态没接。
- **工具集大小**：DSH 声明 56 个工具/72 KB，比 CLI 的 9 个/17.7 KB 大得多，首轮写入缓存也更贵；这是 DSH 的架构选择，不是本后端的问题。
- **模型目录**：`/v1/models` 只按分组返回，插件只筛 `gpt-*`；目录外的 id 仍可手填透传。
