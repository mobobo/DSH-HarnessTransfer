# Harness 转接（dsh-codex-llm）

把本地 `codex` / `claude` CLI 接成 DSH 的模型 provider。

- 选择模型：会话输入框的模型选择器 → `Codex` 或 `Claude Code` 分组。
- 改配置：**设置 → 插件** 里的「Codex 后端」「Claude Code 后端」两张卡片（可见模型、CLI 路径、审批与沙箱、第三方 provider 信息）。
- 完整文档、字段兼容表与更新日志：<https://github.com/mobobo/DSH-HarnessTransfer>

请求发往各自 CLI 配置文件（`~/.codex/config.toml`、`~/.claude/settings.json`）指定的服务商；停用插件会移除这两个模型分组与对应工具卡。
