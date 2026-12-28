# 开发记忆：会话清理插件

最后更新：2026-12-28

当前版本：`2.2.0`（在 `2.1.1` 基础上完整适配 DeepSeek Harness `0.4.0-rc.1`：接入 `reserveDeletion`、`workspace/session-stop` / `workspace/session-deleted`、`side` 子会话级联、`capabilities().delete` & `kind` 检测，修复 `remote.session` → `remote:desktopFiles.open` 破坏性变更，并注册 `settings.section.icon` 导航图标）

本文件记录已确认的架构决策、精简边界与验证基线。下次修改前先读这里，再查看 `OPTIMIZATION_PLAN.md`。

## 项目定位（v2.0.0）

DeepSeek Harness 的轻量级会话清理插件，定位为**类网页端删除对话**：彻底清除已归档会话的 Harness 内部数据，**物理隔离用户工作区，100% 保留所有产出（代码、PDF、文档、`conversations/` 等）**。

## 2.0.0 精简决策（对比 1.10.0）

为了消除过度复杂化并彻底杜绝误删用户产出，2.0.0 做了以下架构裁剪：

- **彻底移除工作区文件删除**：删除 `workspaceFiles`、`scanCreated`、文件时间窗扫描、保护前缀黑名单与文件预览勾选列表；代码里不再存在任何删除工作区文件的逻辑。
- **彻底解耦 `session-archive`**：删除独立的“对话目录”管理面板、`folders`/`folders-delete` 接口、`conversations/index.json` 合并写和 `.index.lock` 锁协议、`project-path` 启发式目录猜测。
- **移除重型历史任务与恢复模式**：删除 `session-cleaner-journal.json`、`session-cleaner-journal-history/`、`recoveryMode` 及前端任务轮询；日志失败时会话仍保留在列表直接重试，记账失败/已打开会话沿用轻量 `pending` 启动收尾。
- **移除全局 `request-images` 缓存开关与 7 项范围复选框**：界面零配置，删除默认全清会话自身内部数据（日志、检查点、独占附件、溢出目录、记账）。
- **双入口统一引擎 + 按需维护**：
  - **快捷删除**：通过 `ctx.inject(['contextMenus', 'workspaces'])` 注册 `target: 'session'` 的侧边栏「…」/右键菜单项（`order: 650`、`afterContent: true`、`danger: true`），**仅对 `archivedSessionIds` 中的灰色已归档会话显示**（未归档不显示，运行中禁用），配合 `shell.overlay` 原生确认弹窗与 `contextMenus.notify` Toast 反馈；
  - **批量删除**：设置页 `settings.section` 单页列表，支持单条行内确认与批量删除确认，行内保留简化版“打开工作区目录”图标（直接打开 `cwd` 或 `workspace.path`）；
  - **孤儿与可重建缓存维护**：仅在设置页提供独立卡片（`scan-orphans` / `clean-orphans`），按需扫描孤儿子代理、孤儿检查点、孤儿 rewind 快照、未引用孤儿附件、`request-images` 缩放缓存、超过 24 小时未活跃的 `dsh-*` 临时目录及旧版 v1 历史日志。
  - 两侧共用完全一致的 `prepare` → `delete` Host 引擎（含子代理级联、`rewind-snapshots` 与 Worktree 清理），并同步 `pending` 状态与列表刷新。

## 2.1.0 新增机制（彻底清零运行期痕迹）

- **子代理子树级联（`origin === 'subagent'`）**：按 `header.parentSession` 递归收集所有派生的 `subagent` 子孙会话；仅级联子代理，绝不误删用户手动分叉的独立对话；任意子代理处于 `running` 时拦截父删除，父会话日志失败时跳过子代理并保护全部关联资源。
- **Harness Worktree 与临时分支清理（[lib/worktrees.js](lib/worktrees.js)）**：读取日志中的 `plugin:worktree/created`（严格要求 `owned: true`、`seq >= inheritedEventCount`），校验 `repositoryRoot`、`.agents/worktrees` 池边界、symlink/Junction 与存活会话引用；干净工作树与已合并/0 提交 `dsh-*` 分支默认清理，并按需删除仅含 `*\n` `.gitignore` 的空池目录；脏工作树或未合并分支默认保留，需前端显式勾选 `forceDirtyWorktrees: true` 才会强删；**绝不触碰主仓库 `.git/`**。
- **回退快照清理**：删除主会话与子代理时同步移除 `<DSH_HOME>/rewind-snapshots/<sessionId>`（检验防穿越与 symlink）。
- **SQLite 持久化后端防呆**：检测到 `SqliteSessionPersistence` 或 `<sessions>/.segments/sessions.sqlite` 时，`list` 返回 `unsupportedBackend: 'sqlite'`，`prepare`/`scan-orphans`/`clean-orphans` 拒绝执行并返回 `409 sqlite-backend-unsupported`。

