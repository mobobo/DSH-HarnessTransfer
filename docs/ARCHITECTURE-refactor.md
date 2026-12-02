# 后端抽层分析（runtime / transports / backends）

> 状态：分析文档，**未实施**。用于后续加 cursor-agent、opencode、Antigravity 等后端前的决策依据。
> 结论先行：后端数量将到 5 个，共享逻辑必须抽到单独一层；建议先做测试地基，再按阶段迁移。

## 1. 背景与结论

当前仓库有两个后端：

| 文件 | 行数 | 职责 |
|---|---|---|
| `lib/backends/codex.mjs` | 1287 | JSON-RPC 协议翻译 + 回合状态机 + 工具卡映射 |
| `lib/backends/claude-code.mjs` | 721 | 进程/NJSDON 协议翻译 + 回合状态机 + 工具卡 |
| `lib/dsh-adapter.mjs` | 189 | DSH 能力表、chunk 消毒、模型元数据归一 |
| `lib/platform.mjs` | 155 | 跨平台（home、CLI shim 解析、trace 路径） |
| `index.mjs` | 218 | 注册、路由、设置 |

两个后端里的重复已经带来过真实故障：

- 0.2.10：claude 在「回合中途压缩」后返回空答复。
- 0.2.11：codex 存在**同构**分支，同一个 bug，需要再修一遍。
- 0.2.12：切换模型时 `model-selection` 注入被当成用户提问（**两个后端各有一份相同的来源过滤**，需同时改）。

两个 bug 都落在「续读判定」这段重复代码里。后端数量到 5 时，同一份判定会有 5 份实现。

## 2. 现状：同位逻辑清单

| 逻辑 | codex | claude-code | 同构度 |
|---|---|---|---|
| provider 配置读取 | `readCodexProviderConfig`（config.toml） | `readClaudeProviderConfig`（settings.json） | 契约相同、来源不同 |
| provider 模型目录 | `readProviderModels`（`/models`） | `readProviderModels`（`/v1/models`） | 映射几乎一致，仅 URL/鉴权不同 |
| 用户消息解析 | 内联 `promptIndex` 循环 | `lastPromptIndex` | 完全同构 |
| 文本提取 | `messageText` | `messageText` | 逐字相同 |
| 图片引用 | `messageImages` | `messageImages` | 逐字相同 |
| 图片编码 | `imageInputs` → data URL | `imageBlocks` → base64 block | 取字节相同、线格式不同 |
| 回合队列/唤醒 | `#startTurn` + `#pump` | `createTurn` + `drainTurn` | 同一套 queue/wake/push |
| 块发射（text/reasoning/tool） | `closeText`/`closeReasoning` | `closeBlock`/`openBlock` | 索引管理重复 |
| 续读策略 | continuation 分支 | continuation 分支 | 同一 bug 修两遍 |
| 续接提示 | `CONTINUE_PROMPT` | `CONTINUE_PROMPT` | 逐字重复 |
| usage 映射 | `usageDelta`（total 增量） | `tokenUsage`（逐消息） | 语义同、字段异 |
| 影子工具 | `makeCodexTools` | `makeClaudeTools` | 形状同、数量不同 |
| 注入消息过滤集 | 内联 Set | 内联 Set | 逐字重复 |
| 二进制解析与启动失败兜底 | 各自实现 | 各自实现 | 逻辑相同 |

粗估：**350–450 行同位逻辑**，占两个后端合计约 20%。

## 3. 分类处理

| 类别 | 内容 | 处理 |
|---|---|---|
| 真同位 | 消息解析、附件取字节、usage 映射、注入过滤、队列/块发射、续读判定 | 抽到 `lib/runtime/` |
| 半同位 | provider 配置来源、模型目录探测、续接传输（pump / resume-prompt / post-turn）、权限映射、辅助请求隔离 | 抽**契约**，实现留在后端 |
| 不该抽 | codex 的 6 类工具卡与 item 分类、claude 的 `cli_tool` 单卡、`turn/interrupt` 等协议语义 | 保留各自实现 |

## 4. 目标分层

依赖单向：`index` → `dsh-adapter` → `runtime` → `transports`；`backends` 只依赖 `runtime` 契约。

```
index.mjs                  注册、路由、设置
lib/dsh-adapter.mjs        DSH 能力表、chunk 消毒
lib/runtime/               与 CLI 无关的回合机械
  prompt.mjs               消息解析：prompt / 图片 / 注入过滤 / 续读线索
  vision.mjs               attachment → bytes（编码由后端提供）
  catalog.mjs              ProviderProfile 契约：baseUrl / 凭据 / 目录发现
  turn.mjs                 TurnState：queue、块发射、工具边界、usage、finish
  continuation.mjs         续读判定 + 活回合探测 + stale 兜底（只此一处）
  tools.mjs                影子工具工厂（capture 回放）
  auxiliary.mjs            标题/摘要的一次性隔离
lib/transports/            传输实现，按协议分
  ndjson-process.mjs       spawn + 行解析 + resume + stdin 图片（claude、cursor-agent）
  jsonrpc-stdio.mjs        握手 + request/notify + thread/turn（codex）
  http-sse.mjs             base_url + POST turn + SSE 订阅（opencode、可能 antigravity）
lib/backends/              只做协议翻译
  codex.mjs  claude-code.mjs  cursor-agent.mjs  opencode.mjs  antigravity.mjs
```

