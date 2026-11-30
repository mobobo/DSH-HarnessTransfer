# DSH-HarnessTransmitter

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that turns **agent CLIs** — Codex, Claude Code, and future ones — into a standard DSH LLM provider, with a thin **DSH version-adaptation middle layer** so backend code never has to care about the installed DSH.

```
DSH host
└─ index.mjs               entry: config/settings → pick backend → register provider, tools, routes
   └─ lib/dsh-adapter.mjs  DSH adaptation layer: version detection, capability table, chunk sanitizing
      └─ lib/backends/     codex / claude-code / your backend
```

> Package id stays `dsh-codex-llm` (the DSH bundle entry), while the project/repo is named **DSH-HarnessTransmitter**.

## Features

- **Standard DSH sessions** — normal DSH chat, history, model picker and tools; the LLM seam is backed by a local agent CLI.
- **Pluggable backends** — switch with one config field: `backend: codex | claude-code`.
- **DSH version adaptation** — detects the installed DSH version and degrades safely on unknown/older releases (reasoning → text, unknown block types → text, unknown finish reasons → stop).
- **Tool translation** — Codex tool executions are rendered as first-class DSH tool cards:
  - `commandExecution` → `codex_shell`
  - `fileChange` → `codex_apply_patch`
  - `webSearch` → `codex_web_search`
  - `mcpToolCall` / `dynamicToolCall` / agent tools → `codex_tool`
  - `plan` → `codex_plan`
  - `imageView` / `imageGeneration` → `codex_image`
  - reasoning deltas → DSH reasoning blocks
- **Field-level compatibility** — every event is normalized through aliases (`command`/`cmd`, `query`/`q`, `tool`/`name`, snake_case item types, …), so minor protocol shifts between CLI releases degrade instead of throwing.
- **Stop / interject** — stop interrupts the in-flight agent turn (`turn/interrupt` with both ids); queued/interjected user messages resume the same turn instead of being dropped.
- **Settings UI** — model enable/disable list, extra model ids, sandbox/approval policy, binary paths, and a live compatibility table.

| Model settings | Compatibility table |
|---|---|
| ![models](docs/settings-models.png) | ![compat](docs/settings-compat.png) |

## Install

Link the plugin into a DSH profile (`~/.dsh/profiles/web/package.json`):

```jsonc
{
  "dependencies": {
    "dsh-codex-llm": "link:/path/to/DSH-HarnessTransmitter"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-codex-llm"]
    }
  }
}
```

Then restart DSH (`systemctl restart dsh-web` for a systemd install) and refresh the Web UI.

## Configure

```yaml
- id: dsh-codex-llm
  config:
    backend: codex        # codex | claude-code
    models: ''            # comma-separated allow-list; empty = every model the backend reports
    codexBin: ''          # codex binary; empty = DSH_CODEX_BIN → bundled → PATH
    claudeBin: ''         # claude binary; empty = PATH
    approvalPolicy: never # codex: never | on-request | untrusted
    sandboxMode: workspace-write # codex: read-only | workspace-write | danger-full-access
```

Settings written from the UI are stored in `~/.dsh/storages/codex-llm-settings.json` and take precedence over the profile config. Switching `backend` takes effect after the plugin restarts (`restartRequired: true` is reported).

### Codex

Uses `codex app-server --stdio`: `thread/start`, `turn/start` (with `effort`), notifications for agent messages, reasoning, commands, file changes, web search, MCP/dynamic tools, plans and images; `turn/interrupt` for stop.

### Claude Code

Runs `claude -p <prompt> --output-format stream-json --verbose` per turn, resumes with `--resume <session_id>`, maps `assistant`/`tool_use`/`tool_result` events into DSH chunks, and renders tools through the generic `cli_tool` card.

## Add a backend

1. Create `lib/backends/<name>.mjs` exporting an object:

```js
{
  id, label,
  listModels({ settings }) { /* → [{ id, name, description? }] */ },
  async *stream(options, { ctx, settings }) { /* → DSH StreamChunk-shaped events */ },
  interrupt?(sessionId),
  compat?() { /* → [{ area, supported, unsupported }] */ },
}
```

2. Register it in `index.mjs` (one branch in the backend selection).
3. Set `backend: <name>` in config.

Backends emit DSH-shaped chunks; the middle layer sanitizes them for the installed DSH version. No DSH internals are imported by backends.

## DSH compatibility

`lib/dsh-adapter.mjs` reads the installed DSH version, builds a capability table (`reasoning`, `blockTypes`, `finishKinds`, `modelMetadata.context`) and:

- downgrades reasoning blocks to text when the target DSH does not support them;
- downgrades unknown block types to `text` and unknown finish reasons to `stop`;
- drops `usage` chunks for unknown versions;
- normalizes model metadata (`provider` / `id` / `name`, optional `reasoning` / `context`);
- closes any block left open when a backend stream ends.

`GET /api/codex-llm/compat` returns `{ backend, pending, dsh: { version, capabilities }, table }`.

## Known limitations

- Tool *mapping* covers the Codex item types listed above; other internal items (sleep, review mode, compaction) are intentionally not rendered.
- Claude Code support is newer: it does not split steps at tool boundaries yet and has no model catalog from the CLI (static default list).
- Backend switching requires a plugin restart.

## License

MIT
