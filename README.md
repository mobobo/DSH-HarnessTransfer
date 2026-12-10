# DSH-HarnessTransfer

> 把本地智能体 CLI（Codex、Claude Code，以及未来的其他 CLI）接成 **DeepSeek Harness（DSH）** 的标准模型 provider。
> 会话、历史、模型选择器、工具卡、停止/插队全部沿用 DSH 原生体验；CLI 只负责“跑模型”。

<p>
<img alt="license" src="https://img.shields.io/badge/license-MIT-blue">
<img alt="dsh" src="https://img.shields.io/badge/DSH-plugin-6f42c1">
</p>

**Changelog:** [CHANGELOG.md](CHANGELOG.md) · **接入新 harness：** [docs/ADDING_A_HARNESS.md](docs/ADDING_A_HARNESS.md) · **Claude 直连形状：** [docs/PROTOCOL-claude.md](docs/PROTOCOL-claude.md) · **agy 只走 momo：** [docs/AGY-momo.md](docs/AGY-momo.md) · **codex-direct 方案：** [docs/CODEX-direct.md](docs/CODEX-direct.md) · **English summary** — DSH-HarnessTransfer is a DSH plugin that exposes local agent CLIs (Codex, Claude Code) as a normal DSH LLM provider. It has three layers: a thin entry, a DSH version-adaptation middle layer, and pluggable backends. Sessions, tool cards, reasoning, stop and interject stay native to DSH; switching backends is one config field.

---

## 快速开始

1. 在 profile 里以本地链接装上插件（`pnpm install` 后重启 DSH）；
2. 在 profile 的 patch 里挂一行后端（`backend: codex | claude-code | antigravity`）；
3. 打开 **设置 → 插件**，在对应后端的页里勾模型、填路径/端点/key；
4. 会话模型选择器里选模型即可。

> **上下文目录怎么给**：CLI 的工作目录 = 会话的**工作区**（workspace）。把大纲、设定集、原稿放在工作区里，模型就能用工具自己读；工作区之外的目录，用 antigravity 后端的 `antigravityAddDirs`（; 分隔）映射成 `agy --add-dir` 挂进来。Codex / Claude Code 同理，只是它们本来就在工作区里跑。

安装方式见下方「安装」，完整配置见「配置」。

> 下方「安装 / 配置 / 后端实现 / 版本适配 / 工具映射 / 设置界面 / 新增后端」都收在可折叠框里，点标题展开。

## 目录

