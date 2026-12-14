# Changelog

## 0.5.9 — 2026-12-14

### Fixed

- `codex-direct` 的模型目录把 `contextWindow` 一律写死 `200_000`，而网关 `/v1/models` 实际会报每个模型的真实窗口（`gpt-6.2-sol-azure` = `max_input_tokens: 1050000`，`gpt-6.1-sol` 同）。少报 5.25 倍会让 DSH 的 compaction 阈值（`thresholdRatio 0.6 × 窗口` = 120,000）低于一个会话的固定开销（工具 schema ≈88K + `AGENTS.md`/技能目录注入 ≈27K ≈ 115K）：压缩完仍是 115K 固定开销 + 32K 保留尾 = 147K，**已经高过阈值**，于是每步都重新触发压缩，摘要逐轮变大（3,024 → 12,654 字符），直到压缩直接报 `summary is not smaller than the shadowed content`。
  实测一个会话 80 分钟里跑了 **142 次压缩、纯压缩耗时 67.6 分钟**（占 85%），其中 39 次失败。
  现在改为读网关上报的 `max_input_tokens`，取不到才回退 `200_000`。同一会话的阈值从 120,000 抬到 630,000，压缩后余量从 +4,536 变成 +514,536，死循环消失。
  **重启 DSH 后生效**（插件模块在启动时加载）。

## 0.5.8 — 2026-12-12

### Changed

- 默认模型列表里的 `gpt-6.2-astra` 换成 `gpt-6.3-astra`（momo OpenAI 分组已上架，实测 2.8s 正常返回）；`docs/CODEX-direct.md` 的示例同步更新。

## 0.5.7 — 2026-12-10

### Added

- `docs/CODEX-direct.md`：codex-direct 的完整方案文档——与 Codex CLI 0.169.0 的抓包对照、字段/事件映射、缓存与成本、思考档位、配置、复测步骤、排错表、已知限制。
- `scripts/cap-proxy.py`：可复用的抓包代理（记录 body+headers、流式转发上游），文档里的复测流程直接引用它。

### Changed

- `codex-direct` 的请求补上 Codex CLI 一直在发的两个字段：`reasoning.summary: "auto"`（思考摘要以 `reasoning-delta` 流回 DSH，实测可见）与 `include: ["reasoning.encrypted_content"]`（`store:false` 下保持思考链路可续）。

## 0.5.6 — 2026-12-09

### Added

- `docs/AGY-momo.md`：让 Antigravity CLI（agy）只走 momoapi Gemini 中转的完整配置与使用文档——为什么不能用 Google 账号（token 过期 + 账号 ineligible + 直连 Google 后端超时）、三步配置、模型名与 `--effort` 强度、工具执行、结构化输出、DSH 侧两条路线、验证清单与排错表。
- `scripts/agy-momo.sh`：包装脚本，自动加载 `keys.env`、校验 `GEMINI_API_KEY`、并在 `settings.json` 被重置时写回 `{"modelProvider":"gemini"}`，然后 `exec agy "$@"`。

## 0.5.5 — 2026-12-06

### Changed

- 思考强度档位补齐到上游真实支持的全集（逐档实测）：
  - `codex-direct`：`none, minimal, low, medium, high, xhigh, max`（7 档）
  - `claude-direct`：`low, medium, high, xhigh, max`（5 档）
  - `gemini-direct`：`low, medium, high, xhigh, max`（5 档）
- `claude-direct` 的 `effortOf` 之前只放行 low/medium/high，选了 xhigh/max 会被静默降成 medium；现在按全集透传，`minimal` 仍降级为 `low`（Claude 没有 minimal）。

### Known limits

- `ultra` **不是任何一家支持的档位**：OpenAI `/v1/responses` 明确 400（支持 `none, minimal, low, medium, high, xhigh, max`），Claude `/v1/messages` 也 400（支持 `low, medium, high, xhigh, max`），Gemini 对 `ultra` 只回 503 无可用账号、而 `max`/`xhigh` 正常 200。最高档统一是 `max`。

