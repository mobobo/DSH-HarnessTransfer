# Changelog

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
