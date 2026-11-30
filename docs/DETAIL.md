# 后端框架（v0.2）

插件是一个「单 LLM 适配器 + 多后端」的框架，切换后端只改配置里的 `backend`：

```yaml
- id: dsh-codex-llm
  config:
    backend: codex        # codex | claude-code
    models: ''            # 留空 = 后端目录全部
    codexBin: ''          # codex 可执行文件（codex 后端）
    claudeBin: ''         # claude 可执行文件（claude-code 后端）
    approvalPolicy: never
    sandboxMode: workspace-write
```

## 三层结构

```
DSH (插件宿主)
  └─ index.mjs            入口层：读 Config / 设置 → 选后端 → 注册 provider、影子工具、接口
       └─ lib/dsh-adapter.mjs   DSH 适配中间层：版本探测、能力表、模型元数据归一、流式块消毒/降级
            └─ lib/backends/*    后端层：codex / claude-code / 未来后端，只产出事件
```

| 文件 | 职责 |
|---|---|
| `index.mjs` | 薄入口（~180 行）：配置、设置存储、后端选择、注册与路由 |
| `lib/dsh-adapter.mjs` | **DSH 版本适配层**：`detectDshVersion` / `dshCapabilities` / `normalizeModelInfo` / 流式块 sanitize |
| `lib/framework.mjs` | 后端契约 `defineBackend` + 与 DSH 无关的通用工具（firstString / stringifyResult） |
| `lib/backends/codex.mjs` | Codex 后端：app-server、流切分、工具映射、字段归一 |
| `lib/backends/claude-code.mjs` | Claude Code 后端：`claude -p --output-format stream-json` |

### DSH 适配层做什么

- **版本探测**：从安装包 `package.json` 读版本（多路径兜底），读不到时按“未知版本”处理；
- **能力表**：`{ reasoning, blockTypes, finishKinds, modelMetadata.context }`；
- **降级策略**（未知/旧版本）：reasoning 块 → 文本块；未知 blockType → text；未知 finish kind → stop；未知版本不转发 usage；
- **模型元数据归一**：补齐 `provider/id/name`，按能力决定是否附 `reasoning`/`context`；
- **收尾保护**：流结束时自动补齐未闭合的 block-end；
- 兼容接口会返回 `dsh: { version, capabilities }`，设置页可直接看到当前适配结论。

DSH 只认识一个 provider；codex / claude-code / 未来后端都在适配层之后，切换不必改 DSH。

## 后端契约

```js
{
  id, label,
  listModels({ settings })      // 返回 [{ id, name, description? }]
  async *stream(options, env)   // 产出 DSH StreamChunk（text/reasoning/tool-call/finish）
  interrupt?(sessionId)
  compat?()                     // [{ area, supported: [], unsupported: [] }]，设置页展示
}
```

新增后端 = 在 `lib/backends/` 加一个文件实现契约 + 在 `index.mjs` 的 `backend` 分支里接上，配置切换即可。

## 配置优先级与生效时机

1. `~/.dsh/storages/codex-llm-settings.json`（设置页/接口写入）覆盖 `cordis.patch.yml` 的条目 config；
2. 切换 `backend` 需要**重启插件**（provider 注册是挂载期完成的）；接口会返回 `restartRequired: true`，兼容接口返回 `pending: true`；
3. 同一后端内改 models / 沙箱等参数，对下一次新建的 Codex 线程生效。

## 当前后端状态

| 后端 | 状态 |
|---|---|
| codex | 生产可用（工具映射、思考等级、停止/插队、字段兼容） |
| claude-code | 可运行；本机 Claude 账号余额不足（402），工具卡用 `cli_tool` 通用卡呈现 |

# 旧版架构说明
# dsh-codex-llm — Codex 作为 DSH 的 LLM provider

标准 DSH 会话、历史、工具卡与模型选择器全部不变；把模型切到 `codex` 分组即由 Codex app-server 驱动。
上下文与工具执行在 Codex 侧（thread + `~/.codex` profile），DSH 只负责建 thread、发 turn、收 `item/*`、回写工具卡与文本。

## 版本兼容矩阵（实测）

| Codex 版本 | 握手 `userAgent` | thread/start | turn/start | 结果 |
|---|---|---|---|---|
| 0.169.0（当前） | `codex-cli/0.169.0` 解析为 0.169.0 | 完整参数 | 带 `text_elements` | ✅ |
| 0.153.4（旧版） | 解析为 0.153.4 | 完整参数 | 带 `text_elements` | ✅（已实测真实回合） |
| 更旧/变形版本 | 版本解析失败不阻断 | 失败自动退回最小参数 `{cwd, ephemeral, model}` | 失败自动退回纯文本 input | 自动降级 |
| 无 `model/list` | — | — | — | 返回空目录（只信 Codex 自己的配置） |