## 0.5.4 — 2026-12-06

### Fixed

- 三家直连的模型目录都不声明 `reasoning`（DSH 的「思考强度」选择器只认这个字段），所以模型菜单里一直没有强度选项。现在 `codex-direct` / `gemini-direct` / `claude-direct` 都返回
  `reasoning: { efforts: [low, medium, high], defaultEffort: 'medium' }`，DSH 会在模型菜单里显示强度档位，并把选中的 `reasoningEffort` 透传给各家的原生字段：
  - `codex-direct` → `body.reasoning.effort`
  - `claude-direct` → `body.output_config.effort`
  - `gemini-direct` → `body.generationConfig.thinkingConfig.thinkingLevel`
- 三档都实测过上游接受（OpenAI `/v1/responses` 与 Gemini `:streamGenerateContent` 均 200，Claude 之前已验证 `medium`）。

## 0.5.3 — 2026-12-05

### Fixed

- 三个直连后端都忽略了 `GenerateOptions.system`（DSH 的一次性调用方——标题生成这类——走这个槽位，agent loop 走的是 messages 里的 system 消息）。现在 `claude-direct` 把它塞进顶层 `system`，`gemini-direct` 并进 `systemInstruction`，`codex-direct` 前置一条 developer item。

### Verified

- 真实 Claude Pro 分组（0.75x）跑通两轮工具循环：turn 1 出 `bash {"command":"echo hello-claude-loop"}` → 本地执行 → turn 2 正确回答。
- prompt cache 在中转上有效（前缀 6975 tokens）：冷启动写 6975，第二、三轮读 **6138** + 写 837，命中率约 88%。

## 0.5.2 — 2026-12-05

### Fixed

- 设置页保存后不生效：`createDshAdapter` 之前把 settings 快照按值捕获，`index.mjs` 保存时换成新对象，adapter 仍拿旧对象。现在 adapter 接收 getter（`settings: () => currentSettings`），改完设置**下一回合即生效**，不用重启 DSH。
- `resolveSettings` 泛化：descriptor 里声明的字段（含新增的 `claudeDirectThinking` / `claudeDirectEffort`）自动合并，不再需要手改白名单。

### Changed

- momo 三把 key 按分组分开用（之前三个后端共用 Gemini 分组的那把，导致 Claude/GPT 全部 `model_not_found`）：`claude-direct` → Claude Pro 分组（0.75x），`codex-direct` → OpenAI 分组，`gemini-direct` → Gemini 分组（0.6x）。
- 默认模型列表按各分组实际可用的 id 更新：OpenAI `gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra`（`gpt-6.2-terra` 该分组没有），Claude `claude-opus-5-5,claude-sonnet-5-5,claude-fable-5-2,claude-haiku-5-5`。

## 0.5.1 — 2026-12-05

### Changed

- `claude-direct` 现在按 **Claude Code CLI 2.1.335 的真实抓包**对齐，不再只照 API 文档写：`POST /v1/messages?beta=true`、`authorization: Bearer`、完整 `anthropic-beta` 列表、`max_tokens 128000`、`thinking {type:adaptive,display:omitted}`、`output_config.effort`、`context_management.clear_thinking`、`metadata.user_id`（device_id/account_uuid/session_id）。
- 缓存断点布局改成与 CLI 一致：稳定 system 块都打 `cache_control: ephemeral`，**取消** per-tool 断点（system 断点已覆盖 tools+system 前缀），最新用户轮末块一个断点。
- 新增设置项 `claudeDirectThinking`（adaptive/off）与 `claudeDirectEffort`（low/medium/high），默认值等于 CLI。
- usage 现在额外上报 `cacheWriteTokens`（`cache_creation_input_tokens`）。

### Added