## 2.2.0 新增适配（DeepSeek Harness `0.4.0-rc.1`）

- **Client 远程命名空间迁移**：Cordis 4.3（`0.4.0`）将 `remote.session` 改为 `remote:session` 且将 `openWorkspacePath` 移至 `remote:desktopFiles`（`desktopFiles.open({ path }, signal)`）。顶层 `inject` 精简为 `['slots', 'locale', 'sessions']`，按需通过可选 `ctx.inject(['remote', 'remote:desktopFiles'])`（旧版回退 `['remote', 'remote.session']`）打开工作区目录；同时注册 `settings.section.icon`（`id: 'session-cleaner'`）。
- **Host 官方删除协议与生命周期事件**：通过 `persistenceCapabilities(ctx)` / `supportsNativeDeletion(ctx)` 检测 `sessionPersistence.capabilities().delete === true` 与 `reserveDeletion(id)`（并优先读取 `sessionPersistence.kind`）；删除前派发 `workspace/session-stop`（10s 超时保护），删除日志时优先调用 `reserveDeletion(id)` → `delete()` → `release()`（原子重命名清理并同步刷新 `coldLogMemo`/`listedHeaders`），记账完成后派发 `workspace/session-deleted`。若未来 SQLite 后端实现 `capabilities().delete === true` + `reserveDeletion`，自动无缝支持；`delete: false` 时安全拒绝并返回 `409`。
- **`side` 子会话级联**：与 `0.4.0` `collectDeletionSet` 对齐，`collectSubagentDescendants`、`hasLiveSubagentChain`、`buildOrphanScan` 同步级联 `origin === 'subagent' || origin === 'side'`（绝不级联用户手动分叉）。
- **`finalizePending` 兜底强化**：兼容 `0.3+/0.4+` 对缺失日志 ID 过滤 `workspace.sessionIds` 的行为，遍历各工作区调用幂等 `detachSession(id)` 并补一次 `forceDomainDelete: true` 检查点清理。

## 2.1.1 新增修复（归档后立即删除零残留）

- **根因**：`SessionController` 会话归档后不会卸载 `ctx.agents` / `ctx.sessions` 中的空闲实例，旧版看到 `isSessionOpen === true` 就跳过 `detachSession`/`unarchiveSession` 并写入 `session-cleaner-pending.json`，导致侧边栏显示灰色僵尸项直到重启。
- **删前干净卸载**：在 `resolveSessionDirectoryResult` 与前置 `logManifestHash` 校验通过且确认 `!isAgentRunning` 后，优先尝试显式 `dispose` 接口，否则通过 `ctx.reflect._getImpl()`（绕过 Cordis `getTraceable` 的 `ctx` 重绑）与 `ctx.get()`、`ctx[Symbol.for('cordis.root')]`、`ctx.registry` 扫描各 Fiber 的 `_disposables`（匹配 `Symbol.for('cordis.effect')` 标签 `agentLoop.lifecycle(<id>)`，兜底 `agentLoop.scope(<id>)`），禁止读取未注入的 `ctx.root`；在 10s 超时保护下执行完整有序 teardown，卸载成功且已不在 `ctx.sessions`/`ctx.agents` 中时立即完成 `detachSession`/`unarchiveSession`/`unpinSession`，无需重启。
- **规避 `session_projcache` `detach` 写入竞态**：`session/disposed` 会异步触发 `flushSoft('detach')` → `table.put(id, ...)`；因此已卸载会话调用 `removeProjectionCache(..., { forceDomainDelete: true })`（即使 `lstat` 暂时为 `ENOENT` 也先执行 `table.delete(id)` 串行排在 `put` 之后），并跳过卸载后的检查点字节数与日志清单哈希比对。
- **前后端提示与回退兼容**：`prepare` 条目新增 `willDefer`（仅在 `open && !canUnloadOpenSession` 时为 `true`），`client.js` 据此决定是否显示延迟收尾提示；无法卸载时仍无缝回退 `session-cleaner-pending.json`。