- [快速开始](#快速开始)
- [安装](#安装)
- [配置](#配置)
- [为什么需要它](#为什么需要它)
- [三层架构与数据流](#三层架构与数据流)
- [功能一览](#功能一览)
- [后端实现细节](#后端实现细节codex--claude-code--antigravity)
- [DSH 版本适配层](#dsh-版本适配层)
- [工具事件映射与字段级兼容](#工具事件映射与字段级兼容)
- [设置界面](#设置界面)
- [新增一个后端](#新增一个后端)
- [已知限制](#已知限制)
- [许可证](#许可证)

<details>
<summary><b>安装（profile 写法 / Windows 说明）</b></summary>

## 安装

以本地链接方式装进一个 DSH profile（示例：`~/.dsh/profiles/web/package.json`）：

```jsonc
{
  "dependencies": {
    "dsh-codex-llm": "link:/path/to/DSH-HarnessTransfer"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-codex-llm"]
    }
  }
}
```

然后在 profile 目录执行依赖安装（`pnpm install`），重启 DSH，刷新 Web 页面。

> 包名保持 `dsh-codex-llm`（DSH bundle 入口名），仓库名为 **DSH-HarnessTransfer**。

</details>

<details>
<summary><b>配置（config 全表 / 优先级 / Windows 路径）</b></summary>

## 配置

插件条目 config：

```yaml
- id: dsh-codex-llm
  config:
    backend: codex                # codex | claude-code
    models: ''                    # 逗号分隔的可见模型；留空 = 后端目录全部
    codexBin: ''                  # codex 路径；留空 = DSH_CODEX_BIN → 插件 bin → PATH
    claudeBin: ''                 # claude 路径；留空 = PATH
    approvalPolicy: never         # codex：never | on-request | untrusted
    sandboxMode: workspace-write  # codex：read-only | workspace-write | danger-full-access
```

| 设置 | 说明 |
|---|---|
| `backend` | 选择后端；切换后需重启插件（接口返回 `restartRequired: true`） |
| `models` | 只显示这些模型；留空显示后端报告的全部模型 |
| `codexBin` / `claudeBin` | 钉住 CLI 版本时填绝对路径 |
| `approvalPolicy` | Codex 审批策略；`on-request` 的请求目前由适配器自动拒绝 |
| `sandboxMode` | Codex 沙箱范围；Claude Code 侧映射为权限模式（见[后端](#claude-code)） |

**优先级**：`~/.dsh/storages/codex-llm-settings.json`（设置页写入）覆盖上面的条目 config。

**Windows 说明**：npm 安装的 CLI 是 `<name>.cmd` 垫片，`spawn()` 不能直接执行，插件会解析垫片取出真实的 `.exe`／`.js`（解析不了时退回 `cmd.exe /c`），所以 `codexBin` / `claudeBin` 留空也能自动找到。`HOME` 在 Windows 上未定义，插件统一用 `os.homedir()`（即 `USERPROFILE`）：设置文件落在 `%USERPROFILE%\.dsh\storages\codex-llm-settings.json`，trace 落在同目录的 `codex-llm-trace.log`（可用 `DSH_CODEX_LLM_TRACE` 覆盖）。

</details>

<details>
<summary><b>为什么需要它</b></summary>

## 为什么需要它

DSH 本身支持任意 LLM provider；而 Codex / Claude Code 这类智能体 CLI 自带沙箱、工具执行、会话线程和审批策略。直接把它们当“子智能体”用，会得到另一个 UI、另一套历史、另一套工具卡。

DSH-HarnessTransfer 把 CLI 放在 **LLM 传输层**：DSH 仍然拥有会话与渲染，CLI 只负责推理与工具执行，执行结果再翻译回 DSH 的工具卡。这样：

- 用 DSH 的界面、历史、模型选择器、停止/插队；
- 用 Codex / Claude Code 的模型、沙箱和工具能力；
- 换后端只是配置项，不牵动 DSH。

</details>

<details>
<summary><b>三层架构与数据流</b></summary>

## 三层架构

```
DSH host
└─ index.mjs               入口层：读配置/设置 → 选后端 → 注册 provider、影子工具、接口
   └─ lib/dsh-adapter.mjs  DSH 适配中间层：版本探测、能力表、模型元数据归一、流式块消毒/降级
      └─ lib/backends/     后端层：codex / claude-code / 你的后端，只产出事件
```

| 文件 | 职责 |
|---|---|
| `index.mjs` | 薄入口：Config、设置存储、后端选择、注册与路由（不含任何 CLI 协议细节） |
| `lib/dsh-adapter.mjs` | **DSH 版本适配层**：`detectDshVersion`、`dshCapabilities`、`normalizeModelInfo`、chunk sanitize |
| `lib/framework.mjs` | 后端契约 `defineBackend` 与与 DSH 无关的通用工具 |
| `lib/backends/codex.mjs` | Codex 后端：app-server 协议、线程、流式切分、工具映射、字段归一 |
| `lib/backends/claude-code.mjs` | Claude Code 后端：`claude -p --output-format stream-json` |

一次回合的数据流：

```
DSH step
  → dsh-adapter 选择后端
  → backend 启动/续跑 CLI 回合，产出事件（文本、推理、已执行工具、结束）
  → dsh-adapter 按当前 DSH 能力消毒/降级
  → DSH 渲染文本块、推理块、工具卡
  → 影子工具按 callId 回放 CLI 已执行的结果（不重复执行）
  → 工具结果回到 DSH → 继续下一 step
```

</details>

<details>
<summary><b>功能一览</b></summary>

## 功能一览

- **标准 DSH 会话**：普通对话、历史、模型选择器、工具卡。
- **可插拔后端**：`backend: codex | claude-code`，切换只需改一个字段。
- **DSH 版本适配**：探测当前 DSH 版本；未知/旧版本自动降级（推理→文本、未知块→文本、未知结束原因→stop）。
- **工具翻译**：Codex 的命令、文件改动、联网搜索、MCP/动态工具、计划、图片查看/生成都会变成 DSH 工具卡（见[映射表](#工具事件映射)）。
- **字段级兼容**：`command`/`cmd`、`query`/`q`、`tool`/`name`、snake_case 类型名等别名统一归一，缺字段不抛错。
- **停止**：`turn/interrupt` 同时带 `threadId` + `turnId`，真正中断 CLI 回合。
- **插队**：DSH 的插队消息在下一个 step 进入；适配器会中断旧的 CLI 回合并用新提示开启新回合，不会丢消息。
- **思考等级**：模型元数据带 `supportedReasoningEfforts`，输入框可直接选 low/medium/high/xhigh 等档位，`turn/start` 透传 `effort`。
- **辅助请求隔离**：会话标题生成等带 `purpose` 的请求走独立 ephemeral 线程，不会抢占主回合。

</details>

<details>
<summary><b>后端实现细节（Codex / Claude Code / Antigravity）</b></summary>

## 后端

### Codex

- 通过 `codex app-server --stdio` 握手，`thread/start`（cwd 取会话工作区）、`turn/start`（可带 `effort`）；
- 监听 `item/*` 与 `turn/*` 通知，把消息、推理、命令、文件改动、搜索、MCP 工具、计划、图片翻译成 DSH 块；
- 工具执行由 Codex 在自己的沙箱内完成，DSH 只渲染工具卡（按 `callId` 回放捕获结果）；
- 图片：消息里的 `image` 块通过附件服务（`ctx.get('attachments').readImage`）取字节，作为 `image` 输入项随 `turn/start` 一起发送（data URL）；
- `turn/interrupt` 需要 `threadId` + `turnId`，适配器从 `turn/start` 响应和 `turn/started` 通知里捕获。

### Antigravity

- Runs `agy -p <prompt> --output-format stream-json` per step; parses `init` / `step_update` / `result` NDJSON;
- Resumes with `--conversation <conversation_id>`;
- Tool steps (`step_update.step_type=tool`, `tool_info{name, parameters, output}`) render through the `agy_tool` card;
- Two auth modes:
  - **Google 登录**（默认）：`~/.gemini/antigravity-cli/settings.json` 不设 `modelProvider`，用 `agy` 自己的账号，需要账号有 Antigravity 资格；
  - **Gemini API key**：`settings.json` 写 `{"modelProvider":"gemini"}`，插件把 `antigravityGeminiKey` → `GEMINI_API_KEY`、`antigravityGeminiBaseUrl` → `GOOGLE_GEMINI_BASE_URL` 注入子进程。端点可以是任何 **Gemini 协议兼容** 中转（例如 momo 的 `https://momoapi.asia`），这条不依赖 Google 登录，也没有账号资格问题；
- 模型：`agy models` 会把同一模型的思考档拆成 `xxx-low/medium/high/xhigh`；插件按基础名聚合为一个模型，`reasoning.efforts` 暴露档位，选档时映射回带后缀的 id；
- 权限：`approvalPolicy: never` → `--dangerously-skip-permissions`；`sandboxMode` 非 `danger-full-access` → `--sandbox`；
- 子进程：结束即 SIGTERM 清理、10 分钟硬超时、**90 秒无任何输出**则直接报错（上游/中转无响应时不会静默挂住）；
- 若 Google（或自定义端点）需要经代理才能访问，设置 `antigravityProxy`（如 `http://127.0.0.1:18080`）让 `agy` 走该出口。

### Claude Code

- 每个回合运行 `claude -p <prompt> --output-format stream-json --verbose`，cwd 取会话工作区（与 Codex 一致），拿不到时回落到用户主目录；
- 从 `system/init` 捕获 `session_id`，下一回合用 `--resume` 续接；
- `assistant` 的文本/思考/工具调用、`user` 的 `tool_result` 翻译为 DSH 文本块、推理块与 `cli_tool` 工具卡；
- **工具边界切 step**：CLI 自己执行工具，等结果就绪后再发工具卡（`cli_tool` 回放真实输出），下一次 `stream()` 继续读同一个进程，而不是重开回合；
- **插队与停止**：新提示到达时先给旧进程 `SIGTERM`，`interrupt` 只中止当前回合；
- **辅助请求隔离**：带 `purpose` 的请求（会话标题、摘要）用一次性进程，不复用 `--resume`、不建会话状态，并要求「不要用工具」；
- **思考与用量**：`thinking` 块映射为 DSH 推理块；每步上报一次 `usage`；
- 图片：消息里有图片时改用 `--input-format stream-json`，把「文本 + base64 图片」作为一条 user 消息写进 stdin（位置参数 `-p` 无法表达图片）；
- 权限跟随 `sandboxMode`：`danger-full-access` → `--dangerously-skip-permissions`，`workspace-write` → `--permission-mode acceptEdits`，`read-only` → `--permission-mode plan`。print 模式没有人能回答审批弹窗，不显式指定时 CLI 会把每次工具调用都记成「用户拒绝」，后端会退化成只能聊天。

</details>

<details>
<summary><b>DSH 版本适配层</b></summary>

## DSH 版本适配层

`lib/dsh-adapter.mjs` 只做“让后端产出适配当前 DSH”：

1. **版本探测**：读取已安装 DSH 的 `package.json`（多路径兜底）；读不到按未知版本处理；
2. **能力表**：`reasoning`、`blockTypes`、`finishKinds`、`modelMetadata.context`；
3. **降级**：推理块→文本块、未知块类型→`text`、未知结束原因→`stop`、未知版本不转发 `usage`；
4. **模型元数据归一**：补齐 `provider`/`id`/`name`，按能力决定是否附 `reasoning`/`context`；
5. **收尾保护**：流结束时自动补齐未闭合的 `block-end`。

接口 `GET /api/codex-llm/<backend>/compat`（`<backend>` = `codex` / `claude-code`）返回：

```json
{ "backend": "codex", "pending": false,
  "dsh": { "version": "0.2.2-rc.5", "capabilities": { "reasoning": true, "context": true } },
  "table": [{ "area": "命令执行", "supported": ["command", "cmd"], "unsupported": ["argv"] }] }
```

</details>

<details>
<summary><b>工具事件映射与字段级兼容</b></summary>

## 工具事件映射

| Codex item / 通知 | DSH 呈现 |
|---|---|
| `agentMessage` / `item/agentMessage/delta` | 文本块 |
| `item/reasoning/*TextDelta` | 推理块 |
| `commandExecution` | `codex_shell` 工具卡（命令、cwd、输出、退出码） |
| `fileChange` | `codex_apply_patch` 工具卡（diff） |
| `webSearch` | `codex_web_search` 工具卡（查询、结果） |
| `mcpToolCall` / `dynamicToolCall` / `collabAgentToolCall` / `subAgentActivity` | `codex_tool` 工具卡（工具名、server、参数、结果） |
| `plan` / `turn/plan/updated` | `codex_plan` 工具卡 |
| `imageView` / `imageGeneration` | `codex_image` 工具卡（路径/提示词/状态） |

内部事件（`sleep`、review mode、compaction 等）不渲染。

## 字段级兼容

| 语义 | 接受的别名 |
|---|---|
| 命令 | `command`/`cmd`、`cwd`/`workdir`、`aggregatedOutput`/`output`/`stdout`、`exitCode`/`exit_code` |
| 网页搜索 | `query`/`q`、`results`/`items`/`sources` |
| 工具调用 | `tool`/`name`、`server`/`serverName`/`namespace`/`pluginId`、`arguments`/`args`/`input`、`result`/`output`/`content`/`contentItems`/`error`、`status`/`success` |
| 计划 | `plan`/`steps`（`step`/`text`/`title`、`status`/`state`），或 `explanation`/`text`/`summary` |
| 图片 | `path`/`savedPath`/`file`/`url`、`revisedPrompt`/`prompt` |
| 推理 | 方法名含 `reasoning` 且含 `delta`；文本取 `delta`/`text`/`summaryText` |
| item 类型 | camelCase ↔ snake_case 等价（`web_search`/`webSearch` 等） |

设置页的「字段兼容」区块会列出每类的 `✓ 已兼容 / ✗ 尚未兼容`。

</details>

<details>
<summary><b>设置界面（截图）</b></summary>

## 设置界面

同一个插件可以挂两个实例（`backend: codex` 与 `backend: claude-code`），每个实例在 **插件** 里拥有自己的一页：

- **Codex 后端** / **Claude Code 后端** 两页并列，互不影响；
- 每页顶部显示该后端的第三方 provider（地址与默认模型，来自 `~/.codex/config.toml` 或 `~/.claude/settings.json`，只读）；
- 勾选列表控制哪些模型出现在选择器里，模型条目带上下文窗口与思考档位；
- 「额外模型 id」可填目录外的模型（原样透传给 CLI）；
- 审批策略 / 沙箱模式 / CLI 路径；Claude Code 的审批与沙箱会映射成 `--permission-mode`（见[后端](#claude-code)）；
- 保存后对下一次新建回合生效；两页各自持久化（`~/.dsh/storages/codex-llm-settings.json` 的 `backends.<backend>`）。

| 模型设置 | 兼容性 |
|---|---|
| ![模型设置](docs/settings-models.png) | ![兼容性](docs/settings-compat.png) |

</details>

<details>
<summary><b>新增一个后端</b></summary>

## 新增一个后端

1. 新建 `lib/backends/<name>.mjs`：

```js
export const myBackend = {
  id: 'my-cli',
  label: 'My CLI',
  listModels({ settings }) { return [{ id: 'my-model', name: 'My Model' }] },
  async *stream(options, { ctx, settings }) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
  interrupt(sessionId) {},
  compat() { return [{ area: '事件', supported: ['text'], unsupported: [] }] },
}
```

2. 在 `index.mjs` 的后端选择分支里注册；
3. 配置 `backend: my-cli`。

后端只产出 DSH 形状的事件；版本差异由中间层兜底，后端不 import DSH 内部模块。

</details>

## 已知限制

- **工具映射**覆盖上表列出的 Codex item；其他内部事件不渲染。
- **Claude Code** 拿不到 CLI 的模型目录（使用内置默认列表 + provider `/v1/models`）；工具结果在 CLI 未回传时工具卡显示 `(no captured result for: …)`。
- **后端切换**需要重启插件。
- 审批请求（`on-request`）目前由适配器自动拒绝，尚未映射成 DSH 审批卡。
- 客户端 UI 文案暂未接入客户端 locale 服务。

## 许可证

[LICENSE](LICENSE)（MIT）