- `docs/PROTOCOL-claude.md`：抓包方法、CLI 请求形状逐项对照、有意保留的差异、三层验证方式。
- 解析器验证：本地 mock SSE 回放 thinking/text/tool_use/usage，确认 `input_json_delta` 两段拼装、cache 读/写 token、`finish{tool-calls}` 均正确。

## 0.5.0 — 2026-12-05

### Added

- `gemini-direct`: native Gemini API (`/v1beta/models/<id>:streamGenerateContent`) with `functionDeclarations`. Reassembles momo's fragmented `functionCall` parts (first part carries the name, later parts carry `{arguments: "<fragment>"}`) into one tool call. Verified end-to-end: DSH `bash` tool executed and returned its output.
- `claude-direct`: Anthropic Messages API (`POST /v1/messages`, SSE) with prompt-cache breakpoints (`cache_control: ephemeral`) on system, tools and the latest user turn; streams text, thinking and tool_use deltas, reports cache read/write tokens. Untested against momo: its Claude models currently return 404.

### Changed

- Three families, three native protocols, CLI backends stay as opt-in fallbacks: OpenAI → `codex-direct` (Responses), Gemini → `gemini-direct`, Claude → `claude-direct`.

## 0.4.11 — 2026-12-05

### Added

- `codex-direct` bypass backend: speaks the OpenAI Responses protocol directly with Codex-shaped requests (developer messages as input items, function tools, `prompt_cache_key`, `store: false`, `reasoning.effort`) instead of spawning the Codex CLI. Streams text/reasoning/function-call deltas and reports usage including cached tokens. Opt-in via `backend: codex-direct`; mount it as its own row.

### Known limits

- Tool execution through this bypass is unverified against momo: its Responses→Gemini translation emits function calls named `tool` with wrapped arguments (the Codex CLI hits the same upstream bug), and momo currently returns 404 for `gpt-6.2-*`. Text turns work.

## 0.4.10 — 2026-12-05

### Fixed

- Every model now carries `context.contextWindow` (200k fallback when the CLI catalog omits it). DSH refuses a model switch with `MODEL_SWITCH_COMPACTION_FAILED` when compaction cannot read a context capacity, which hit provider-only Codex models such as `codex/gpt-6.2-sol`.

## 0.4.9 — 2026-12-05

### Fixed

- The "no output" watchdog no longer kills long thinking turns: any CLI event (including `init`) counts as activity, the window is 120 s, and the turn's real error is surfaced instead of a generic "Antigravity CLI 没有返回内容". A novel-rewrite turn that needed ~2 minutes before its first token used to be aborted at 90 s.

## 0.4.8 — 2026-12-05

### Fixed

- Antigravity models now carry `context.contextWindow` and `inputModalities`: a DSH that reads model context for compaction drops models without it, which kept the Antigravity group out of the picker even though `listModels` returned them.
- The persisted catalog is rebuilt through `groupCatalog` on load, so metadata changes apply immediately instead of serving stale cached entries.

## 0.4.7 — 2026-12-05

### Fixed

- Antigravity model catalog is now cache-first: the catalog is persisted to `~/.dsh/storages/antigravity-models.json`, warmed on mount and refreshed in the background. `listModels` answers in milliseconds instead of blocking on `agy models` (2–4 s cold), which made DSH's model-directory build drop the provider so its models never showed up in the picker.
- Every `listModels` call is traced with provider id, model count and duration (`codex-llm-trace.log`), making provider-registration problems observable.

## 0.4.6 — 2026-12-05

### Added

- `antigravityAddDirs` (antigravity): semicolon-separated extra folders, passed to `agy` as `--add-dir`. Together with the session workspace (now the CLI cwd) this is how a project's outline/settings folders reach the model.
- Config schema now declares `antigravityGeminiKey`, `antigravityGeminiBaseUrl` and `antigravityAddDirs` so they can be set from the profile instead of only the settings file.

### Docs

- README explains how context folders are provided (session workspace + `antigravityAddDirs`).

