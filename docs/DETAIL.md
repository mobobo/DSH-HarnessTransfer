# Harness transfer (dsh-codex-llm)

Exposes the local `codex` / `claude` CLI as DSH model providers.

- Pick a model: model picker in the composer → the `Codex` or `Claude Code` group.
- Change settings: **Settings → Plugins**, cards **Codex backend** and **Claude Code backend** (visible models, CLI binary, approval and sandbox, third-party provider info).
- Full documentation, field-compatibility table and changelog: <https://github.com/mobobo/DSH-HarnessTransfer>

Requests go to the provider each CLI is configured for (`~/.codex/config.toml`, `~/.claude/settings.json`); disabling the plugin removes both model groups and their tool cards.