## 不可破坏的安全约束

- **绝不触碰工作区文件与目录**：所有删除路径仅来自白名单推导（`<DSH_HOME>/sessions`、`<DSH_HOME>/storages/session_projcache/sessions`、`<DSH_HOME>/attachments/v1`、`spillStore.root` / `tmpdir()/dsh-spill-*`）。
- **Host 拥有唯一路径权威**：浏览器只提交会话 ID、单次 `confirmToken` 和 `confirmed: true`。
- **只处理已归档会话**：运行中（`agent.status === 'running'`）拒绝删除；已加载但空闲（`open`）的会话优先在删前卸载并立即完成记账，卸载不可用或失败时写入 `pending` 延后到下次启动收尾。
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

- `list`：返回已归档会话列表（不含 `pending` 中项，附带派生子代理数量与体积）、`pendingIds` 与总字节数（SQLite 后端返回 `unsupportedBackend: 'sqlite'`）。传入 `stream: true` 时以 NDJSON（`application/x-ndjson`）实时流式推送进度事件（`progress` → `result`）。
- `prepare`：输入 `{ ids }`，级联子代理并拦截已 `pending` / 未归档 / 运行中会话（含运行中子代理），返回待删会话/子代理/附件/溢出目录/回退快照/Worktree 摘要、统计与单次 `confirmToken`。
- `delete`：输入 `{ ids, confirmToken, confirmed: true, forceDirtyWorktrees? }`，返回简洁清理报告。
- `scan-orphans`：扫描 7 类孤儿残留与可重建缓存，签发分类确认 `confirmToken`。传入 `stream: true` 时以 NDJSON 实时流式推送各阶段进度与附件/临时目录计数（`progress` → `result`）。
- `clean-orphans`：输入 `{ categories, confirmToken, confirmed: true }`，在清理锁内校验分类指纹并清理。

## 验证基线

```text
npm test -> 40 项通过（1 个测试组 + 39 个子用例），0 失败，0 跳过
node --check lib/worktrees.js / index.js / client.js / test/cleanup.test.mjs -> 通过
npm pack --dry-run -> 10 个文件（dsh-session-cleaner-thao712@2.2.0）
git diff --check -> 通过
```

## 操作注意

- 本地开发仓库为 `D:\deepseek-chat-delete`，profile 中 `node_modules/dsh-session-cleaner-thao712` 为指向它的 Junction；改动后必须完全重启 Harness 才加载新 bundle。
- Harness `0.2.2-rc.5+` 移除了 `ctx.connection.requestRejection()`，改为在 `webServer.register` 声明 `auth: 'required'` 并向 `handler(req, res, peer)` 传入已鉴权的 `peer`（或调用 `ctx.connection.admit()`）；Host 路由已兼容新版 `peer`/`admit()` 与旧版 `requestRejection()`，缺失鉴权上下文时 fail-closed 返回 `403`。
- 因为 `package.json` 设置了 `"immediately": true`，`client.js` 必须通过 `getPrimitives()` 按需懒加载 `@deepseek-ai/dsh-client-ui-primitives`（禁止顶层急切 `require`），确保原生 `Modal`、`Button` 与图标在启动第一阶段之后正常解析。
- 测试夹具的 `archivedSessionIds` 保持动态 getter，`detachSession` 同步更新 `workspace.sessionIds`。
- v1.x 市场截图已移除（`docs/screenshots/` 与 `screenshots.json` 均不再随包分发）；按用户决定，2.0.0 市场条目不再配截图，只保留文字介绍，不恢复 `screenshots.json`。
- 2.0.0 市场介绍更新 PR（<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21462>）已合并；2.1.0 同步提交新 PR 更新市场描述，同时发布 GitHub Release `v2.1.0` 供 `awesome-dsh-plugin` 每日 `updates.json` 探测同步。