## 0.4.5 — 2026-12-05

### Fixed

- Antigravity prompt selection: the backend used to pick the last user-role message that was not a known notice, so `agent-instructions` (AGENTS.md) or other injected context could be sent as the prompt and the model answered "I have no task instructions". It now prefers the real `user`/`user-question-reply` message and only falls back to unknown kinds when no real prompt exists.
- Antigravity now spawns `agy` in the session workspace (`ctx.sessions.get(sessionId).header.cwd`), so file-reading and shell tools operate on the project instead of the DSH process directory.

## 0.4.4 — 2026-12-05

### Docs

- README is now short at the top (quick start + TOC); install, config, backends, version adaptation, tool mapping, settings and "add a backend" live in collapsible `<details>` blocks.
- Refreshed `docs/settings-models.png` and `docs/settings-compat.png` for the per-backend tabbed settings card.

## 0.4.3 — 2026-12-05

### Docs

- README's Antigravity section now reflects the actual implementation: two auth modes (Google sign-in or Gemini API key with a compatible relay via `antigravityGeminiKey` / `antigravityGeminiBaseUrl`), base-model grouping with `reasoning.efforts`, `agy_tool` cards, approval/sandbox flag mapping, process cleanup and the 90-second no-output watchdog.
- `cordis.patch.yml` declares the two Gemini endpoint defaults as well.

## 0.4.2 — 2026-12-04

### Fixed

- Antigravity runs now fail fast when the upstream never answers: if `agy` produces no output for 90 seconds the turn ends with a clear error instead of staying silent until the 10-minute hard timeout.

## 0.4.1 — 2026-12-03

### Docs

- `docs/ADDING_A_HARNESS.md`: the contract for adding a new harness — backend module, descriptor, entry wiring, profile mount, verification checklist and the hard rules (unique provider/tool ids, one model per entry with `reasoning.efforts`, never hide CLI capabilities, child-process safety).

## 0.4.0 — 2026-12-03

### Added

- Backend registry (`lib/registry.mjs`): every backend ships a `descriptor` (label, copy, settings fields, option lists). Mounts register themselves; `GET /api/codex-llm/backends` lists what is mounted and `GET /api/codex-llm/<backend>/settings` returns the descriptor.
- The settings card is now rendered entirely from those descriptors: tabs and form fields come from the registry, and the settings POST accepts any key declared by the descriptor.

### Changed

- Adding a harness now means: implement the backend + export `descriptor`, then mount it. No UI or `SETTINGS_KEYS` edits.

## 0.3.6 — 2026-12-03

### Changed

- The settings card is now one page per harness: Codex / Claude Code / Antigravity appear as tabs, only the selected backend renders, and backends without a mounted settings route are hidden. This replaces the three stacked sections and keeps each harness's fields independent.

## 0.3.5 — 2026-12-03

### Added

- Antigravity settings now expose approval policy and sandbox mode: `never` passes `--dangerously-skip-permissions`, and anything other than full access passes `--sandbox` to `agy`.

## 0.3.4 — 2026-12-03

### Added

- Antigravity settings card: the plugin settings page now renders an `Antigravity 后端` section with the Gemini endpoint (`GOOGLE_GEMINI_BASE_URL`), Gemini API key (`GEMINI_API_KEY`), the optional egress proxy, and the `agy` binary path. Locale metadata mentions all three backends.

## 0.3.3 — 2026-12-03

### Changed

- Antigravity models are grouped by base model with a reasoning ladder: `agy models` reports `gemini-4-neon-low|medium|high|xhigh`, but the model picker now shows one `gemini-4-neon` entry whose effort selector maps back to those suffixed ids. The catalog is cached for 60 s so `listModels` and `stream` agree.

## 0.3.2 — 2026-12-03

### Added

