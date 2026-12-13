# 会话回退 · Session Rewind

一键回退 PI-Desktop 会话对话，可选同时恢复工作区文件。
One-click rewind for PI-Desktop conversations, with optional workspace file restore.

## 功能 · Features

**中文**

- 列出当前会话的用户消息回合；回退会删除所选消息及其后的全部对话。
- 可选每轮自动快照：发出新用户消息前先为工作区拍快照，回合卡片显示快照徽章。
- 回退时勾选「恢复文件」：把快照内文件复制回工作区，并删除该轮 AI 新建的文件。
- 快照最多保留 30 份；单文件 4MB、单次快照总量 300MB 上限；快照只保存在插件私有数据目录内。
- 界面跟随应用语言（中/英），支持深色模式。

**English**

- Lists the user turns of the current session; rewind deletes the selected message and everything after it.
- Optional per-turn auto-snapshot: the workspace is snapshotted before each new user message; turn cards show a snapshot badge.
- Rewind with "restore files": snapshot files are copied back and files the AI created in that turn are removed.
- Snapshots are pruned to the latest 30; 4MB per file, 300MB per snapshot; stored only in the plugin's private data directory.
- Bilingual UI (Chinese / English) that follows the app language, dark mode supported.

## 权限说明 · Permissions

**中文**

- `session.observe` / `session.read.all` / `session.delete.all`：读取会话消息，并在你确认后截断对话。
- `ui.panel`：显示回退面板。

**English**

- `session.observe` / `session.read.all` / `session.delete.all`: read session messages and truncate the conversation only after you confirm.
- `ui.panel`: show the rewind panel.

## 源码 · Source

- 中文仓库：[codetest1files/local-session-rewind](https://github.com/codetest1files/local-session-rewind)（tag `v0.1.1`）
- 插件中心：[local.session-rewind @ plugins.aiuo.net](https://plugins.aiuo.net)
- English source: same repo and tag above.