## 与 Codex 升级解耦

插件只依赖 `app-server` 的一小片协议面，并把版本差异收敛在 `index.mjs` 的协议段：

| 依赖面 | 升级容忍策略 |
|---|---|
| `initialize` / `initialized` | 只记录 `userAgent` 版本，不校验 |
| `thread/start`、`turn/start`、`turn/interrupt` | 字段按生成式类型传，未知字段被忽略 |
| `model/list` | 失败时返回空目录；插件不内置任何模型清单 |
| `item/*` 通知 | 未知类型忽略；没有 delta 时用 `item/completed` 文本兜底 |
| `requestApproval` | 未知请求一律拒绝，不挂起 |

- **钉版本（推荐）**：`DSH_CODEX_BIN` 指向固定版本，或把二进制放到插件目录的 `codex-bin`。解析顺序：`DSH_CODEX_BIN` → `<plugin>/codex-bin` → PATH 的 `codex`。
- **升级后检查**：看 `/tmp/codex-llm-trace.log` 的 `app-server handshake userAgent`；用 `codex app-server generate-ts` 对比 `turn/start`、`ThreadItem`、`ServerRequest`，有变化只改协议段。
- 插件不写 `~/.codex`；模型 id 直接透传给 Codex。目录外的模型可以在设置页的「额外模型 id」里手动添加。

## 工具事件字段级兼容

不同 Codex 版本对同一 item 的字段命名不同，适配器用 `normalizeItem` / `firstString` 做字段级归一，缺字段不抛错：

| 语义 | 接受的字段别名 |
|---|---|
| 命令 | `command` / `cmd`；`cwd` / `workdir`；`aggregatedOutput` / `output` / `stdout`；`exitCode` / `exit_code` |
| 网页搜索 | `query` / `q`；`results` / `items` / `sources` |
| 工具调用 | `tool` / `name`；`server` / `serverName` / `namespace` / `pluginId`；`arguments` / `args` / `input`；`result` / `output` / `content` / `contentItems` / `error`；`status` / `success` |
| 计划 | `plan` / `steps` 数组（`step`/`text`/`title`、`status`/`state`），或 `explanation` / `text` / `summary` 字符串 |
| 图片 | `path` / `savedPath` / `file` / `url`；`revisedPrompt` / `prompt` |
| 推理增量 | 方法名含 `reasoning` 且含 `delta`；文本取 `delta` / `text` / `summaryText` |
| item 类型 | camelCase 与 snake_case 等价（`web_search` ↔ `webSearch` 等） |

## 工具事件映射

Codex 的 19 类 item 里，适配器翻译为 DSH 内容块/工具卡的有：

| Codex item / 通知 | DSH 呈现 |
|---|---|
| `agentMessage` / `item/agentMessage/delta` | 文本块 |
| `item/reasoning/*TextDelta` | 推理块（thinking） |
| `commandExecution` | `codex_shell` 工具卡（命令、cwd、输出、退出码） |
| `fileChange` | `codex_apply_patch` 工具卡（diff） |
| `webSearch` | `codex_web_search` 工具卡（查询、结果） |
| `mcpToolCall` / `dynamicToolCall` / `collabAgentToolCall` / `subAgentActivity` | `codex_tool` 工具卡（工具名、server、参数、结果） |
| `plan` / `turn/plan/updated` | `codex_plan` 工具卡（计划文本） |
| `imageView` / `imageGeneration` | `codex_image` 工具卡（路径/提示词/状态） |

每个影子工具按 `callId` 从捕获表回放 Codex 已执行的结果，DSH 不会重复执行。其余内部 item（sleep、review mode、contextCompaction 等）不渲染。

## 回合切分（重要）

Codex 的一个 turn 里会连续做「思考 → 执行工具 → 继续回答」，而 DSH 的 step 语义是「一次模型调用 = 一个 step」。适配器按**工具边界**切分：

1. 第一个 step：流式文本 + 该批工具调用，以 `finish(tool-calls)` 结束；
2. DSH 回放影子工具（`codex_shell` / `codex_apply_patch`）后，用工具结果再调一次适配器；
3. 适配器检测到「prompt 之后已有 tool 消息」，**续跑同一个 Codex turn**（不重新 `turn/start`），把工具之后的文本作为下一个 step 输出。

每个 session 的在途 turn 保存在 `CodexAdapter.turns`，续跑完成或中断时释放。若续跑时没有在途 turn，则直接 `finish(stop)`，避免重复执行。

## 已知限制

- 切到 Codex 时新开 thread，之前的 DSH 历史不会自动回填（待做 bootstrap 交接）。
- Codex 的审批请求当前自动拒绝（未映射到 DSH 审批卡）。