- Antigravity can run against a custom Gemini API endpoint: `antigravityGeminiKey` (exported as `GEMINI_API_KEY`) and `antigravityGeminiBaseUrl` (exported as `GOOGLE_GEMINI_BASE_URL`), used together with `modelProvider: "gemini"` in the CLI settings. This lets the CLI use Gemini-compatible relays.

### Fixed

- Kill the `agy` child when the step stream finishes and add a 10-minute hard timeout, so a finished run cannot leave orphan processes behind.

## 0.3.1 — 2026-12-03

### Fixed

- Antigravity mount no longer collides with the Claude Code instance: its shadow tool is `agy_tool` instead of `cli_tool`.
- Antigravity is selectable through the per-backend settings architecture (`backendId` routing) and receives `antigravityBin` / `antigravityProxy` from the per-backend settings slice.

## 0.3.0 — 2026-12-03

### Added

- **Antigravity backend** (`backend: antigravity`) driving Google's `agy` CLI in headless stream-json mode: `init` / `step_update` / `result` parsing, `--conversation` resume, `--effort` mapping, tool steps rendered through `cli_tool`.
- `antigravityBin` and `antigravityProxy` settings; the proxy lets `agy` egress through a VPN-bound local proxy when direct Google access is blocked.

### Known limitations

- Antigravity requires an account eligible for the Antigravity program; an ineligible account fails at run time with the CLI's eligibility error.

## 0.2.16 — 2026-12-03

### Fixed

- **0.2.15 引入的回归：每个回合都被判成「历史有洞」，线程/续接被反复丢弃，导致切模型或插话后对话接不上。** 空洞检测把「所有 user 角色消息」当成回合数，而 DSH 每轮会插入 2~4 条注入（time-context、session-reference、model-selection…），于是几乎每轮都被判成跳了 2~3 轮，codex 线程与 claude 的 `--resume` 被连续丢掉。现在只统计**真实提问**（白名单来源），并且复用缓存时同步更新计数。
- **空洞判据放宽到「同轮或下一轮」**：重试、同轮重发不再被误判为空洞；只有真正跨了多轮（中间由别的后端服务过）才新开会话。
- **claude 秒退空回合自动重试一次**：CLI 偶尔在无输出时立刻退出（观测到 `exit=null` 且零事件），此前会留下空气泡；现在若无文本也无工具卡则重跑一次，并在需要时丢弃失效的 `--resume`。

### Evidence

`session-124696e3` 12-03 17:24:51 / 17:25:47 / 17:27:39 三次 `thread has a hole`（cached 51→105→108→110），其中后两次是注入导致误判；修复后同一会话多轮测试连续命中同一线程（`cached` 正常 +1）。

## 0.2.15 — 2026-12-02

### Fixed

- **CLI 失败不再被吞成「空答复」。** `result` 事件带 `is_error` 时现在上报为可见错误；子进程非零退出且没产出任何 assistant 文本时，把退出码与 stderr 尾部作为错误显示（此前只写进日志）。失效的 `--resume`、未知参数、鉴权失败等都会以「Claude Code 调用失败：…」呈现，而不是一个空气泡。
- **提问来源白名单补齐 DSH 的真实 kind。** `user-question-reply`、`retry`、`schedule`、`webhook` 视为真实提问；`working-directory`、`tool-registry`、`action-cards`、`ptc-mode`、`plan-mode`、`goal`、`cordis-host-runner`、`agent-message`、`team-message`、`user-approval` 视为通知。此前「回答提问卡」与「重试」会被丢弃，回发上一条旧提问。
- **interrupt 语义对齐 codex**：主动停止的回合以 `finish{aborted}` 收尾，不再和「模型返回空」不可区分。
- **续接缓存带回合序号**：`--resume` 只在相邻回合之间使用；若中间几轮被其它后端服务（历史空洞），自动丢弃缓存并新开会话，不再自信地续一段缺了历史的对话。codex 的 thread 复用同样做该校验。

### Added

- trace 记录 claude 进程退出码、是否产出过文本、stderr 尾部，便于下次定位空答复。

