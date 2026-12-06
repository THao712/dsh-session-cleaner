# 开发记忆：会话清理插件

最后更新：2026-12-06

当前版本：`2.0.0`（从 `1.10.0` 重构精简；GitHub `main` 提交 `ee2b8f6`）

本文件记录已确认的架构决策、精简边界与验证基线。下次修改前先读这里，再查看 `OPTIMIZATION_PLAN.md`。

## 项目定位（v2.0.0）

DeepSeek Harness 的轻量级会话清理插件，定位为**类网页端删除对话**：彻底清除已归档会话的 Harness 内部数据，**物理隔离用户工作区，100% 保留所有产出（代码、PDF、文档、`conversations/` 等）**。

## 2.0.0 精简决策（对比 1.10.0）

为了消除过度复杂化并彻底杜绝误删用户产出，2.0.0 做了以下架构裁剪：

- **彻底移除工作区文件删除**：删除 `workspaceFiles`、`scanCreated`、文件时间窗扫描、保护前缀黑名单与文件预览勾选列表；代码里不再存在任何删除工作区文件的逻辑。
- **彻底解耦 `session-archive`**：删除独立的“对话目录”管理面板、`folders`/`folders-delete` 接口、`conversations/index.json` 合并写和 `.index.lock` 锁协议、`project-path` 启发式目录猜测。
- **移除重型历史任务与恢复模式**：删除 `session-cleaner-journal.json`、`session-cleaner-journal-history/`、`recoveryMode` 及前端任务轮询；日志失败时会话仍保留在列表直接重试，记账失败/已打开会话沿用轻量 `pending` 启动收尾。
- **移除全局 `request-images` 缓存开关与 7 项范围复选框**：界面零配置，删除默认全清会话自身内部数据（日志、检查点、独占附件、溢出目录、记账）。
- **双入口统一引擎**：
  - **快捷删除**：通过 `ctx.inject(['contextMenus', 'workspaces'])` 注册 `target: 'session'` 的侧边栏「…」/右键菜单项（`order: 650`、`afterContent: true`、`danger: true`），**仅对 `archivedSessionIds` 中的灰色已归档会话显示**（未归档不显示，运行中禁用），配合 `shell.overlay` 原生确认弹窗与 `contextMenus.notify` Toast 反馈；
  - **批量删除**：设置页 `settings.section` 单页列表，支持单条行内确认与批量删除确认，行内保留简化版“打开工作区目录”图标（直接打开 `cwd` 或 `workspace.path`）；
  - 两侧共用完全一致的 `prepare` → `delete` Host 引擎，并同步 `pending` 状态与列表刷新。

## 不可破坏的安全约束

- **绝不触碰工作区文件与目录**：所有删除路径仅来自白名单推导（`<DSH_HOME>/sessions`、`<DSH_HOME>/storages/session_projcache/sessions`、`<DSH_HOME>/attachments/v1`、`spillStore.root` / `tmpdir()/dsh-spill-*`）。
- **Host 拥有唯一路径权威**：浏览器只提交会话 ID、单次 `confirmToken` 和 `confirmed: true`。
- **只处理已归档会话**：运行中（`agent.status === 'running'`）拒绝删除；已加载但空闲（`open`）可立即删文件，记账写入 `pending` 延后到下次启动收尾。
- **严格校验与防穿越**：`isSafeSessionId`、`assertOwnedSessionDirectory`、`hasSymlinkAncestor`、附件仅认 `sha256:<64hex>`、spill 仅认对应 `session-<sha256[0..12]>`。
- **删除顺序**：先定位并校验日志目录（仅 `ENOENT` 为缺失，`EACCES`/`EPERM`/I/O 为错误并保留检查点与归档记录），再删检查点与日志；日志全部确定后再更新记账并清理独占附件与溢出目录。批量部分失败时，存活会话引用的附件与溢出目录必须保留。
- **确认 token 防并发与防篡改**：`prepare` 生成短期单次 `confirmToken`，绑定会话 revision、日志清单摘要、检查点、附件与溢出目录；执行时加锁并重新推导核对。

## 跨进程清理锁

`<DSH_HOME>/session-cleaner.lock`，保护 `delete` 与启动 `finalizePending()`：

- 使用 `open(path, 'wx')` 写入 owner（`pid`/`token`/`startedAt`）；空/半成品锁在宽限期内返回 `cleanup-locked`。
- 仅在确认 PID 已退出（或同进程无活跃锁记录）时，先重命名隔离、核对 `dev/ino/size/mtime/birthtime` 和内容后再清理陈旧锁。
- 释放时核对 `token`，只移除自己的锁；同进程通过 `globalThis[Symbol.for('dsh.session-cleaner.active-locks')]` 识别活跃实例。

## Pending 延迟收尾

`<DSH_HOME>/session-cleaner-pending.json`（与 1.x 格式完全兼容）：

- 已加载但空闲的会话删完文件后写入 `pending`，或 `detach`/`unarchive`/`unpin` 失败时写入 `pending`。
- 启动时 `runStartupFinalization()` 获取清理锁后执行 `finalizePending()`：
  - 若会话仍打开或运行中，继续保留；
  - 若日志无法读取，保留下次重试；
  - 若日志重新出现，取消延迟收尾（不 detach/unarchive），保护恢复或新日志；
  - 确认日志仍缺失时执行 `detachSession` / `unarchiveSession` / `unpinSession`。

## API 概览（`POST /dsh-session-cleaner/api`）

- `list`：返回已归档会话列表（不含 `pending` 中项）、`pendingIds` 与总字节数。
- `prepare`：输入 `{ ids }`，拦截已 `pending` / 未归档 / 运行中会话，返回待删会话/附件/溢出目录摘要、统计与单次 `confirmToken`。
- `delete`：输入 `{ ids, confirmToken, confirmed: true }`，返回简洁清理报告。

## 验证基线

```text
npm test -> 23 项通过（1 个测试组 + 22 个子用例），0 失败，0 跳过
node --check index.js / client.js / test/cleanup.test.mjs -> 通过
npm pack --dry-run -> 13 个文件（dsh-session-cleaner-thao712@2.0.0）
git diff --check -> 通过
```

## 操作注意

- 本地开发仓库为 `D:\deepseek-chat-delete`，profile 中 `node_modules/dsh-session-cleaner-thao712` 为指向它的 Junction；改动后必须完全重启 Harness 才加载新 bundle。
- 测试夹具的 `archivedSessionIds` 保持动态 getter，`detachSession` 同步更新 `workspace.sessionIds`。
- v1.x 市场截图已移除（`docs/screenshots/` 与 `screenshots.json` 均不再随包分发）；v2.0.0 的侧边栏快捷删除和「设置 → 会话清理」页面需要在真实 Harness 中重新截取，之后再恢复 `screenshots.json`。
- 2.0.0 市场介绍更新 PR：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21462>；合并后由 nightly 构建刷新文案。
