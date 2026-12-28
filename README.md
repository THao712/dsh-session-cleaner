# 会话清理 / Session Cleanup

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A lightweight DeepSeek Harness plugin for permanently deleting archived conversations — just like deleting a chat on the web. Delete individual archived chats directly from the sidebar `...` menu, batch-clean them in **Settings → Session cleanup**, or clean historical orphan residuals and rebuildable image caches. Compatible with Harness `0.4.0+` (`reserveDeletion`, `workspace/session-stop` / `workspace/session-deleted`, `remote:desktopFiles.open`, `settings.section.icon`, and `side`-session cascade) while remaining backward-compatible with older releases. Both entry points share one Host cleanup engine that thoroughly removes Harness-internal data (Session logs, descendant subagents and side conversations, projection checkpoints, rewind snapshots, clean Harness Git worktrees & temporary `dsh-*` branches, exclusive attachments, spilled tool output, and archive bookkeeping) while **leaving every workspace deliverable (code, PDFs, documents, main `.git` history, and folders) completely untouched**.

一个精简的 DeepSeek Harness 插件：支持在侧边栏已归档对话的 **「…」菜单** 快捷删除、在 **设置 → 会话清理** 批量删除，以及按需清理历史孤儿残留与可重建图片缓存；已完整适配 Harness **`0.4.0+`**（接入官方 `reserveDeletion` 删除锁、`workspace/session-stop` / `workspace/session-deleted` 事件、`remote:desktopFiles.open`、`settings.section.icon` 与 `side` 子会话级联，并向下兼容旧版），所有入口共用同一套清理引擎，彻底清除对话自身数据与运行期 Git/快照痕迹，**绝不触碰工作区内的代码、PDF、文档与主仓库 `.git` 等任何产出**。

## 删除范围与产出保护

对每个被删除的已归档会话，插件会彻底清理：

1. **会话日志与派生子树**：`<DSH_HOME>/sessions/<项目目录>/<会话ID>/`（在 Harness `0.4.0+` 优先通过 `sessionPersistence.reserveDeletion(id)` 执行原子重命名、释放写锁并同步清理内存缓存 `coldLogMemo` / `listedHeaders`；旧版直接移除目录及空项目目录），并自动级联清理该对话派生的全部 `origin === 'subagent'` 与 `origin === 'side'` 子孙会话（不级联用户手动分叉的独立对话）。
2. **投影检查点**：`<DSH_HOME>/storages/session_projcache/sessions/<会话ID>.json` 及 `.json.bak.*` 备份文件，并同步移除 `session_projcache` 存储域内存缓存。
3. **`dsh-rewind-plugin` 回退快照**：同步移除主会话及子代理对应的 `<DSH_HOME>/rewind-snapshots/<会话ID>/` 快照备份目录。
4. **Harness Git Worktree 与临时分支**：清理该对话自己创建的（`owned: true`）且未被其他存活会话/分叉引用的 Harness 工作树（`<repo>/.agents/worktrees/<name>` 检出及其 `.git` 指针、`.git/worktrees/<name>` 管理登记与已合并/无新增提交的 `dsh-*` 分支；池目录清空时连带移除空 `.agents/worktrees` 与自动 `.gitignore`）。含未提交/未跟踪改动的工作树或未合并分支默认保留，需在确认弹窗显式勾选才会强制移除。
5. **仅被该对话树引用的附件**：`<DSH_HOME>/attachments/v1/{objects,file-objects,files}/...`。删除前会扫描其余所有会话（包含已加载会话的实时事件），仅被当前被删主对话及其子代理引用的附件会一并清除；仍被其他会话引用的附件自动保留，其余会话日志不可读时保守保留。
6. **会话的工具输出溢出目录**：`spillStore.root` 与系统临时目录 `dsh-spill-*` 下以 `session-<sha256(id)[0..12]>` 命名的目录。
7. **工作区与归档记账 + 生命周期事件 + 搜索索引**：删除前若可用会派发 `workspace/session-stop` 通知后台任务（Jobs/定时任务/受管子代理）停止；若会话仍处于已打开但空闲状态，会自动通过 `agentLoop` 生命周期卸载内存中的会话与 Agent 并串行清理 `session_projcache` 的 `detach` 写入，使侧边栏**立即移除无需重启**；随后从工作区 `sessionIds`、归档集合与置顶集合中移除，派发 `workspace/session-deleted` 并后台触发搜索索引对账。仅当卸载不可用或失败时，才回退写入 `<DSH_HOME>/session-cleaner-pending.json` 并在下次启动自动收尾，避免产生“未分组”幽灵。