## 0.2.14 — 2026-12-02

### Fixed

- **codex 的思考内容看不到。** 网关把推理摘要放在 `item/completed` 的 `summary` 里一次性给出（有的模型才流式发增量），而后端只处理 reasoning 的**增量**事件，完成项里的摘要被当成普通 item 丢掉。现在完成项也会回退读取 `summary`/`content`（增量已到达时不重复）。配合 `~/.codex/config.toml` 顶层 `model_reasoning_summary = "detailed"`（必须写在所有 `[table]` 之前，否则 codex 报 `unrecognized configuration setting` 并忽略），`gpt-6.2-sol-azure` 也能显示思考。

### Notes

- 该设置会让上游多返回一段推理摘要（少量额外 token），不需要时删掉该行即可恢复原行为。

## 0.2.13 — 2026-12-02

### Fixed

- **codex app-server 死掉时，进行中的回合会永久挂起。** 之前子进程退出只 reject 掉未完成的 JSON-RPC 请求，正在流式等待通知的回合收不到任何结束信号，`#pump` 会一直等下去——会话表现为「深度求索中」却永远不动（实测：插件热重载杀掉了 app-server，那个 turn 挂了 17 分钟）。现在 app-server 退出时会通知后端，把该实例所有在途回合以 `done` 收尾，回合在毫秒级结束而不是静默等待。
- 验证：启动一个 codex 回合后手动 `server.stop()`，回合在 7 ms 内以 `finish{stop}` 收尾（修复前会超时挂住）。

## 0.2.12 — 2026-12-02

### Fixed

- **切换模型后的第一步会答非所问。** 会话里切模型时，DSH 会追加一条 `source.kind = model-selection` 的 user 角色提示（「[model changed: …]」）。旧逻辑只排除 `time-context`/`runtime-context`/`skill-catalog`/`session-reference` 四种注入，于是把这条提示当成了用户提问，后端只把「[model changed: …]」发给新线程，模型只能回「可以继续。请告诉我接下来要处理什么。」。现在改为**白名单**取提问来源（`user`/`skill-invocation`/`agent-instructions`），并维护已知通知黑名单（含 `model-selection`、`compact-checkpoint`、`tool-jobs`、`subagent-settled`）；若遇到未知来源，仍回落到最后一条非通知消息，避免将来新增来源时丢提问。

### Added

- trace 里记录实际采用的 prompt 来源（codex `prompt source=…`、claude `promptSource=…`），方便定位同类问题。

## 0.2.11 — 2026-12-02

### Fixed

- **Codex 侧同构的空答复**：`continuation without an active turn -> finish` 与 0.2.10 修的 claude 分支是同一个问题——压缩检查点落在工具结果之前时，续读形态的那一步没有活回合，旧代码直接空结束。现在改为在既有 thread 上发一个续接 turn（复用线程，模型能看到自己的工具结果），不再空答复。实测：`interrupt` 掉回合后发续读请求返回 `CODEX_TOOL_OK`，正常续读仍返回 `LIVE_CODEX`。

## 0.2.10 — 2026-12-02

### Fixed

- **回合中途压缩会产出空回复。** 压缩检查点被插在「工具结果」之前，于是压缩后的下一步看起来像续读，但 CLI 回合其实已经跑完；后端因此返回空的 `finish{stop}`（65 ms、空 assistant 消息），DSH 随即结束回合，表现为「压缩后中断」。现在这种情况改为用 `--resume` 续跑同一 CLI 会话并发送续接提示，不再返回空内容。已用 `claude-haiku-5-5` 复现并验证：压缩后的那一步能正常回答并带上工具真实输出。

### Added

- Claude Code 后端补充 trace（prompt 长度、`purpose`、续读判定、live/队列状态、spawn/resume），写入同一个 `codex-llm-trace.log`。

## 0.2.9 — 2026-12-01

Claude Code 后端与 Codex 后端逐项对齐。审计出 5 处缺口，一次补齐：

