# 会话清理 / Session Cleanup

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A lightweight DeepSeek Harness plugin for permanently deleting archived conversations — just like deleting a chat on the web. Delete individual archived chats directly from the sidebar `...` menu, or batch-clean them in **Settings → Session cleanup**. Both entry points share the exact same Host cleanup engine: thoroughly removing Harness-internal conversation data (Session logs, projection checkpoints, exclusive attachments, spilled tool output, and archive bookkeeping) while **leaving every workspace deliverable (code, PDFs, documents, and folders) completely untouched**.

一个精简的 DeepSeek Harness 插件：支持在侧边栏已归档对话的 **「…」菜单** 快捷删除，以及在 **设置 → 会话清理** 中批量删除；两者共用同一套清理引擎，彻底清除对话自身数据与缓存，**绝不触碰工作区内的代码、PDF、文档等任何产出文件**。

## 删除范围与产出保护

对每个被删除的已归档会话，插件会彻底清理：

1. **会话日志**：`<DSH_HOME>/sessions/<项目目录>/<会话ID>/`（当前与历史格式日志及锁文件，删空后顺带移除空的项目目录）。
2. **投影检查点**：`<DSH_HOME>/storages/session_projcache/sessions/<会话ID>.json` 及 `.json.bak.*` 备份文件，并同步移除 `session_projcache` 存储域内存缓存。
3. **仅被所选会话引用的附件**：`<DSH_HOME>/attachments/v1/{objects,file-objects,files}/...`。删除前会扫描其余所有会话（包含已加载会话的实时事件），仍被其他会话引用的附件自动保留；若其余会话日志不可读，则保守保留。
4. **会话的工具输出溢出目录**：`spillStore.root` 与系统临时目录 `dsh-spill-*` 下以 `session-<sha256(id)[0..12]>` 命名的目录。
5. **工作区与归档记账**：从工作区 `sessionIds`、归档集合与置顶集合中移除；若会话仍被 Harness 加载但空闲（标记为“已打开”），文件会立即删除，归档记账写入 `<DSH_HOME>/session-cleaner-pending.json` 并在下次启动时自动收尾，不会产生“未分组”幽灵。
6. **搜索索引对账**：删除完成后后台异步触发一次搜索对账，清理派生索引残留。

**绝不删除的内容：**

- 本插件在代码层面完全隔离用户工作区，**不会扫描、也不会删除工作区中的任何文件或目录**（包括代码源码、PDF、图表、数据文件，以及 `conversations/` 目录中的产出）。

## 安全模型

- **仅处理已归档会话**：运行中（`ctx.agents.get(id)?.status === 'running'`）的会话禁止删除；已打开但空闲的会话可直接删除，记账延迟到下次启动自动收尾。
- **Host 权威校验**：浏览器只提交会话 ID 与确认指令，不提交任何文件路径；所有待删除路径均由 Host 按白名单规则推导，并校验 `isSafeSessionId`、目录归属与 symlink/Junction 祖先。
- **严格删除顺序**：先定位并校验日志目录（严格区分 `ENOENT` 缺失与 `EACCES`/`EPERM`/I/O 不可读），日志不可读时保留检查点与归档记录；批量删除中若有会话日志删除失败，该存活会话引用的附件与溢出目录自动保留。
- **一次性确认 token**：点击“删除”时由 Host 生成短期单次确认 token，绑定会话 revision、日志目录清单摘要、检查点、附件和溢出目录；确认前若数据发生变化则拒绝执行。
- **跨进程互斥锁**：在 `<DSH_HOME>/session-cleaner.lock` 上建立清理锁，防止多窗口或多进程并发踩踏；创建中的空锁不抢占，仅在确认原持有 PID 已退出后安全接管陈旧锁。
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
2. 点击 **永久删除会话**，在弹出的确认窗口核对预计释放空间与产出保留提示后点击 **确认永久删除**。
3. 删除完成后侧边栏实时更新并弹出完成提示，清理效果与设置页完全一致。

### 批量删除（设置 → 会话清理）

1. 在 **设置 → 会话清理** 中查看全部已归档会话，支持按 **大小**（默认，从大到小）或 **时间** 排序，以及按标题、ID 或工作区搜索。
2. 如需删前确认产出位置，可点击会话右侧的 **文件夹图标** 直接打开工作区目录。
3. **单条删除**：点击该行右侧的 **删除**，展开行内确认后点击 **确认永久删除**。
4. **批量删除**：勾选多个会话（单次最多 200 个），点击顶部工具栏 **删除所选**，确认后执行。

## 接口与实现

- Host：[index.js](index.js) 注册 `POST /dsh-session-cleaner/api`，使用 `connection.requestRejection()` 做同源与登录态校验，提供 3 个操作：
  - `list`：列出已归档会话（排除待收尾项）。
  - `prepare`：计算待删日志、检查点、独占附件与溢出目录摘要，签发短期单次 `confirmToken`。
  - `delete`：在进程内队列与跨进程清理锁内复核指纹并执行删除。
- Client：[client.js](client.js) 同时注册：
  - `settings.section`（id `session-cleaner`）：批量清理设置页；
  - `contextMenus`（`target: 'session'`、`order: 650`、`afterContent: true`、`danger: true`）+ `contextMenu.icon` + `shell.overlay`：侧边栏已归档对话的「…」快捷删除入口与原生确认弹窗，与设置页共用 `prepare` / `delete` 接口。

## 已知边界

- 不会自动级联删除未归档的子会话或分叉会话；它们有独立日志，需先归档再删除。
- 全局可重建的附件请求图缓存 `<DSH_HOME>/cache/attachments/request-images` 由所有会话共享，本插件不主动清空。
- 进程级临时目录（如 `dsh-workspace-changes-*`、`dsh-subprocess-*`）没有稳定会话归属，不自动清理。
- 若其他进程正占用日志文件或附件，Windows 可能拒绝删除；失败项会显示在结果提示中，解除占用后直接重试即可。

## 测试

```text
npm test
```

回归测试（[test/cleanup.test.mjs](test/cleanup.test.mjs)）覆盖：确认 token 单次使用与并发防重放、**工作区代码/PDF/对话目录 100% 保留**、检查点与备份/附件/溢出目录彻底删除、共享附件（持久化与 live 会话）保护、不可读会话保守策略、运行中/未归档/非法 ID 拦截、已打开会话延迟收尾与重启完成/日志重现取消、日志变更失效、`EACCES` 保留记账、批量部分失败保护、symlink 拦截、跨进程锁与 HTTP 鉴权守卫。

## 开发资料

- [MEMORY.md](MEMORY.md)：v2.0.0 精简架构决策与验证基线。
- [OPTIMIZATION_PLAN.md](OPTIMIZATION_PLAN.md)：真实环境验收项与验证命令。

## License

MIT © 2026 THao712