### 孤儿残留与可重建缓存维护（仅设置页）

在 **设置 → 会话清理** 底部的维护卡片中，可按需手动扫描并勾选清理 7 类非工作区残留：

- **孤儿子代理会话**：父对话已被删除但仍残留在磁盘的子代理日志、检查点、溢出目录、回退快照与独占附件；
- **孤儿投影检查点**（`session_projcache`）与 **孤儿回退快照**（`rewind-snapshots`）；
- **未被引用的孤儿附件**（全量核验无任何现有会话引用）；
- **图片请求缩放缓存**（`<DSH_HOME>/cache/attachments/request-images/`，删后按需自动重建）；
- **过期 Harness 临时目录**（系统临时目录中超过 24 小时未活跃的 `dsh-spill-*` / `dsh-workspace-changes-*` / `dsh-subprocess-*` / `dsh-acl-skill-*`，自动跳过当前活跃 `spillStore.root`）；
- **旧版 v1 插件遗留日志**（`session-cleaner-journal.json` 及历史目录）。

**绝不删除的内容：**

- 本插件在代码层面完全隔离用户工作区文件，**绝不会扫描或删除工作区中的代码源码、PDF、图表、`conversations/` 产出，以及主仓库的 `.git/` 历史目录**。

## 安全模型

- **仅处理已归档会话**：主对话或其任意子孙子代理仍在运行（`status === 'running'`）时拒绝删除；已打开但空闲的会话会在删前自动卸载并立即完成记账（若运行时无法卸载，则回退延迟到下次启动自动收尾）。
- **Host 权威校验**：浏览器只提交会话 ID、可选的 `forceDirtyWorktrees` 开关或维护分类与单次确认指令，不提交任何文件路径；所有待删除路径均由 Host 按白名单规则推导，并校验 `isSafeSessionId`、目录归属与 symlink/Junction 祖先。
- **Worktree 安全护栏**：严格校验 `repositoryRoot`、`git rev-parse --show-toplevel`、非主检出登记与 `.agents/worktrees` 池边界；共享 worktree、锁定 worktree、继承自父分叉（`owned: false`）的 worktree 以及主分支 `main`/`master` 均受到保护；脏 worktree 与未合并分支默认保留，需显式二次勾选才会清理。
- **持久化后端能力检测**：优先读取 `sessionPersistence.kind` 与 `capabilities().delete`；当后端（如 Harness `0.4.0` 当前版本的 SQLite 存储 `.segments/sessions.sqlite`）声明 `delete: false` 时安全拒绝并给出只读提示，避免半删。一旦未来后端支持 `capabilities().delete === true` 与 `reserveDeletion`，即可原生兼容。
- **严格删除顺序**：先校验日志目录（区分 `ENOENT` 缺失与 `EACCES`/`EPERM`/I/O 不可读）并先删主对话再删子代理；主对话失败时跳过子代理并保护其全部关联资源；批量部分失败时存活会话引用的附件、溢出目录、快照与工作树均自动保留。
- **一次性确认 token**：`prepare` 与 `scan-orphans` 均签发短期单次 `confirmToken`，绑定会话/子代理/检查点/附件/溢出/快照/工作树或分类快照指纹；执行时在跨进程锁（`<DSH_HOME>/session-cleaner.lock`）内复核，任何变更立即失效拦截。
- **延迟收尾防误删**：下次启动执行 `finalizePending()` 前会先核查日志是否重新出现；若日志存在，则取消延迟收尾，保护恢复或新建的日志。

## 安装

从 GitHub 安装：

```text
dsh plugin --profile <profile> add https://github.com/THao712/dsh-session-cleaner.git
```

包名是 `dsh-session-cleaner-thao712`。本地开发时，将仓库绝对路径作为 bundle 安装后完全重启 Harness 并刷新页面，打开 **设置 → 会话清理** 即可使用。

## 使用

### 快捷删除（侧边栏日常使用）

1. 在左侧会话列表中，**仅对灰色（已归档）对话**的「…」菜单（或右键菜单）显示红色的 **永久删除会话** 选项；未归档对话不显示该快捷入口，避免误删活跃对话。
2. 点击 **永久删除会话**，在原生弹窗中核对预计释放空间、子代理/快照/干净工作树明细以及产出保留提示；若存在未提交改动的工作树或未合并分支，默认保留，需要时可显式勾选强删，再点击 **确认永久删除**。
3. 删除完成后侧边栏实时更新并弹出完成提示，清理效果与设置页完全一致。