### Fixed

- **工具结果回放**：工具边界改为「等结果就绪再发工具卡」，`cli_tool` 回放真实输出（此前多为 `(no captured result …)`）。
- **工具边界切 step**：回合状态改为按 session 保存的队列，第二次 `stream()` 续读同一进程，不再重开回合（此前 `pendingForSession` 是写入后无人读取的死代码）。
- **插队与停止**：新提示到达时先 `SIGTERM` 旧进程；`interrupt` 只中止当前回合。
- **辅助请求隔离**：带 `purpose` 的请求（会话标题、摘要）改为一次性进程，不复用 `--resume`、不建会话状态，并要求「不要用工具」（`--restricted` 会触发 CLI 安全模式导致 401，故不用它）。

### Added

- **思考块**：`assistant.thinking` → DSH `reasoning` 块（配合 `--effort`，思考过程可展开）。
- **用量上报**：Claude Code 每步上报一次 `usage`；Codex 侧解析 `thread/tokenUsage/updated` 并按总量增量上报，两侧 token 计量对齐。

## 0.2.8 — 2026-12-01

### Added

- **Images now reach Claude Code too.** Print mode has no image flag, so when a message carries image blocks the backend switches to `--input-format stream-json` and writes one user message containing the text plus each image as a base64 Anthropic content block on stdin. Verified against a solid-colour probe image (answered "Blue").

### Changed

- The "Claude Code is text-only" limitation is gone from the README; the image path is documented next to the other Claude Code traits.

## 0.2.7 — 2026-12-01

### Added

- **Images now reach Codex.** DSH content blocks carry an opaque attachment reference; the codex backend resolves each one through the durable attachment service (`ctx.get('attachments').readImage`) and appends it to `turn/start` as an `image` input item (data URL), so the model actually sees attached images instead of being told none were provided. Provider models also advertise `inputModalities: ['text','image']`.
- `inputModalities` is forwarded by the adapter alongside `description`/`reasoning`/`context`.

### Changed

- Claude Code remains text-only: its CLI exposes no image flag in print mode, so image blocks are dropped there (documented in the README).

## 0.2.6 — 2026-12-01

### Fixed

- **`MODEL_SWITCH_COMPACTION_FAILED` when switching into a codex model.** DSH's compaction policy reads `context.contextWindow` from the resolved model info and refuses the switch when it is absent. The adapter only forwarded `context` when its version probe reported a DSH new enough, and the probe fails in a packaged app (`DSH_INSTALL_DIR` points inside `app.asar`, unreadable in some contexts), so the field was silently dropped. `context` is now forwarded unconditionally (it is additive metadata), and the version probe also walks up from `process.argv[1]` to find the installed `@deepseek-ai/dsh/package.json`.
- Diagnostics: the trace log now records the detected DSH version and any allow-listed model ids that are missing from the backend catalog.

## 0.2.5 — 2026-12-01

### Fixed

- **The settings card is visible again.** The Plugins panel renders a bundle-level card with `renderSlot('plugins.bundle.config', …)` filtered by the package name, so the card must register on that slot with the bundle name as its key. 0.2.3 changed the key to `dsh-codex-llm:codex` and 0.2.4 moved the card to `settings.plugin.item` (which this DSH build does not declare), so the card disappeared both times. It is back on `plugins.bundle.config` with key `dsh-codex-llm`, and both backends render as independent sections inside that one card, each with its own save.

## 0.2.4 — 2026-12-01

### Fixed

- **The settings cards were never rendered.** They registered on the legacy `plugins.bundle.config` slot, while the Plugins section renders `settings.plugin.item` (the slot every configurable plugin uses). Both cards now register there and are reachable under **Settings → Plugins**.

### Changed

- The plugin detail page no longer falls back to the full README: `meta.detail` now points at a short `docs/DETAIL.md` / `docs/DETAIL.zh.md` that states where the model picker and the settings cards live and links to the GitHub repository. The description carries the usage summary instead.

