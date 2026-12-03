# 接入一个新的 harness

这份文档是**规则**，不是建议：新增 Codex / Claude Code / Antigravity 之外的第 N 个 CLI 后端时，按这里的顺序做，UI 与设置存储会自动跟上。

## 分层

```
index.mjs                 入口：config.backend → 选 backend 实例 / provider id / 影子工具
lib/dsh-adapter.mjs       DSH 版本中间层：能力表、字段归一化、chunk 降级
lib/backends/<id>.mjs     后端实现：listModels / stream / compat + descriptor
lib/registry.mjs          容器：registerMount / listMounts，驱动设置页与 backends 路由
client.js                 设置页：只读 descriptor，不含任何后端专属字段
```

后端的“个性”只有两处：**backend 模块**（协议实现）和 **descriptor**（配置字段与文案）。其余都不该出现按后端的 `if`。

## 五步接入

### 1. 写后端模块

```js
// lib/backends/mycli.mjs
export const myBackend = {
  id: 'mycli',
  /** DSH 模型目录；每个模型一条，思考强度放 reasoning 里。 */
  async listModels({ settings }) {
    return [{ id: 'my-model', name: 'My Model', reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' } }]
  },
  /** 流式产出 DSH 的 StreamChunk。 */
  async *stream(request, { settings }) {
    // yield block-start / text-delta / tool-call-delta / usage / finish
  },
  /** 可选：字段兼容表（设置页展示 ✓/✗）。 */
  compat() { return [] },
  /** 可选：影子工具；名字必须全局唯一。 */
  tools: {},
  /** 可选：卸载时清理子进程。 */
  dispose() {},
}
```

### 2. 声明 descriptor

```js
export const descriptor = {
  id: 'mycli',
  label: 'MyCLI',
  subtitle: '一句话说明这个后端什么时候用。',
  catalogHint: '模型目录说明。',
  extraHint: '额外模型 id 说明。',
  savedHint: '已保存，对下一次新回合生效。',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'mycliBin', kind: 'text', label: 'mycli 可执行文件', placeholder: '留空 = PATH', hint: '钉版本时填绝对路径。' },
    { key: 'mycliApiKey', kind: 'password', label: 'API Key', hint: '只保存在本机设置文件。' },
    { key: 'approvalPolicy', kind: 'select', label: '审批策略', options: [
      { value: 'never', label: 'never（从不询问）' },
      { value: 'on-request', label: 'on-request（需要时请求）' },
    ] },
  ],
}
```

字段 `kind` 只有四类：`models`（模型勾选器）、`text`、`password`、`select`。新增字段不需要改客户端。

### 3. 入口注册

`index.mjs` 里做三件事：

```js
import { myBackend, descriptor as myDescriptor } from './lib/backends/mycli.mjs'

// a) backend 选择
const backendId = ['codex', 'claude-code', 'antigravity', 'mycli'].includes(requestedBackend)
  ? requestedBackend : 'codex'

// b) provider / 工具 / 实例
if (backendId === 'mycli') { backend = myBackend; provider = 'mycli'; tools = makeMyTools() }

// c) descriptor + 设置字段
const descriptor = backendId === 'mycli' ? myDescriptor : ...
registerMount(descriptor)
```

同时把字段加进 `resolveSettings`（从 `file` / `config` 读），`SETTINGS_KEYS` 不再需要手工追加——POST 会接受 descriptor 声明的 key。Config schema 里补对应字段，供 profile 直接配置。

### 4. profile 挂载

```yaml
- insert:
    - id: dsh-codex-llm-mycli
      name: dsh-codex-llm
      config:
        backend: mycli
        mycliBin: ''
```

### 5. 重启并验证

```bash
curl -s http://127.0.0.1:3080/api/codex-llm/backends          # 应包含 mycli
curl -s http://127.0.0.1:3080/api/codex-llm/mycli/settings    # 应返回 descriptor
curl -s http://127.0.0.1:3080/api/codex-llm/mycli/models      # 200 + 模型数量正确
```

再跑一轮对话，确认文本、工具卡、停止都正常；重启日志里没有 `codex-llm` 相关报错。

## 硬规则

| 规则 | 原因 |
|---|---|
| provider id 唯一 | 模型选择器按 provider 分组，重名会串 |
| 影子工具名唯一（如 `codex_shell` / `cli_tool` / `agy_tool`） | DSH 的工具名全局唯一，多 mount 会冲突 |
| 每个模型一条，思考强度用 `reasoning.efforts` | 避免模型 × 档位爆炸；effort 在 stream 内映射到 CLI 的 flag/后缀 |
| settings 只读 descriptor 声明的 key | 设置页、POST 校验、文档保持同源 |
| 子进程必须监听 `error`、结束时清理、设超时 | `spawn` 无监听会杀掉整个 DSH 宿主 |
| CLI 有能力就映射，不隐藏 | 隐藏字段会让用户以为不支持（不要再犯） |
| 环境变量映射写进字段 hint | 例如 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL` |

## 反例（别这样做）

- 在 `client.js` 里为后端写专属分支或字段表；
- 把模型按思考档拆成多条（`xxx-low` / `xxx-high`）；
- 为了“界面干净”隐藏 CLI 支持的配置项；
- 把端点、密钥硬编码进代码或文档；
- 只在 happy path 测一次就收工。