后端契约（核心）：

```js
{
  id, label,
  transport: 'ndjson-process' | 'jsonrpc-stdio' | 'http-sse',
  // 一行输出 / 一个 SSE 事件 → 规范化事件
  parseOutput(raw) → [{ kind: 'text' | 'thinking' | 'tool' | 'toolResult' | 'result' | 'usage' | 'done', ... }],
  // 工具边界之后怎么续
  continueStrategy: 'pump' | 'resume-prompt' | 'post-turn',
  // 工具卡形状（卡片类型留在后端）
  toolSpec(entry) → { name, parameters },
}
```

`turn.mjs` 统一驱动规范化事件，于是「边界判定、结果回放、stale 续接」只写一次。

## 5. 新后端能力矩阵（待实测填充）

| 后端 | 传输 | 会话续接 | 图片 | 思考强度 | 权限模型 | 工具事件 |
|---|---|---|---|---|---|---|
| codex | stdio JSON-RPC | 服务端 thread | ✅ `image` item | `effort` | approval + sandbox | 6 类 item |
| claude-code | 每回合进程 + NDJSON | `--resume` | ✅ stdin stream-json | `--effort` | `--permission-mode` | `tool_use` |
| cursor-agent | 待验（预计 print + stream-json） | 待验 | 待验 | 待验 | 待验 | 待验 |
| opencode | 待验（预计 serve + SSE） | 待验 | 待验 | 待验 | 待验 | 待验 |
| Antigravity | 未知（可能仅 IDE，无可脚本 CLI） | — | — | — | — | — |

> 未验证项不要写成结论；`Antigravity` 若没有 headless CLI，则不适合做 provider，需要另设「非 CLI 后端」位置或暂不支持。

## 6. DSH 侧外壳改造（易被低估）

| 问题 | 现在 | 多后端时 |
|---|---|---|
| 实例挂载 | 每个后端一条 entry（`dsh-codex-llm`、`-cc`） | 建议单实例 + `backends: [...]` 配置，需要迁移旧配置 |
| 设置卡 | 硬编码两节 | 按已配置后端动态 tab |
| 路由 | 已按 backend 命名空间 | 直接复用 |
| provider id | codex / claude-code | 新增 cursor-agent / opencode / antigravity |
| 工具卡命名 | `codex_*` vs `cli_tool` | 新后端统一 `cli_tool`，避免命名爆炸 |
| 模型选择器 | 每组 1–2 个模型 | 建议按后端折叠 + 可见模型白名单 |

## 7. 迁移路线

| 阶段 | 内容 | 产出 | 风险 |
|---|---|---|---|
| P0 | 能力矩阵文档 + 现有两后端 NDJSON fixture + 快照测试 | 「文本/思考/工具边界/压缩后续读/图片/usage」回归网 | 低 |
| P1 | 抽纯函数（prompt / vision / usage / catalog） | 两个后端共删约 150 行 | 很低 |
| P2 | 抽 `turn.mjs` + `continuation.mjs` | 回合语义收敛为一处 | 中 |
| P3 | 每个新后端：装 CLI → 摸协议 → transport + backend + fixture | 每后端约 1 天 | 中 |
| P4 | 设置页动态 tab、配置迁移 | 外壳可扩展 | 低 |

工作量：P0 约 0.5 天、P1 约 0.5 天、P2 约 1 天、P3 每后端约 1 天、P4 约 0.5 天。

## 8. 风险与验收

风险：

- **无测试**：当前仓库没有任何自动化测试，重构状态机属高风险动作，因此 P0 是硬前提。
- **过度抽象**：codex 是服务端 thread，claude 是进程即回合，续接机制本质不同；因此只统一「判定」，实现用 `continueStrategy` 钩子区分。
- **CLI 版本漂移**：每个 CLI 都在演进，解析必须有 fallback（现有 `firstString` / `stringifyResult` 就是为此）。
- **协议未知**：cursor-agent / opencode / Antigravity 未实测，抽象设计保留「非 NDJSON」位置。

验收标准（重构后）：

1. 两个现有后端的 fixture 快照全部通过（含压缩后续读、工具结果回放、图片、usage）。
2. 新增一个后端只需要：transport 选择 + 事件映射 + 工具卡形状，不需要碰 `runtime`。
3. `runtime` 内不出现任何 CLI 专有名词（`codex`、`claude`、`turn/start` 等）。
4. 设置页后端数量不再写死在代码里。