## 0.2.3 — 2026-11-30

### Added

- **Claude Code reaches feature parity with Codex.** The DSH reasoning effort is forwarded as `--effort`; `sandboxMode` + `approvalPolicy` map onto `--dangerously-skip-permissions` / `--permission-mode`; the model catalog is discovered from the endpoint Claude Code itself is configured against (`~/.claude/settings.json` `env`), so gateway models show up with their real names, context window and reasoning efforts.
- **Codex discovery understands `http_headers`.** A provider that pins `Authorization = "Bearer …"` in `~/.codex/config.toml` (instead of `env_key`) now yields a provider catalog, and provider models carry their context window.
- **One settings page per backend instance** (`Codex 后端` / `Claude Code 后端`). Routes are namespaced per backend (`/api/codex-llm/<backend>/settings|models|compat`) and each page shows the effective third-party provider (base URL + default model, read-only).

### Changed

- The settings file is stored per backend: `{ backends: { codex: {…}, 'claude-code': {…} } }`. A legacy flat file is still honoured for the backend it declared.

## 0.2.2 — 2026-11-30

### Fixed

- **Windows: npm `.cmd` shims were unusable.** `spawn('codex')` failed with `ENOENT` and `spawn('claude.cmd')` with `EINVAL`, so every backend needed an absolute `.exe` path. `lib/platform.mjs` now resolves a shim to the program it forwards to (`.exe`, or `node <script>` for `.js`), with a `cmd.exe /c` fallback, and both backends use it.
- **Windows: `HOME` is unset**, so `HOME ?? '/tmp'` quietly resolved to `<current drive>:\tmp`. The settings file, the codex `config.toml` lookup, the trace log and the Claude Code working directory all landed in a directory that usually did not exist. They now derive from `os.homedir()` / `USERPROFILE` (`lib/platform.mjs` `homeDir`, `traceFile`), and `DSH_INSTALL_DIR` is used for DSH version detection.
- **Claude Code ran in the wrong directory.** Its turns always started in `HOME`/`\tmp`; they now use the DSH session workspace (`header.cwd`), the same source the codex backend uses.
- **Claude Code could not use tools at all.** `claude -p` has nobody to answer a permission prompt, so every tool call was recorded as `user-rejected` and the provider degraded to chat-only. The backend now passes a permission mode derived from `sandboxMode`.

### Changed

- The session-header backend badge renders for every backend (`Codex`, `Claude Code`) instead of hiding unless the provider was exactly `codex`; each backend gets its own colour.

## 0.2.1 — 2026-11-30

### Fixed

- **Host crash when the codex CLI is missing** ([#1](https://github.com/mobobo/DSH-HarnessTransfer/issues/1)): `spawn()` now always owns its `'error'` event, pending JSON-RPC requests are rejected on child error and exit, and the `initialize` handshake is bounded (20 s). Model listing degrades to an empty catalog and a turn reports `Codex 调用失败：…` instead of taking DSH down.

### Changed

- The app-server handshake now reports the plugin version read from `package.json` instead of a hard-coded string.

## 0.2.0 — 2026-11-30

### Added

- Pluggable backend framework: `backend: codex | claude-code`, switchable from config.
- DSH version-adaptation middle layer (`lib/dsh-adapter.mjs`): version detection, capability table, chunk sanitizing/degradation.
- Tool translation: commands, file changes, web search, MCP/dynamic/agent tools, plans, images, reasoning.
- Settings UI: model allow-list, extra model ids, approval/sandbox policy, CLI binary paths, live compatibility table.
- Locale metadata (`locale/en.json`, `locale/zh.json`) and an icon for the Plugin Manager.

### Changed

- The Codex implementation moved to `lib/backends/codex.mjs`; `index.mjs` is now a thin registration layer.

## 0.1.0 — 2026-11-27

- Initial Codex LLM provider for DSH.