### 批量删除与残留维护（设置 → 会话清理）

1. 在 **设置 → 会话清理** 中查看全部已归档会话（含子代理关联体积），支持按 **大小**（默认，从大到小）或 **时间** 排序，以及按标题、ID 或工作区搜索；点击 **刷新** 时会显示实时进度条并保留当前列表不闪白。
2. 如需删前确认产出位置，可点击会话右侧的 **文件夹图标** 直接打开工作区目录。
3. **单条 / 批量删除**：点击单行 **删除** 或勾选最多 200 个会话后点击 **删除所选**，确认（含可选脏工作树勾选）后执行。
4. **残留与缓存维护**：在页面下方点击 **扫描残留**（会通过实时进度条展示各扫描阶段、百分比与计数），按分类核对可释放空间并勾选执行维护清理。

## 接口与实现

- Host：[index.js](index.js) + [lib/worktrees.js](lib/worktrees.js) 注册 `POST /dsh-session-cleaner/api`（声明 `auth: 'required'`，兼容新版 `peer` / `connection.admit()` 与旧版 `connection.requestRejection()` 鉴权），提供 5 个操作：
  - `list`：列出已归档会话（含派生子代理数量与体积，排除待收尾项；SQLite 后端返回 `unsupportedBackend: 'sqlite'`）。支持传入 `stream: true` 以 NDJSON（`application/x-ndjson`）实时流式推送进度事件。
  - `prepare`：级联子代理并计算日志、检查点、回退快照、Worktree/分支、独占附件与溢出目录摘要，签发短期单次 `confirmToken`。
  - `delete`：在进程内队列与跨进程清理锁内复核指纹并执行删除（支持可选 `forceDirtyWorktrees: true`）。
  - `scan-orphans`：只读扫描 7 类孤儿残留与可重建缓存，签发分类确认 `confirmToken`。支持传入 `stream: true` 以 NDJSON 实时流式推送各扫描阶段进度与计数。
  - `clean-orphans`：核对所选分类指纹并在清理锁内执行精准维护清理。
- Client：[client.js](client.js) 顶层仅依赖 `['slots', 'locale', 'sessions']`，按需通过可选 `ctx.inject` 适配 Harness `0.4.0` 的 `remote:desktopFiles.open`（旧版回退 `remote.session.openWorkspacePath`），并同时注册：
  - `settings.section` + `settings.section.icon`（id `session-cleaner`）：带专属垃圾桶导航图标的批量清理设置页与孤儿维护卡片；
  - `contextMenus`（`target: 'session'`、`order: 650`、`afterContent: true`、`danger: true`）+ `contextMenu.icon` + `shell.overlay`：侧边栏已归档对话的「…」快捷删除入口与懒加载 `@deepseek-ai/dsh-client-ui-primitives` 原生确认弹窗。

## 已知边界

- 不会自动级联删除用户手动分叉的独立会话（`origin !== 'subagent'`）；它们拥有独立对话记录，需先归档再删除。
- `cache/attachments/request-images` 为共享派生缩放缓存，不在删除单条对话时清空，可在设置页底部的“孤儿残留与可重建缓存”中按需一键清理。
- 未满 24 小时的进程临时目录与当前活跃的 `spillStore.root` 不会被清理。
- 若启用了 Harness 可选的 SQLite 持久化后端（`.segments/sessions.sqlite`），插件会安全拦截并提示不支持，不会执行半删。
- 若其他进程正占用日志文件、worktree 或附件，Windows 可能拒绝删除；失败项会显示在结果提示中，解除占用后重试即可。

## 测试

```text
npm test
```

回归测试（[test/cleanup.test.mjs](test/cleanup.test.mjs)）覆盖：确认 token 单次使用与并发防重放、**工作区代码/PDF/对话目录 100% 保留**、子代理子树级联清理与用户分叉/运行中子代理保护、检查点与 `rewind-snapshots` 清理、真实 Git 仓库 clean/dirty/unmerged/shared/inherited Worktree 与空池清理、共享附件（持久化与 live 会话）保护、不可读会话保守策略、`scan-orphans` / `clean-orphans` 7 类维护清理、SQLite 持久化后端安全拦截、已打开会话延迟收尾与重启完成/日志重现取消、symlink 拦截、跨进程锁与 HTTP 鉴权守卫。

## 开发资料

- [MEMORY.md](MEMORY.md)：v2.x 精简架构决策与验证基线。
- [OPTIMIZATION_PLAN.md](OPTIMIZATION_PLAN.md)：真实环境验收项与验证命令。

## License

MIT © 2026 THao712
