/**
 * Session Cleanup — browser half.
 *
 * Provides two entry points that share the exact same Host deletion engine:
 * 1. Quick delete in the sidebar `...` / context menu — shown ONLY on archived
 *    (dimmed) Sessions, opening a native confirmation modal.
 * 2. Settings → Session cleanup — batch management with search, sort, and
 *    single/bulk permanent deletion.
 *
 * Both paths remove only Harness-internal conversation data; workspace
 * deliverables (code, PDFs, documents) are never touched.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-cleaner-thao712',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    let cachedPrimitives = null
    function getPrimitives() {
      if (cachedPrimitives !== null) return cachedPrimitives
      try {
        cachedPrimitives = require('@deepseek-ai/dsh-client-ui-primitives')
      } catch {
        return null
      }
      return cachedPrimitives
    }

    const NS = 'session-cleaner'
    const ROUTE = '/dsh-session-cleaner/api'
    const SESSION_PAGE = 100
    const MAX_SESSIONS = 200

    const DICTIONARIES = {
      zh: {
        navLabel: '会话清理',
        title: '会话清理',
        intro: '彻底删除已归档对话的日志、检查点、独占附件与临时缓存；工作区内的代码、PDF 等所有产出文件均会原样保留。单个已归档对话也可直接在侧边栏「…」菜单中快捷删除。',
        menuDelete: '永久删除会话',
        quickDeleteTitle: '永久删除会话',
        quickPreparing: '正在核对对话日志与独占附件…',
        quickToastDone: '已永久删除“{title}”，释放 {bytes}。',
        quickToastDoneEmpty: '已永久删除“{title}”。',
        quickToastPending: '已删除“{title}”的文件（释放 {bytes}），归档记账将在下次启动自动收尾。',
        quickToastPartial: '删除“{title}”未完全完成：{message}',
        alreadyPending: '该会话的文件已删除，归档记录将在下次启动 Harness 时自动清除。',
        sqliteUnsupported: '当前 Harness 配置使用了 SQLite 会话存储（.segments/sessions.sqlite），暂不支持自动清理。',
        loading: '正在读取已归档会话…',
        loadFailed: '无法读取已归档会话：{message}',
        retry: '重试',
        refresh: '刷新',
        refreshing: '刷新中…',
        progress_list_check: '正在检查存储状态…',
        progress_list_sessions: '正在读取会话目录…',
        progress_list_titles: '正在读取会话标题…',
        progress_list_titles_count: '正在读取会话标题（共 {total} 个）…',
        progress_list_finalize: '正在整理会话列表…',
        progress_orphan_init: '正在读取会话与归档索引…',
        progress_orphan_subagents: '正在检查孤儿子代理…',
        progress_orphan_subagents_count: '正在检查孤儿子代理（{current}/{total}）…',
        progress_orphan_checkpoints: '正在扫描孤儿投影检查点…',
        progress_orphan_rewinds: '正在扫描孤儿回退快照…',
        progress_orphan_attachments: '正在核验附件引用…',
        progress_orphan_attachments_count: '正在核验附件引用（{current}/{total}）…',
        progress_orphan_requestImages: '正在统计图片请求缓存…',
        progress_orphan_tempDirs: '正在检查过期临时目录…',
        progress_orphan_tempDirs_count: '正在检查过期临时目录（{current}/{total}）…',
        progress_orphan_legacyJournals: '正在检查旧版历史日志…',
        progress_done: '完成',
        empty: '当前没有已归档的会话。',
        listTitle: '已归档会话',
        totalSize: '合计 {size}',
        searchPlaceholder: '搜索标题、ID 或工作区',
        noMatchingSessions: '没有匹配的会话。',
        sortSize: '按大小',
        sortTime: '按时间',
        sortSizeHint: '按会话日志大小从大到小排列。',
        sortTimeHint: '按会话创建时间从新到旧排列。',
        selectAll: '全选',
        clear: '清空',
        selected: '已选 {count} 个 · {size}',
        selectAllLimit: '单次最多选择 {max} 个会话，已选前 {count} 个。',
        maxSessions: '单次最多选择 {max} 个会话。',
        live: '运行中',
        opened: '已打开',
        missing: '日志缺失',
        subagentBadge: '含 {count} 个子代理',
        untitled: '未命名会话',
        messages: '{count} 条记录',
        noWorkspace: '未归入工作区',
        openFolder: '打开工作区目录',
        openFolderFailed: '无法打开目录：{message}',
        noFolderPath: '该会话没有可打开的目录',
        delete: '删除',
        deleteSelected: '删除所选 ({count})',
        preparing: '准备中…',
        confirmSingleTitle: '确认永久删除“{title}”？',
        confirmBatchTitle: '确认永久删除已选的 {count} 个会话？',
        confirmSafeNote: '操作不可撤销；仅删除对话数据、关联子代理、干净的 Harness 工作树与独占缓存，工作区内的代码、PDF 等产出文件不受影响。',
        confirmBreakdown: '预计释放 {total}（{details}）',
        confirmBreakdownEmpty: '仅清理归档与会话记录。',
        detailLogs: '日志 {size}',
        detailSubagents: '子代理 {count} 个 {size}',
        detailProjection: '检查点 {size}',
        detailAttachments: '独占附件 {count} 个 {size}',
        detailSpills: '临时缓存 {size}',
        detailRewind: '回退快照 {size}',
        detailWorktrees: '干净工作树 {count} 个 {size}',
        detailPrunableWorktrees: '失效工作树登记 {count} 条',
        detailBranches: '临时分支 {count} 个',
        confirmKeptAttachments: '有 {count} 个附件仍被其他会话引用，将自动保留。',
        worktreeSharedNote: '有 {count} 个工作树仍被其他会话或分叉使用，将自动保留。',
        worktreeLockedNote: '有 {count} 个已锁定的工作树将保留。',
        dirtyWorktreeWarn: '以下 {count} 个工作树含未提交/未跟踪改动或未合并分支，默认保留以防误删未合并产物：',
        worktreeDirtyReason: '未提交/未跟踪改动 {count} 项',
        worktreeBranchReason: '未合并分支 {branch}（{commits} 个提交）',
        forceDirtyWorktreeLabel: '同时强制删除上述工作树目录与未合并分支（不可恢复）',
        forceDirtyWorktreeWithSizeLabel: '同时强制删除上述工作树目录与未合并分支（释放 {size}，不可恢复）',
        confirmOpenNote: '包含已打开的会话：文件会立即删除，归档记账将在下次启动自动收尾。',
        confirmDelete: '确认永久删除',
        deleting: '正在删除…',
        cancel: '取消',
        showMoreSessions: '显示更多会话（剩余 {count} 个）',
        resultTitle: '删除完成',
        resultSummary: '已删除 {sessions} 个会话，释放 {bytes}。',
        resultDetails: '日志 {logs} 份 · 检查点 {projections} 份 · 附件 {attachments} 个 · 临时目录 {spills} 个',
        resultExtras: '连带清理：{items}',
        resultSubagents: '子代理 {count} 个',
        resultRewind: '回退快照 {count} 份',
        resultWorktrees: '工作树 {worktrees} 个 · 分支 {branches} 个',
        resultKeptAttachments: '保留 {count} 个共享或不可核验的附件。',
        resultPending: '有 {count} 个已打开会话的归档记账将在下次启动自动收尾，不会进入“未分组”。',
        resultMissing: '其中 {count} 个会话日志此前已缺失，已清理归档记录。',
        resultErrors: '未完成的项目',
        resultWarnings: '提示',
        close: '关闭',
        stalePlan: '会话状态已变化，请重新点击删除。',
        requestTimeout: '请求超时或已取消，请重试。',
        prepareFailed: '准备删除失败：{message}',
        deleteFailed: '删除失败：{message}',
        orphanTitle: '孤儿残留与可重建缓存',
        orphanIntro: '清理历史遗留的孤儿运行数据及可自动重建的图片缩放缓存；绝不触碰活跃会话与任何工作区产出文件。',
        orphanScan: '扫描残留',
        orphanScanning: '正在扫描…',
        orphanRescan: '重新扫描',
        orphanTotal: '可释放 {size}',
        orphanEmpty: '未发现可清理的孤儿残留或过期缓存。',
        orphanCleanSelected: '清理所选 ({size})',
        orphanConfirmTitle: '确认清理所选的孤儿残留与缓存？',
        orphanConfirmNote: '所选项目仅包含孤儿数据或可重建缓存，不会影响当前会话或工作区内的代码、PDF 等产出。',
        orphanConfirmButton: '确认清理',
        orphanCleaning: '正在清理…',
        orphanDone: '维护完成：已清理 {count} 项，释放 {size}。',
        orphanUnverifiedAttachments: '部分会话日志不可读或超过扫描上限，为安全起见已跳过孤儿附件检测。',
        orphanCountUnit: '{count} 项',
        cat_orphanSubagents: '孤儿子代理会话',
        catHint_orphanSubagents: '父对话已删除但仍残留的子代理日志、检查点与快照',
        cat_orphanCheckpoints: '孤儿投影检查点',
        catHint_orphanCheckpoints: '对应会话已不存在的 session_projcache 缓存文件',
        cat_orphanRewindSnapshots: '孤儿回退快照',
        catHint_orphanRewindSnapshots: '对应会话已不存在的 rewind-snapshots 文件备份',
        cat_orphanAttachments: '未被引用的孤儿附件',
        catHint_orphanAttachments: '经全量日志核验已无任何会话引用的独占图片/文件对象',
        cat_requestImageCache: '图片请求缩放缓存',
        catHint_requestImageCache: '发往模型前的图片缩放缓存，删后按需自动重建',
        cat_staleTempDirs: '过期 Harness 临时目录',
        catHint_staleTempDirs: '系统临时目录中超过 24 小时未活跃的 dsh-* 残留目录',
        cat_legacyJournals: '旧版插件历史日志',
        catHint_legacyJournals: '1.x 版本遗留的 session-cleaner-journal 文件与历史目录',
      },
      en: {
        navLabel: 'Session cleanup',
        title: 'Session cleanup',
        intro: 'Permanently delete archived conversations along with their logs, checkpoints, exclusive attachments, and spill caches. All workspace deliverables (code, PDFs, documents) remain untouched. You can also delete individual archived chats directly from the sidebar “…” menu.',
        menuDelete: 'Delete permanently',
        quickDeleteTitle: 'Permanently delete Session',
        quickPreparing: 'Checking conversation logs and exclusive attachments…',
        quickToastDone: 'Permanently deleted “{title}”, freeing {bytes}.',
        quickToastDoneEmpty: 'Permanently deleted “{title}”.',
        quickToastPending: 'Deleted files for “{title}” ({bytes} freed); archive bookkeeping will finish on the next start.',
        quickToastPartial: 'Could not finish deleting “{title}”: {message}',
        alreadyPending: 'This Session’s files were already deleted; its archive record will clear automatically on the next Harness start.',
        sqliteUnsupported: 'This Harness profile uses SQLite session persistence (.segments/sessions.sqlite), which Session Cleanup does not yet support.',
        loading: 'Reading archived Sessions…',
        loadFailed: 'Could not read archived Sessions: {message}',
        retry: 'Retry',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        progress_list_check: 'Checking storage backend…',
        progress_list_sessions: 'Reading Session directories…',
        progress_list_titles: 'Reading Session titles…',
        progress_list_titles_count: 'Reading Session titles ({total})…',
        progress_list_finalize: 'Preparing Session list…',
        progress_orphan_init: 'Loading Session and archive index…',
        progress_orphan_subagents: 'Checking orphan subagents…',
        progress_orphan_subagents_count: 'Checking orphan subagents ({current}/{total})…',
        progress_orphan_checkpoints: 'Scanning orphan checkpoints…',
        progress_orphan_rewinds: 'Scanning orphan rewind snapshots…',
        progress_orphan_attachments: 'Verifying attachment references…',
        progress_orphan_attachments_count: 'Verifying attachment references ({current}/{total})…',
        progress_orphan_requestImages: 'Measuring request image cache…',
        progress_orphan_tempDirs: 'Scanning stale temp directories…',
        progress_orphan_tempDirs_count: 'Scanning stale temp directories ({current}/{total})…',
        progress_orphan_legacyJournals: 'Checking legacy plugin journals…',
        progress_done: 'Done',
        empty: 'There are no archived Sessions.',
        listTitle: 'Archived Sessions',
        totalSize: '{size} total',
        searchPlaceholder: 'Search title, id, or workspace',
        noMatchingSessions: 'No matching Session.',
        sortSize: 'Largest',
        sortTime: 'Newest',
        sortSizeHint: 'Largest Session logs first.',
        sortTimeHint: 'Newest Sessions first.',
        selectAll: 'Select all',
        clear: 'Clear',
        selected: '{count} selected · {size}',
        selectAllLimit: 'At most {max} Sessions can be selected; selected the first {count}.',
        maxSessions: 'Select at most {max} Sessions.',
        live: 'Running',
        opened: 'Open',
        missing: 'Log missing',
        subagentBadge: '{count} subagent(s)',
        untitled: 'Untitled Session',
        messages: '{count} records',
        noWorkspace: 'No workspace',
        openFolder: 'Open workspace folder',
        openFolderFailed: 'Could not open folder: {message}',
        noFolderPath: 'This Session has no openable folder.',
        delete: 'Delete',
        deleteSelected: 'Delete selected ({count})',
        preparing: 'Preparing…',
        confirmSingleTitle: 'Permanently delete “{title}”?',
        confirmBatchTitle: 'Permanently delete {count} selected Sessions?',
        confirmSafeNote: 'This cannot be undone. Only conversation data, subagents, clean Harness worktrees, and exclusive caches are removed; code, PDFs, and workspace deliverables stay untouched.',
        confirmBreakdown: 'Will free {total} ({details})',
        confirmBreakdownEmpty: 'Only archive and Session records will be cleared.',
        detailLogs: 'logs {size}',
        detailSubagents: '{count} subagent(s) {size}',
        detailProjection: 'checkpoints {size}',
        detailAttachments: '{count} exclusive attachment(s) {size}',
        detailSpills: 'spill cache {size}',
        detailRewind: 'rewind snapshots {size}',
        detailWorktrees: '{count} clean worktree(s) {size}',
        detailPrunableWorktrees: '{count} prunable worktree(s)',
        detailBranches: '{count} branch(es)',
        confirmKeptAttachments: '{count} attachment(s) are still referenced by other Sessions and will be kept.',
        worktreeSharedNote: '{count} worktree(s) are still referenced by another Session or fork and will be kept.',
        worktreeLockedNote: '{count} locked worktree(s) will be kept.',
        dirtyWorktreeWarn: '{count} worktree(s) have uncommitted/untracked changes or unmerged branches and are kept by default:',
        worktreeDirtyReason: '{count} uncommitted/untracked file(s)',
        worktreeBranchReason: 'unmerged branch {branch} ({commits} commit(s))',
        forceDirtyWorktreeLabel: 'Also force-remove dirty worktree(s) and unmerged branch(es) (irreversible)',
        forceDirtyWorktreeWithSizeLabel: 'Also force-remove dirty worktree(s) and unmerged branch(es) ({size}, irreversible)',
        confirmOpenNote: 'Includes open Session(s): files are removed now and archive bookkeeping finishes on the next Harness start.',
        confirmDelete: 'Confirm permanent delete',
        deleting: 'Deleting…',
        cancel: 'Cancel',
        showMoreSessions: 'Show more Sessions ({count} remaining)',
        resultTitle: 'Deletion complete',
        resultSummary: 'Deleted {sessions} Session(s), freeing {bytes}.',
        resultDetails: '{logs} log(s) · {projections} checkpoint(s) · {attachments} attachment(s) · {spills} spill dir(s)',
        resultExtras: 'Also cleaned: {items}',
        resultSubagents: '{count} subagent(s)',
        resultRewind: '{count} rewind snapshot(s)',
        resultWorktrees: '{worktrees} worktree(s) · {branches} branch(es)',
        resultKeptAttachments: 'Kept {count} shared or unverified attachment(s).',
        resultPending: '{count} open Session(s) will finish archive bookkeeping on the next Harness start without appearing under Ungrouped.',
        resultMissing: '{count} Session log(s) were already missing; archive records were cleared.',
        resultErrors: 'Items not completed',
        resultWarnings: 'Notes',
        close: 'Close',
        stalePlan: 'Session data changed. Click delete again.',
        requestTimeout: 'The request timed out or was cancelled. Try again.',
        prepareFailed: 'Could not prepare deletion: {message}',
        deleteFailed: 'Deletion failed: {message}',
        orphanTitle: 'Orphan residuals & rebuildable cache',
        orphanIntro: 'Clean leftover orphaned runtime data and rebuildable image caches; active Sessions and all workspace deliverables remain untouched.',
        orphanScan: 'Scan residuals',
        orphanScanning: 'Scanning…',
        orphanRescan: 'Rescan',
        orphanTotal: '{size} reclaimable',
        orphanEmpty: 'No orphan residuals or stale caches found.',
        orphanCleanSelected: 'Clean selected ({size})',
        orphanConfirmTitle: 'Clean selected orphan residuals & caches?',
        orphanConfirmNote: 'Selected items are only orphaned runtime artifacts or rebuildable caches; active Sessions and workspace deliverables are unaffected.',
        orphanConfirmButton: 'Confirm clean',
        orphanCleaning: 'Cleaning…',
        orphanDone: 'Maintenance complete: removed {count} item(s), freeing {size}.',
        orphanUnverifiedAttachments: 'Some Sessions could not be read or exceed the scan limit; orphan attachment check was skipped for safety.',
        orphanCountUnit: '{count} item(s)',
        cat_orphanSubagents: 'Orphan subagent Sessions',
        catHint_orphanSubagents: 'Subagent logs, checkpoints, and snapshots whose parent conversation was deleted',
        cat_orphanCheckpoints: 'Orphan projection checkpoints',
        catHint_orphanCheckpoints: 'Stale session_projcache files whose Session no longer exists',
        cat_orphanRewindSnapshots: 'Orphan rewind snapshots',
        catHint_orphanRewindSnapshots: 'Leftover rewind-snapshots folders with no matching Session',
        cat_orphanAttachments: 'Unreferenced attachments',
        catHint_orphanAttachments: 'Verified attachment objects not referenced by any existing Session',
        cat_requestImageCache: 'Request image resize cache',
        catHint_requestImageCache: 'Resized image request cache; rebuilt automatically if needed',
        cat_staleTempDirs: 'Stale Harness temp directories',
        catHint_staleTempDirs: 'Temp dsh-* directories inactive for over 24 hours',
        cat_legacyJournals: 'Legacy v1 plugin journals',
        catHint_legacyJournals: 'Deprecated 1.x session-cleaner-journal files and history folder',
      },
    }

    const STYLE = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        padding: '4px 0 36px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.55,
      },
      header: { display: 'flex', flexDirection: 'column', gap: 4 },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      intro: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
        overflow: 'hidden',
      },
      cardHead: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        padding: '10px 14px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        flexWrap: 'wrap',
      },
      cardTitle: { margin: 0, fontSize: 13, fontWeight: 600 },
      toolbar: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '8px 14px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        flexWrap: 'wrap',
      },
      cardBody: { padding: '4px 14px 12px' },
      rowWrap: {
        padding: '9px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      rowWrapLast: { borderBottom: 'none' },
      row: {
        display: 'flex',
        gap: 10,
        alignItems: 'center',
      },
      checkbox: { accentColor: 'var(--dsw-alias-brand-primary)', flex: 'none' },
      grow: { flex: 1, minWidth: 0 },
      strong: { fontWeight: 550, overflowWrap: 'anywhere' },
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, overflowWrap: 'anywhere' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        overflowWrap: 'anywhere',
      },
      inline: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      spacer: { flex: 1 },
      button: {
        height: 28,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      iconButton: {
        width: 28,
        height: 28,
        flex: 'none',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      iconButtonHover: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      primary: {
        background: 'var(--dsw-alias-brand-primary)',
        borderColor: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
      },
      danger: {
        background: 'var(--dsw-alias-state-error-primary)',
        borderColor: 'var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-bg-base)',
      },
      dangerGhost: {
        color: 'var(--dsw-alias-state-error-primary)',
        borderColor: 'var(--dsw-alias-state-error-primary)',
      },
      modalDangerText: {
        color: 'var(--dsw-alias-state-error-primary)',
      },
      disabled: { opacity: 0.45, cursor: 'default' },
      input: {
        height: 28,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
        width: 185,
        boxSizing: 'border-box',
      },
      badge: {
        display: 'inline-block',
        padding: '0 5px',
        marginLeft: 6,
        borderRadius: 5,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 10,
        lineHeight: '17px',
        verticalAlign: 'middle',
      },
      badgeWarn: { color: 'var(--dsw-alias-state-warn-primary)' },
      badgeDanger: { color: 'var(--dsw-alias-state-error-primary)' },
      confirmBox: {
        marginTop: 8,
        padding: '10px 12px',
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      },
      modalBody: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        fontSize: 13,
        lineHeight: 1.55,
      },
      fallbackBackdrop: {
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(0, 0, 0, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      },
      fallbackDialog: {
        width: 'min(440px, 100%)',
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        padding: 18,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
      },
      fallbackFooter: {
        display: 'flex',
        justifyContent: 'flex-end',
        gap: 8,
        marginTop: 4,
      },
      banner: {
        padding: '10px 14px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, overflowWrap: 'anywhere' },
      warn: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12, overflowWrap: 'anywhere' },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontWeight: 550 },
      list: { maxHeight: 420, overflowY: 'auto' },
      empty: { color: 'var(--dsw-alias-label-secondary)', padding: '16px 0' },
      progressWrap: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '10px 0 8px',
      },
      progressHeader: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 8,
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
      },
      progressPercent: {
        fontVariantNumeric: 'tabular-nums',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontWeight: 550,
        flex: 'none',
      },
      progressTrack: {
        height: 6,
        borderRadius: 999,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l1)',
        overflow: 'hidden',
      },
      progressFill: {
        height: '100%',
        borderRadius: 999,
        background: 'var(--dsw-alias-brand-primary)',
        transition: 'width 180ms ease-out',
      },
    }

    function createStore(initial) {
      let current = initial
      const listeners = new Set()
      return {
        getSnapshot() { return current },
        set(next) {
          if (Object.is(current, next)) return
          current = next
          for (const listener of [...listeners]) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    async function callApi(op, payload, options = {}) {
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 180000
      const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
      let signal = options.signal ?? timeoutSignal
      if (options.signal !== undefined && timeoutSignal !== undefined && typeof AbortSignal.any === 'function') {
        signal = AbortSignal.any([options.signal, timeoutSignal])
      }
      const response = await fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify({ op, ...payload }),
      })
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        const error = new Error(data?.error?.message || `HTTP ${response.status}`)
        error.code = data?.error?.code || 'request-failed'
        throw error
      }
      return data.value
    }

    function parseNdjsonLine(line, handlers) {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      const msg = JSON.parse(trimmed)
      if (msg === null || typeof msg !== 'object') return
      if (msg.type === 'progress' && typeof handlers.onProgress === 'function') {
        handlers.onProgress(msg)
      } else if (msg.type === 'result') {
        handlers.onResult(msg)
      }
    }

    async function callApiStream(op, payload, options = {}) {
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 180000
      const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
      let signal = options.signal ?? timeoutSignal
      if (options.signal !== undefined && timeoutSignal !== undefined && typeof AbortSignal.any === 'function') {
        signal = AbortSignal.any([options.signal, timeoutSignal])
      }
      const response = await fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify({ op, stream: true, ...payload }),
      })
      const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
      if (!contentType.includes('application/x-ndjson')) {
        let data
        try {
          data = await response.json()
        } catch {
          throw new Error(`HTTP ${response.status}`)
        }
        if (data === null || typeof data !== 'object' || data.ok !== true) {
          const error = new Error(data?.error?.message || `HTTP ${response.status}`)
          error.code = data?.error?.code || 'request-failed'
          throw error
        }
        return data.value
      }
      let finalResult = null
      const handlers = {
        onProgress: options.onProgress,
        onResult: (msg) => { finalResult = msg },
      }
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let completed = false
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) {
              completed = true
              break
            }
            buffer += decoder.decode(value, { stream: true })
            let nl = buffer.indexOf('\n')
            while (nl !== -1) {
              const line = buffer.slice(0, nl)
              buffer = buffer.slice(nl + 1)
              parseNdjsonLine(line, handlers)
              nl = buffer.indexOf('\n')
            }
          }
          buffer += decoder.decode()
          if (buffer.trim().length > 0) parseNdjsonLine(buffer, handlers)
        } finally {
          if (!completed) {
            try { await reader.cancel() } catch { /* stream already closed */ }
          }
        }
      } else {
        const text = await response.text()
        for (const line of text.split('\n')) parseNdjsonLine(line, handlers)
      }
      if (finalResult === null) throw new Error(`HTTP ${response.status}`)
      if (finalResult.ok !== true) {
        const error = new Error(finalResult?.error?.message || `HTTP ${response.status}`)
        error.code = finalResult?.error?.code || 'request-failed'
        throw error
      }
      return finalResult.value
    }

    function waitBriefly(ms, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return }
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    function formatProgressLabel(progress, t) {
      if (!progress) return ''
      const stage = progress.stage
      const current = typeof progress.current === 'number' ? progress.current : null
      const total = typeof progress.total === 'number' ? progress.total : null
      switch (stage) {
        case 'list-check': return t('progress_list_check')
        case 'list-sessions': return t('progress_list_sessions')
        case 'list-titles':
          return total !== null && total > 0
            ? t('progress_list_titles_count', { total })
            : t('progress_list_titles')
        case 'list-finalize': return t('progress_list_finalize')
        case 'init': return t('progress_orphan_init')
        case 'subagents':
          return total !== null && total > 0 && current !== null
            ? t('progress_orphan_subagents_count', { current, total })
            : t('progress_orphan_subagents')
        case 'checkpoints': return t('progress_orphan_checkpoints')
        case 'rewinds': return t('progress_orphan_rewinds')
        case 'attachments':
          return total !== null && total > 0 && current !== null
            ? t('progress_orphan_attachments_count', { current, total })
            : t('progress_orphan_attachments')
        case 'requestImages': return t('progress_orphan_requestImages')
        case 'tempDirs':
          return total !== null && total > 0 && current !== null
            ? t('progress_orphan_tempDirs_count', { current, total })
            : t('progress_orphan_tempDirs')
        case 'legacyJournals': return t('progress_orphan_legacyJournals')
        case 'done': return t('progress_done')
        default: return t('loading')
      }
    }

    function ProgressBar({ progress, label }) {
      const percent = Math.max(0, Math.min(100, Math.round(Number.isFinite(progress?.percent) ? progress.percent : 0)))
      return h(
        'div',
        {
          style: STYLE.progressWrap,
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': percent,
          'aria-label': label,
        },
        h(
          'div',
          { style: STYLE.progressHeader },
          h('span', { style: STYLE.grow }, label),
          h('span', { style: STYLE.progressPercent }, `${percent}%`),
        ),
        h(
          'div',
          { style: STYLE.progressTrack },
          h('div', { style: { ...STYLE.progressFill, width: `${percent}%` } }),
        ),
      )
    }

    function formatBytes(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0 B'
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
      let amount = value
      let index = 0
      while (amount >= 1024 && index < units.length - 1) {
        amount /= 1024
        index += 1
      }
      return `${amount >= 10 || index === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[index]}`
    }

    function formatDate(value) {
      if (typeof value !== 'number' || value <= 0) return '—'
      try {
        return new Date(value).toLocaleString()
      } catch {
        return '—'
      }
    }

    function freedBytesOf(report) {
      return (report?.logs?.bytes || 0) +
        (report?.projection?.bytes || 0) +
        (report?.attachments?.bytes || 0) +
        (report?.spills?.bytes || 0) +
        (report?.rewind?.bytes || 0) +
        (report?.worktrees?.bytes || 0)
    }

    function planSummary(plan, t) {
      const deletableAttachments = (plan.attachments || []).filter((item) => item.deletable === true)
      const keptAttachments = (plan.attachments || []).length - deletableAttachments.length
      const hasOpen = (plan.sessions || []).some((session) => (typeof session.willDefer === 'boolean' ? session.willDefer : session.open === true))
      const subagents = plan.subagents || []
      const worktrees = plan.worktrees || []
      const cleanWorktrees = worktrees.filter((wt) => wt.deletableByDefault === true)
      const removableWorktreeDirs = cleanWorktrees.filter((wt) => wt.status === 'clean')
      const prunableWorktreeDirs = cleanWorktrees.filter((wt) => wt.status === 'prunable')
      const cleanBranches = worktrees.filter((wt) => wt.branchDeletableByDefault === true).length
      const dirtyWorktrees = worktrees.filter((wt) => wt.requiresForce === true || wt.branchRequiresForce === true)
      const sharedWorktrees = worktrees.filter((wt) => wt.status === 'shared').length
      const lockedWorktrees = worktrees.filter((wt) => wt.status === 'locked').length
      const rewindBytes = plan.totals.rewindBytes || 0
      const subagentBytes = plan.totals.subagentBytes || 0
      const worktreeBytes = plan.totals.worktreeBytes || 0
      const dirtyWorktreeBytes = plan.totals.dirtyWorktreeBytes || 0

      const details = []
      if (plan.totals.sessionBytes > 0) details.push(t('detailLogs', { size: formatBytes(plan.totals.sessionBytes) }))
      if (subagents.length > 0) {
        details.push(t('detailSubagents', { count: subagents.length, size: formatBytes(subagentBytes) }))
      }
      if (plan.totals.projectionBytes > 0) details.push(t('detailProjection', { size: formatBytes(plan.totals.projectionBytes) }))
      if (deletableAttachments.length > 0) {
        details.push(t('detailAttachments', { count: deletableAttachments.length, size: formatBytes(plan.totals.attachmentBytes) }))
      }
      if (plan.totals.spillBytes > 0) details.push(t('detailSpills', { size: formatBytes(plan.totals.spillBytes) }))
      if (rewindBytes > 0) details.push(t('detailRewind', { size: formatBytes(rewindBytes) }))
      if (removableWorktreeDirs.length > 0) {
        details.push(t('detailWorktrees', { count: removableWorktreeDirs.length, size: formatBytes(worktreeBytes) }))
      }
      if (prunableWorktreeDirs.length > 0) {
        details.push(t('detailPrunableWorktrees', { count: prunableWorktreeDirs.length }))
      }
      if (cleanBranches > 0) details.push(t('detailBranches', { count: cleanBranches }))

      return {
        breakdownText: details.length > 0
          ? t('confirmBreakdown', { total: formatBytes(plan.totals.totalBytes), details: details.join(' · ') })
          : t('confirmBreakdownEmpty'),
        keptAttachments,
        hasOpen,
        dirtyWorktrees,
        dirtyWorktreeBytes,
        sharedWorktrees,
        lockedWorktrees,
        warnings: plan.warnings || [],
      }
    }

    function resultExtrasText(report, t) {
      const parts = []
      if ((report?.subagents?.removed || 0) > 0) {
        parts.push(t('resultSubagents', { count: report.subagents.removed }))
      }
      if ((report?.rewind?.removed || 0) > 0) {
        parts.push(t('resultRewind', { count: report.rewind.removed }))
      }
      if ((report?.worktrees?.removed || 0) > 0 || (report?.worktrees?.branchesRemoved || 0) > 0) {
        parts.push(t('resultWorktrees', {
          worktrees: report.worktrees.removed || 0,
          branches: report.worktrees.branchesRemoved || 0,
        }))
      }
      return parts.length > 0 ? t('resultExtras', { items: parts.join(' · ') }) : null
    }

    function badge(text, extra) {
      return h('span', { style: { ...STYLE.badge, ...(extra || {}) } }, text)
    }

    function TrashIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      const primitives = getPrimitives()
      if (primitives && typeof primitives.IconTrashOutlineRegular === 'function') {
        return h(primitives.IconTrashOutlineRegular, { size })
      }
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M4 7h16', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
        h('path', { d: 'M9.5 4h5a1 1 0 0 1 1 1v2h-7V5a1 1 0 0 1 1-1z', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
        h('path', { d: 'M6.5 7l1 12a1.8 1.8 0 0 0 1.8 1.6h5.4a1.8 1.8 0 0 0 1.8-1.6l1-12', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
        h('path', { d: 'M10 11v5.5M14 11v5.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'session-cleaner: dictionaries')
      const t = ctx.locale.bind(NS)

      const deferredStore = createStore(new Set())
      const quickDeleteStore = createStore(null)
      const deletedListeners = new Set()
      const folderRemotes = { desktopFiles: null, legacySession: null }

      if (typeof ctx.inject === 'function') {
        ctx.inject(['remote', 'remote:desktopFiles'], (scope) => {
          folderRemotes.desktopFiles = scope.remote?.desktopFiles ?? null
          scope.effect(() => () => {
            folderRemotes.desktopFiles = null
          }, 'session-cleaner: desktopFiles remote')
        })
        ctx.inject(['remote', 'remote.session'], (scope) => {
          folderRemotes.legacySession = scope.remote?.session ?? null
          scope.effect(() => () => {
            folderRemotes.legacySession = null
          }, 'session-cleaner: legacy session remote')
        })
      }

      const addDeferredIds = (ids) => {
        if (!Array.isArray(ids) || ids.length === 0) return
        const prev = deferredStore.getSnapshot()
        let changed = false
        for (const id of ids) {
          if (typeof id === 'string' && !prev.has(id)) {
            changed = true
            break
          }
        }
        if (!changed) return
        const next = new Set(prev)
        for (const id of ids) {
          if (typeof id === 'string') next.add(id)
        }
        deferredStore.set(next)
      }

      const emitDeleted = (ids, pendingIds) => {
        addDeferredIds(pendingIds)
        for (const listener of [...deletedListeners]) listener(ids)
      }

      const messageOf = (error) => {
        if (error && error.code === 'already-pending') return t('alreadyPending')
        if (error && error.code === 'sqlite-backend-unsupported') return t('sqliteUnsupported')
        if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return t('requestTimeout')
        return error instanceof Error ? error.message : String(error)
      }

      const refreshClientSessions = async () => {
        try {
          const clientSessions = ctx.get('sessions')
          if (clientSessions && typeof clientSessions.refresh === 'function') await clientSessions.refresh()
        } catch {
          /* Host state remains authoritative */
        }
      }

      function FolderIcon() {
        return h(
          'svg',
          { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
          h('path', {
            d: 'M3.5 7.2A2.2 2.2 0 0 1 5.7 5h4.1l2 2.2h6.5a2.2 2.2 0 0 1 2.2 2.2v7.4a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2z',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinejoin: 'round',
          }),
          h('path', { d: 'M3.8 9.6h16.4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
        )
      }

      function FolderButton(props) {
        const [hovered, setHovered] = useState(false)
        return h(
          'button',
          {
            type: 'button',
            title: props.title,
            'aria-label': props.title,
            disabled: props.disabled === true,
            onClick: props.onClick,
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            style: {
              ...STYLE.iconButton,
              ...(hovered && props.disabled !== true ? STYLE.iconButtonHover : {}),
              ...(props.disabled === true ? STYLE.disabled : {}),
            },
          },
          props.busy === true ? h('span', { style: { fontSize: 12, lineHeight: 1 } }, '…') : h(FolderIcon),
        )
      }

      function WorktreeNotices({ summary, forceDirty, disabled, onToggleForce }) {
        return h(
          React.Fragment,
          null,
          summary.sharedWorktrees > 0
            ? h('div', { style: STYLE.meta }, t('worktreeSharedNote', { count: summary.sharedWorktrees }))
            : null,
          summary.lockedWorktrees > 0
            ? h('div', { style: STYLE.meta }, t('worktreeLockedNote', { count: summary.lockedWorktrees }))
            : null,
          summary.dirtyWorktrees.length > 0
            ? h(
                'div',
                { style: { ...STYLE.confirmBox, marginTop: 4 } },
                h('div', { style: STYLE.warn }, t('dirtyWorktreeWarn', { count: summary.dirtyWorktrees.length })),
                summary.dirtyWorktrees.slice(0, 5).map((wt) => {
                  const reasons = []
                  if (wt.requiresForce === true) {
                    const fileHint = Array.isArray(wt.dirtyFiles) && wt.dirtyFiles.length > 0
                      ? ` (${wt.dirtyFiles.slice(0, 3).join(', ')})`
                      : ''
                    reasons.push(`${t('worktreeDirtyReason', { count: wt.dirtyCount || (wt.dirtyFiles?.length || 1) })}${fileHint}`)
                  }
                  if (wt.branchRequiresForce === true) {
                    reasons.push(t('worktreeBranchReason', { branch: wt.branch, commits: wt.unmergedCommits || 1 }))
                  }
                  return h(
                    'div',
                    { key: wt.path, style: STYLE.mono },
                    `${wt.path} — ${reasons.join(' · ')}`,
                  )
                }),
                h(
                  'label',
                  { style: { ...STYLE.inline, cursor: disabled ? 'default' : 'pointer', fontSize: 12 } },
                  h('input', {
                    type: 'checkbox',
                    style: STYLE.checkbox,
                    checked: forceDirty,
                    disabled,
                    onChange: (event) => onToggleForce(event.target.checked),
                  }),
                  h('span', { style: STYLE.warn }, summary.dirtyWorktreeBytes > 0
                    ? t('forceDirtyWorktreeWithSizeLabel', { size: formatBytes(summary.dirtyWorktreeBytes) })
                    : t('forceDirtyWorktreeLabel')),
                ),
              )
            : null,
        )
      }

      function ConfirmPanel(props) {
        const { plan, title, deleting, error, onConfirm, onCancel } = props
        const [forceDirty, setForceDirty] = useState(false)
        useEffect(() => {
          setForceDirty(false)
        }, [plan])
        const summary = planSummary(plan, t)

        return h(
          'div',
          { style: STYLE.confirmBox },
          h('div', { style: STYLE.strong }, title),
          h('div', { style: STYLE.meta }, t('confirmSafeNote')),
          h('div', { style: STYLE.meta }, summary.breakdownText),
          summary.keptAttachments > 0
            ? h('div', { style: STYLE.meta }, t('confirmKeptAttachments', { count: summary.keptAttachments }))
            : null,
          h(WorktreeNotices, {
            summary,
            forceDirty,
            disabled: deleting,
            onToggleForce: setForceDirty,
          }),
          summary.hasOpen ? h('div', { style: STYLE.warn }, t('confirmOpenNote')) : null,
          summary.warnings.map((warning, index) => h('div', { key: index, style: STYLE.warn }, warning)),
          error ? h('div', { style: STYLE.error }, t('deleteFailed', { message: error })) : null,
          h(
            'div',
            { style: { ...STYLE.inline, marginTop: 2 } },
            h('button', {
              type: 'button',
              disabled: deleting,
              style: { ...STYLE.button, ...STYLE.danger, ...(deleting ? STYLE.disabled : {}) },
              onClick: () => onConfirm(forceDirty),
            }, deleting ? t('deleting') : t('confirmDelete')),
            h('button', {
              type: 'button',
              autoFocus: true,
              disabled: deleting,
              style: { ...STYLE.button, ...(deleting ? STYLE.disabled : {}) },
              onClick: onCancel,
            }, t('cancel')),
          ),
        )
      }

      function QuickDeleteDialog({ request, onClose }) {
        const [preparing, setPreparing] = useState(true)
        const [plan, setPlan] = useState(null)
        const [forceDirtyWorktrees, setForceDirtyWorktrees] = useState(false)
        const [deleting, setDeleting] = useState(false)
        const [error, setError] = useState(null)
        const [stale, setStale] = useState(false)
        const abortRef = useRef(null)

        const runPrepare = useCallback(() => {
          abortRef.current?.abort()
          const controller = new AbortController()
          abortRef.current = controller
          setPreparing(true)
          setPlan(null)
          setForceDirtyWorktrees(false)
          setError(null)
          setStale(false)
          callApi('prepare', { ids: [request.sessionId] }, { signal: controller.signal, timeoutMs: 180000 })
            .then((value) => {
              if (abortRef.current !== controller) return
              if (typeof value.confirmToken !== 'string') {
                setError(t('stalePlan'))
                setStale(true)
                return
              }
              setPlan(value)
            })
            .catch((err) => {
              if (abortRef.current !== controller) return
              if (err && err.code === 'already-pending') addDeferredIds([request.sessionId])
              setError(messageOf(err))
            })
            .finally(() => {
              if (abortRef.current === controller) {
                setPreparing(false)
                abortRef.current = null
              }
            })
        }, [request.sessionId])

        useEffect(() => {
          runPrepare()
          return () => {
            abortRef.current?.abort()
            abortRef.current = null
          }
        }, [runPrepare])

        const close = useCallback(() => {
          if (deleting) return
          abortRef.current?.abort()
          onClose()
        }, [deleting, onClose])

        useEffect(() => {
          const primitives = getPrimitives()
          if (primitives && typeof primitives.Modal === 'function') return undefined
          const onKeyDown = (event) => {
            if (event.key === 'Escape') close()
          }
          window.addEventListener('keydown', onKeyDown)
          return () => window.removeEventListener('keydown', onKeyDown)
        }, [close])

        const confirm = async () => {
          if (plan === null || deleting || preparing) return
          setDeleting(true)
          setError(null)
          try {
            const report = await callApi('delete', {
              ids: [request.sessionId],
              confirmToken: plan.confirmToken,
              confirmed: true,
              forceDirtyWorktrees,
            }, { timeoutMs: 600000 })
            emitDeleted([request.sessionId], report.pending)
            await refreshClientSessions()
            onClose()
            if (typeof request.notify === 'function') {
              const freed = freedBytesOf(report)
              if (Array.isArray(report.errors) && report.errors.length > 0) {
                request.notify(t('quickToastPartial', {
                  title: request.displayTitle,
                  message: report.errors[0].message,
                }), false)
              } else if (Array.isArray(report.pending) && report.pending.length > 0) {
                request.notify(t('quickToastPending', {
                  title: request.displayTitle,
                  bytes: formatBytes(freed),
                }), true)
              } else if (freed > 0) {
                request.notify(t('quickToastDone', {
                  title: request.displayTitle,
                  bytes: formatBytes(freed),
                }), true)
              } else {
                request.notify(t('quickToastDoneEmpty', { title: request.displayTitle }), true)
              }
            }
          } catch (err) {
            if (err && ['stale-plan', 'plan-required', 'plan-consumed', 'plan-in-use'].includes(err.code)) {
              setPlan(null)
              setStale(true)
              setError(t('stalePlan'))
            } else {
              setError(messageOf(err))
            }
          } finally {
            setDeleting(false)
          }
        }

        const summary = plan !== null ? planSummary(plan, t) : null
        const canConfirm = plan !== null && !preparing && !deleting

        const body = h(
          'div',
          { style: STYLE.modalBody },
          h('div', { style: STYLE.meta }, t('confirmSafeNote')),
          preparing ? h('div', { style: STYLE.meta, role: 'status' }, t('quickPreparing')) : null,
          summary !== null ? h('div', { style: STYLE.meta }, summary.breakdownText) : null,
          summary !== null && summary.keptAttachments > 0
            ? h('div', { style: STYLE.meta }, t('confirmKeptAttachments', { count: summary.keptAttachments }))
            : null,
          summary !== null
            ? h(WorktreeNotices, {
                summary,
                forceDirty: forceDirtyWorktrees,
                disabled: deleting,
                onToggleForce: setForceDirtyWorktrees,
              })
            : null,
          summary !== null && summary.hasOpen
            ? h('div', { style: STYLE.warn }, t('confirmOpenNote'))
            : null,
          summary !== null
            ? summary.warnings.map((warning, index) => h('div', { key: index, style: STYLE.warn }, warning))
            : null,
          deleting ? h('div', { style: STYLE.meta, role: 'status' }, t('deleting')) : null,
          error !== null ? h('div', { style: STYLE.error, role: 'alert' }, error) : null,
        )

        const primitives = getPrimitives()
        if (primitives && typeof primitives.Modal === 'function' && typeof primitives.Button === 'function') {
          const footer = h(
            React.Fragment,
            null,
            h(primitives.Button, { variant: 'outline', disabled: deleting, onClick: close }, t('cancel')),
            stale
              ? h(primitives.Button, { variant: 'outline', disabled: preparing || deleting, onClick: runPrepare }, t('retry'))
              : h(primitives.Button, {
                  variant: 'outline',
                  disabled: !canConfirm,
                  style: canConfirm ? STYLE.modalDangerText : undefined,
                  onClick: confirm,
                }, deleting ? t('deleting') : t('confirmDelete')),
          )
          return h(
            primitives.Modal,
            {
              open: true,
              onClose: close,
              closeLabel: t('close'),
              title: t('quickDeleteTitle'),
              description: t('confirmSingleTitle', { title: request.displayTitle }),
              footer,
            },
            body,
          )
        }

        return h(
          'div',
          {
            style: STYLE.fallbackBackdrop,
            onClick: (event) => { if (event.target === event.currentTarget) close() },
          },
          h(
            'div',
            { style: STYLE.fallbackDialog, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('quickDeleteTitle') },
            h('div', { style: { fontSize: 16, fontWeight: 600 } }, t('quickDeleteTitle')),
            h('div', { style: STYLE.strong }, t('confirmSingleTitle', { title: request.displayTitle })),
            body,
            h(
              'div',
              { style: STYLE.fallbackFooter },
              h('button', { type: 'button', style: STYLE.button, disabled: deleting, onClick: close }, t('cancel')),
              stale
                ? h('button', { type: 'button', style: STYLE.button, disabled: preparing || deleting, onClick: runPrepare }, t('retry'))
                : h('button', {
                    type: 'button',
                    disabled: !canConfirm,
                    style: { ...STYLE.button, ...STYLE.danger, ...(canConfirm ? {} : STYLE.disabled) },
                    onClick: confirm,
                  }, deleting ? t('deleting') : t('confirmDelete')),
            ),
          ),
        )
      }

      function QuickDeleteOverlay() {
        const [request, setRequest] = useState(() => quickDeleteStore.getSnapshot())
        useEffect(() => quickDeleteStore.subscribe(() => {
          setRequest(quickDeleteStore.getSnapshot())
        }), [])
        if (request === null) return null
        return h(QuickDeleteDialog, {
          key: request.sessionId,
          request,
          onClose: () => { quickDeleteStore.set(null) },
        })
      }

      const ORPHAN_ORDER = [
        'orphanSubagents',
        'orphanCheckpoints',
        'orphanRewindSnapshots',
        'orphanAttachments',
        'requestImageCache',
        'staleTempDirs',
        'legacyJournals',
      ]

      function OrphanMaintenanceCard({ disabled, onCleaned }) {
        const [scanning, setScanning] = useState(false)
        const [scanProgress, setScanProgress] = useState(null)
        const [scan, setScan] = useState(null)
        const [checked, setChecked] = useState(() => new Set())
        const [confirming, setConfirming] = useState(false)
        const [cleaning, setCleaning] = useState(false)
        const [error, setError] = useState(null)
        const [report, setReport] = useState(null)
        const abortRef = useRef(null)

        useEffect(() => () => {
          abortRef.current?.abort()
        }, [])

        const runScan = async () => {
          if (scanning || cleaning || disabled) return
          abortRef.current?.abort()
          const controller = new AbortController()
          abortRef.current = controller
          setScanning(true)
          setScanProgress({ percent: 2, stage: 'init' })
          setError(null)
          setConfirming(false)
          setReport(null)
          try {
            const value = await callApiStream('scan-orphans', {}, {
              signal: controller.signal,
              timeoutMs: 180000,
              onProgress: (progress) => {
                if (abortRef.current === controller) setScanProgress(progress)
              },
            })
            if (abortRef.current !== controller) return
            setScanProgress({ percent: 100, stage: 'done' })
            await waitBriefly(180, controller.signal)
            if (abortRef.current !== controller || controller.signal.aborted) return
            setScan(value)
            const initialChecked = new Set()
            for (const key of ORPHAN_ORDER) {
              const info = value?.categories?.[key]
              if (info && (info.count > 0 || info.bytes > 0)) initialChecked.add(key)
            }
            setChecked(initialChecked)
          } catch (err) {
            if (abortRef.current !== controller) return
            setError(messageOf(err))
          } finally {
            if (abortRef.current === controller) {
              setScanning(false)
              setScanProgress(null)
              abortRef.current = null
            }
          }
        }

        const toggleCategory = (key) => {
          setConfirming(false)
          setChecked((prev) => {
            const next = new Set(prev)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
          })
        }

        const selectedCategories = useMemo(
          () => ORPHAN_ORDER.filter((key) => checked.has(key) && scan?.categories?.[key] && (scan.categories[key].count > 0 || scan.categories[key].bytes > 0)),
          [checked, scan],
        )
        const selectedBytes = useMemo(
          () => selectedCategories.reduce((sum, key) => sum + (scan?.categories?.[key]?.bytes || 0), 0),
          [selectedCategories, scan],
        )

        const runClean = async () => {
          if (scan === null || selectedCategories.length === 0 || cleaning || disabled) return
          setCleaning(true)
          setError(null)
          try {
            const value = await callApi('clean-orphans', {
              categories: selectedCategories,
              confirmToken: scan.confirmToken,
              confirmed: true,
            }, { timeoutMs: 300000 })
            setConfirming(false)
            setScan(null)
            setChecked(new Set())
            setReport(value)
            if ((value?.byCategory?.orphanSubagents?.removed || 0) > 0 && typeof onCleaned === 'function') {
              await onCleaned()
            }
          } catch (err) {
            if (err && ['stale-plan', 'plan-required', 'plan-consumed', 'plan-in-use'].includes(err.code)) {
              setConfirming(false)
              setScan(null)
              setError(t('stalePlan'))
            } else {
              setError(messageOf(err))
            }
          } finally {
            setCleaning(false)
          }
        }

        const hasAnyItems = scan !== null && ORPHAN_ORDER.some((key) => {
          const info = scan.categories?.[key]
          return info && (info.count > 0 || info.bytes > 0)
        })

        return h(
          'section',
          { style: STYLE.card },
          h(
            'div',
            { style: STYLE.cardHead },
            h(
              'div',
              { style: STYLE.inline },
              h('h3', { style: STYLE.cardTitle }, t('orphanTitle')),
              scan !== null && scan.totalBytes > 0
                ? h('span', { style: STYLE.meta }, t('orphanTotal', { size: formatBytes(scan.totalBytes) }))
                : null,
            ),
            h(
              'div',
              { style: STYLE.inline },
              h('button', {
                type: 'button',
                style: { ...STYLE.button, ...STYLE.primary, ...(scanning || cleaning || disabled ? STYLE.disabled : {}) },
                disabled: scanning || cleaning || disabled,
                onClick: runScan,
              }, scanning ? t('orphanScanning') : scan === null ? t('orphanScan') : t('orphanRescan')),
              hasAnyItems
                ? h('button', {
                    type: 'button',
                    disabled: selectedCategories.length === 0 || scanning || cleaning || disabled,
                    style: {
                      ...STYLE.button,
                      ...STYLE.dangerGhost,
                      ...(selectedCategories.length === 0 || scanning || cleaning || disabled ? STYLE.disabled : {}),
                    },
                    onClick: () => setConfirming(true),
                  }, cleaning ? t('orphanCleaning') : t('orphanCleanSelected', { size: formatBytes(selectedBytes) }))
                : null,
            ),
          ),
          h(
            'div',
            { style: STYLE.cardBody },
            h('div', { style: { ...STYLE.meta, padding: '8px 0 4px' } }, t('orphanIntro')),
            scanning && scanProgress !== null
              ? h(ProgressBar, {
                  progress: scanProgress,
                  label: formatProgressLabel(scanProgress, t),
                })
              : null,
            error ? h('div', { style: { ...STYLE.error, paddingBottom: 6 } }, error) : null,
            report !== null
              ? h(
                  'div',
                  { style: { ...STYLE.banner, margin: '6px 0' } },
                  h(
                    'div',
                    { style: STYLE.inline },
                    h('span', { style: STYLE.ok }, t('orphanDone', {
                      count: report.removedItems || 0,
                      size: formatBytes(report.freedBytes || 0),
                    })),
                    h('span', { style: STYLE.spacer }),
                    h('button', { type: 'button', style: STYLE.button, onClick: () => setReport(null) }, t('close')),
                  ),
                  (report.errors || []).map((err, idx) => h('div', { key: idx, style: STYLE.error }, `${err.scope}: ${err.id} — ${err.message}`)),
                  (report.warnings || []).map((warn, idx) => h('div', { key: idx, style: STYLE.warn }, warn)),
                )
              : null,
            confirming && scan !== null
              ? h(
                  'div',
                  { style: { ...STYLE.confirmBox, marginBottom: 8 } },
                  h('div', { style: STYLE.strong }, t('orphanConfirmTitle')),
                  h('div', { style: STYLE.meta }, t('orphanConfirmNote')),
                  h(
                    'div',
                    { style: { ...STYLE.inline, marginTop: 2 } },
                    h('button', {
                      type: 'button',
                      disabled: cleaning,
                      style: { ...STYLE.button, ...STYLE.danger, ...(cleaning ? STYLE.disabled : {}) },
                      onClick: runClean,
                    }, cleaning ? t('orphanCleaning') : t('orphanConfirmButton')),
                    h('button', {
                      type: 'button',
                      disabled: cleaning,
                      style: { ...STYLE.button, ...(cleaning ? STYLE.disabled : {}) },
                      onClick: () => setConfirming(false),
                    }, t('cancel')),
                  ),
                )
              : null,
            scan !== null
              ? !hasAnyItems
                ? h('div', { style: STYLE.empty }, t('orphanEmpty'))
                : h(
                    'div',
                    null,
                    ORPHAN_ORDER.map((key, index) => {
                      const info = scan.categories?.[key] || { count: 0, bytes: 0 }
                      const emptyCat = info.count === 0 && info.bytes === 0
                      return h(
                        'div',
                        {
                          key,
                          style: { ...STYLE.rowWrap, ...(index === ORPHAN_ORDER.length - 1 ? STYLE.rowWrapLast : {}) },
                        },
                        h(
                          'div',
                          { style: STYLE.row },
                          h('input', {
                            type: 'checkbox',
                            style: STYLE.checkbox,
                            checked: checked.has(key) && !emptyCat,
                            disabled: emptyCat || scanning || cleaning || disabled,
                            onChange: () => toggleCategory(key),
                            'aria-label': t(`cat_${key}`),
                          }),
                          h(
                            'div',
                            { style: STYLE.grow },
                            h('div', { style: STYLE.strong }, t(`cat_${key}`)),
                            h('div', { style: STYLE.meta }, t(`catHint_${key}`)),
                            key === 'orphanAttachments' && info.verified === false
                              ? h('div', { style: STYLE.warn }, t('orphanUnverifiedAttachments'))
                              : null,
                          ),
                          h(
                            'div',
                            { style: { ...STYLE.meta, flex: 'none', textAlign: 'right' } },
                            `${t('orphanCountUnit', { count: info.count || 0 })} · ${formatBytes(info.bytes || 0)}`,
                          ),
                        ),
                      )
                    }),
                  )
              : null,
          ),
        )
      }

      function CleanupPage() {
        const [phase, setPhase] = useState('loading')
        const [refreshing, setRefreshing] = useState(false)
        const [loadProgress, setLoadProgress] = useState(null)
        const [loadError, setLoadError] = useState(null)
        const [unsupportedBackend, setUnsupportedBackend] = useState(null)
        const [sessions, setSessions] = useState([])
        const [sortMode, setSortMode] = useState('size')
        const [search, setSearch] = useState('')
        const [sessionLimit, setSessionLimit] = useState(SESSION_PAGE)
        const [selected, setSelected] = useState(() => new Set())
        const [notice, setNotice] = useState(null)
        const [preparingTarget, setPreparingTarget] = useState(null) // 'batch' | sessionId | null
        const [pendingConfirm, setPendingConfirm] = useState(null) // { target, ids, title, plan }
        const [actionError, setActionError] = useState(null)
        const [deleting, setDeleting] = useState(false)
        const [report, setReport] = useState(null)
        const [openingId, setOpeningId] = useState(null)
        const [openError, setOpenError] = useState(null)

        const phaseRef = useRef('loading')
        useEffect(() => { phaseRef.current = phase }, [phase])

        const loadSeq = useRef(0)
        const prepareSeq = useRef(0)
        const loadAbort = useRef(null)
        const prepareAbort = useRef(null)

        const cancelConfirm = useCallback(() => {
          prepareSeq.current += 1
          prepareAbort.current?.abort()
          prepareAbort.current = null
          setPreparingTarget(null)
          setPendingConfirm(null)
          setActionError(null)
        }, [])

        const load = useCallback(async (options = {}) => {
          const manual = options !== null && typeof options === 'object' && options.manual === true
          const keepRowsVisible = manual && phaseRef.current === 'ready'
          const seq = ++loadSeq.current
          cancelConfirm()
          loadAbort.current?.abort()
          const controller = new AbortController()
          loadAbort.current = controller
          setLoadError(null)
          setOpenError(null)
          setNotice(null)
          setLoadProgress({ percent: 5, stage: 'list-check' })
          if (keepRowsVisible) {
            setRefreshing(true)
          } else {
            setRefreshing(false)
            setPhase('loading')
            phaseRef.current = 'loading'
          }
          try {
            const value = await callApiStream('list', {}, {
              signal: controller.signal,
              timeoutMs: 60000,
              onProgress: (progress) => {
                if (seq === loadSeq.current) setLoadProgress(progress)
              },
            })
            if (seq !== loadSeq.current) return
            setLoadProgress({ percent: 100, stage: 'done' })
            if (manual) {
              await waitBriefly(220, controller.signal)
              if (seq !== loadSeq.current || controller.signal.aborted) return
            }
            const list = Array.isArray(value.sessions) ? value.sessions : []
            if (Array.isArray(value.pendingIds)) addDeferredIds(value.pendingIds)
            setUnsupportedBackend(value.unsupportedBackend || null)
            setSessions(list)
            setSessionLimit(SESSION_PAGE)
            setSelected((previous) => {
              const next = new Set()
              for (const id of previous) {
                if (list.some((session) => session.id === id && session.live !== true)) next.add(id)
              }
              return next
            })
            setPhase('ready')
            phaseRef.current = 'ready'
            setRefreshing(false)
            setLoadProgress(null)
          } catch (error) {
            if (seq !== loadSeq.current) return
            setRefreshing(false)
            setLoadProgress(null)
            setPhase('error')
            phaseRef.current = 'error'
            setLoadError(messageOf(error))
          } finally {
            if (loadAbort.current === controller) loadAbort.current = null
          }
        }, [cancelConfirm])

        useEffect(() => {
          load()
          const onExternalDelete = () => { void load() }
          deletedListeners.add(onExternalDelete)
          return () => {
            deletedListeners.delete(onExternalDelete)
            loadAbort.current?.abort()
            prepareAbort.current?.abort()
          }
        }, [load])

        const openFolder = async (session) => {
          const paths = [session.cwd, session.workspace?.path].filter((p) => typeof p === 'string' && p.length > 0)
          if (paths.length === 0) {
            setOpenError({ id: session.id, message: t('noFolderPath') })
            return
          }
          setOpeningId(session.id)
          setOpenError(null)
          let lastMessage = t('openFolderFailed', { message: 'open failed' })
          try {
            const desktopFiles = folderRemotes.desktopFiles ?? (typeof ctx.get === 'function' ? ctx.get('remote:desktopFiles') : null)
            const legacySession = folderRemotes.legacySession ?? (typeof ctx.get === 'function' ? ctx.get('remote.session') : null)
            const useDesktopFiles = desktopFiles !== null && desktopFiles !== undefined && typeof desktopFiles.open === 'function'
            const useLegacySession = legacySession !== null && legacySession !== undefined && typeof legacySession.openWorkspacePath === 'function'
            if (!useDesktopFiles && !useLegacySession) {
              lastMessage = t('openFolderFailed', { message: 'desktopFiles remote unavailable' })
            } else {
              for (const path of [...new Set(paths)]) {
                try {
                  const signal = new AbortController().signal
                  const result = useDesktopFiles
                    ? await desktopFiles.open({ path }, signal)
                    : await legacySession.openWorkspacePath({ path }, signal)
                  if (result && (result.opened === true || result.ok === true)) return
                  if (result?.error?.message) lastMessage = result.error.message
                } catch (error) {
                  lastMessage = messageOf(error)
                }
              }
            }
            setOpenError({ id: session.id, message: lastMessage })
          } finally {
            setOpeningId(null)
          }
        }

        const sortedSessions = useMemo(() => {
          const list = [...sessions]
          list.sort((left, right) => {
            if (left.missing !== right.missing) return left.missing ? 1 : -1
            if (sortMode === 'size') {
              const sizeDiff = ((right.sizeBytes || 0) + (right.subagentBytes || 0)) - ((left.sizeBytes || 0) + (left.subagentBytes || 0))
              if (sizeDiff !== 0) return sizeDiff
            }
            const createdDiff = (right.createdAt || 0) - (left.createdAt || 0)
            if (createdDiff !== 0) return createdDiff
            return String(left.id).localeCompare(String(right.id))
          })
          return list
        }, [sessions, sortMode])

        const visibleSessions = useMemo(() => {
          const query = search.trim().toLowerCase()
          if (query.length === 0) return sortedSessions
          return sortedSessions.filter((session) =>
            [session.title, session.id, session.workspace?.title, session.workspace?.path]
              .some((field) => typeof field === 'string' && field.toLowerCase().includes(query)),
          )
        }, [sortedSessions, search])

        const displaySessions = visibleSessions.slice(0, sessionLimit)
        const totalBytes = useMemo(
          () => sessions.reduce((sum, session) => sum + (session.sizeBytes || 0) + (session.subagentBytes || 0), 0),
          [sessions],
        )
        const selectedBytes = useMemo(
          () => sessions.filter((session) => selected.has(session.id)).reduce((sum, session) => sum + (session.sizeBytes || 0) + (session.subagentBytes || 0), 0),
          [sessions, selected],
        )

        const toggleSession = (id) => {
          if (!selected.has(id) && selected.size >= MAX_SESSIONS) {
            setNotice(t('maxSessions', { max: MAX_SESSIONS }))
            return
          }
          setNotice(null)
          setSelected((previous) => {
            const next = new Set(previous)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
          })
          if (pendingConfirm?.target === 'batch') cancelConfirm()
        }

        const selectAll = () => {
          const selectable = visibleSessions.filter((session) => session.live !== true)
          const limited = selectable.slice(0, MAX_SESSIONS)
          setSelected(new Set(limited.map((session) => session.id)))
          setNotice(selectable.length > MAX_SESSIONS
            ? t('selectAllLimit', { count: limited.length, max: MAX_SESSIONS })
            : null)
          if (pendingConfirm?.target === 'batch') cancelConfirm()
        }

        const clearSelection = () => {
          setSelected(new Set())
          setNotice(null)
          if (pendingConfirm?.target === 'batch') cancelConfirm()
        }

        const prepareDelete = async (target, ids, title) => {
          if (ids.length === 0 || deleting) return
          if (ids.length > MAX_SESSIONS) {
            setNotice(t('maxSessions', { max: MAX_SESSIONS }))
            return
          }
          const seq = ++prepareSeq.current
          prepareAbort.current?.abort()
          const controller = new AbortController()
          prepareAbort.current = controller
          setPreparingTarget(target)
          setPendingConfirm(null)
          setActionError(null)
          setReport(null)
          try {
            const plan = await callApi('prepare', { ids }, { signal: controller.signal, timeoutMs: 300000 })
            if (seq !== prepareSeq.current) return
            if (typeof plan.confirmToken !== 'string') {
              setActionError(t('stalePlan'))
              return
            }
            setPendingConfirm({ target, ids, title, plan })
          } catch (error) {
            if (seq !== prepareSeq.current) return
            setActionError(t('prepareFailed', { message: messageOf(error) }))
          } finally {
            if (seq === prepareSeq.current) setPreparingTarget(null)
            if (prepareAbort.current === controller) prepareAbort.current = null
          }
        }

        const confirmDeleteNow = async (forceDirtyWorktrees = false) => {
          if (pendingConfirm === null || deleting) return
          setDeleting(true)
          setActionError(null)
          try {
            const value = await callApi('delete', {
              ids: pendingConfirm.ids,
              confirmToken: pendingConfirm.plan.confirmToken,
              confirmed: true,
              forceDirtyWorktrees: forceDirtyWorktrees === true,
            }, { timeoutMs: 600000 })
            const removedSet = new Set(pendingConfirm.ids)
            addDeferredIds(value.pending)
            setPendingConfirm(null)
            setReport(value)
            setSelected((previous) => {
              const next = new Set(previous)
              for (const id of removedSet) next.delete(id)
              return next
            })
            await refreshClientSessions()
            await load()
          } catch (error) {
            if (error && ['stale-plan', 'plan-required', 'plan-consumed', 'plan-in-use'].includes(error.code)) {
              setPendingConfirm(null)
              setActionError(t('stalePlan'))
            } else {
              setActionError(messageOf(error))
            }
          } finally {
            setDeleting(false)
          }
        }

        const busy = deleting || preparingTarget !== null
        const extrasSummary = report !== null ? resultExtrasText(report, t) : null

        return h(
          'div',
          { style: STYLE.root },
          h(
            'div',
            { style: STYLE.header },
            h('h2', { style: STYLE.title }, t('title')),
            h('p', { style: STYLE.intro }, t('intro')),
          ),

          report !== null
            ? h(
                'section',
                { style: STYLE.banner },
                h(
                  'div',
                  { style: STYLE.inline },
                  h('span', { style: STYLE.ok }, `${t('resultTitle')} · ${t('resultSummary', {
                    sessions: report.sessions.removed,
                    bytes: formatBytes(freedBytesOf(report)),
                  })}`),
                  h('span', { style: STYLE.spacer }),
                  h('button', { type: 'button', style: STYLE.button, onClick: () => setReport(null) }, t('close')),
                ),
                h('div', { style: STYLE.meta }, t('resultDetails', {
                  logs: report.logs?.removed || 0,
                  projections: report.projection?.removed || 0,
                  attachments: report.attachments?.removed || 0,
                  spills: report.spills?.removed || 0,
                })),
                extrasSummary !== null ? h('div', { style: STYLE.meta }, extrasSummary) : null,
                (report.attachments?.skipped || 0) > 0
                  ? h('div', { style: STYLE.meta }, t('resultKeptAttachments', { count: report.attachments.skipped }))
                  : null,
                (report.sessions?.missing || 0) > 0
                  ? h('div', { style: STYLE.meta }, t('resultMissing', { count: report.sessions.missing }))
                  : null,
                Array.isArray(report.pending) && report.pending.length > 0
                  ? h('div', { style: STYLE.meta }, t('resultPending', { count: report.pending.length }))
                  : null,
                (report.errors || []).length > 0
                  ? h('div', null,
                      h('div', { style: STYLE.strong }, t('resultErrors')),
                      report.errors.map((error, index) => h('div', { key: index, style: STYLE.error }, `${error.scope}: ${error.id} — ${error.message}`)),
                    )
                  : null,
                (report.warnings || []).length > 0
                  ? h('div', null,
                      h('div', { style: STYLE.strong }, t('resultWarnings')),
                      report.warnings.map((warning, index) => h('div', { key: index, style: STYLE.warn }, warning)),
                    )
                  : null,
              )
            : null,

          h(
            'section',
            { style: STYLE.card },
            h(
              'div',
              { style: STYLE.cardHead },
              h(
                'div',
                { style: STYLE.inline },
                h('h3', { style: STYLE.cardTitle }, `${t('listTitle')} · ${visibleSessions.length === sessions.length ? sessions.length : `${visibleSessions.length}/${sessions.length}`}`),
                sessions.length > 0 ? h('span', { style: STYLE.meta }, t('totalSize', { size: formatBytes(totalBytes) })) : null,
              ),
              h(
                'div',
                { style: STYLE.inline },
                h('input', {
                  type: 'search',
                  value: search,
                  placeholder: t('searchPlaceholder'),
                  'aria-label': t('searchPlaceholder'),
                  onChange: (event) => setSearch(event.target.value),
                  style: STYLE.input,
                }),
                h('button', {
                  type: 'button',
                  title: t('sortSizeHint'),
                  'aria-pressed': sortMode === 'size',
                  style: { ...STYLE.button, ...(sortMode === 'size' ? STYLE.primary : {}) },
                  onClick: () => setSortMode('size'),
                }, t('sortSize')),
                h('button', {
                  type: 'button',
                  title: t('sortTimeHint'),
                  'aria-pressed': sortMode === 'time',
                  style: { ...STYLE.button, ...(sortMode === 'time' ? STYLE.primary : {}) },
                  onClick: () => setSortMode('time'),
                }, t('sortTime')),
                h('button', {
                  type: 'button',
                  style: { ...STYLE.button, ...(deleting || refreshing || phase === 'loading' ? STYLE.disabled : {}) },
                  disabled: deleting || refreshing || phase === 'loading',
                  onClick: () => load({ manual: true }),
                }, refreshing || phase === 'loading' ? t('refreshing') : t('refresh')),
              ),
            ),

            sessions.length > 0
              ? h(
                  'div',
                  { style: STYLE.toolbar },
                  h('button', { type: 'button', style: STYLE.button, disabled: busy, onClick: selectAll }, t('selectAll')),
                  h('button', { type: 'button', style: STYLE.button, disabled: selected.size === 0 || busy, onClick: clearSelection }, t('clear')),
                  selected.size > 0
                    ? h('span', { style: STYLE.meta }, t('selected', { count: selected.size, size: formatBytes(selectedBytes) }))
                    : null,
                  h('span', { style: STYLE.spacer }),
                  h('button', {
                    type: 'button',
                    disabled: selected.size === 0 || busy,
                    style: {
                      ...STYLE.button,
                      ...STYLE.dangerGhost,
                      ...(selected.size === 0 || busy ? STYLE.disabled : {}),
                    },
                    onClick: () => prepareDelete('batch', [...selected], t('confirmBatchTitle', { count: selected.size })),
                  }, preparingTarget === 'batch' ? t('preparing') : t('deleteSelected', { count: selected.size })),
                )
              : null,

            h(
              'div',
              { style: STYLE.cardBody },
              refreshing && loadProgress !== null
                ? h(ProgressBar, {
                    progress: loadProgress,
                    label: formatProgressLabel(loadProgress, t),
                  })
                : null,
              notice ? h('div', { style: { ...STYLE.warn, paddingTop: 8 } }, notice) : null,
              actionError && pendingConfirm === null
                ? h('div', { style: { ...STYLE.error, paddingTop: 8 } }, actionError)
                : null,
              pendingConfirm !== null && pendingConfirm.target === 'batch'
                ? h(ConfirmPanel, {
                    plan: pendingConfirm.plan,
                    title: pendingConfirm.title,
                    deleting,
                    error: actionError,
                    onConfirm: confirmDeleteNow,
                    onCancel: cancelConfirm,
                  })
                : null,

              phase === 'loading'
                ? (loadProgress !== null
                    ? h(ProgressBar, {
                        progress: loadProgress,
                        label: formatProgressLabel(loadProgress, t),
                      })
                    : h('div', { style: STYLE.empty }, t('loading')))
                : phase === 'error'
                  ? h('div', { style: { padding: '12px 0' } },
                      h('div', { style: STYLE.error }, t('loadFailed', { message: loadError || '' })),
                      h('button', { type: 'button', style: { ...STYLE.button, marginTop: 8 }, onClick: () => load() }, t('retry')),
                    )
                  : unsupportedBackend === 'sqlite'
                    ? h('div', { style: { ...STYLE.warn, padding: '14px 0' } }, t('sqliteUnsupported'))
                    : sessions.length === 0
                      ? h('div', { style: STYLE.empty }, t('empty'))
                      : visibleSessions.length === 0
                        ? h('div', { style: STYLE.empty }, t('noMatchingSessions'))
                        : h(
                            'div',
                            { style: STYLE.list },
                            displaySessions.map((session, index) => {
                              const title = session.title || t('untitled')
                              const openPath = session.cwd || session.workspace?.path
                              const rowBytes = (session.sizeBytes || 0) + (session.subagentBytes || 0)
                              const meta = [
                                session.workspace ? session.workspace.title : t('noWorkspace'),
                                formatDate(session.createdAt),
                              ]
                              if (rowBytes > 0) meta.push(formatBytes(rowBytes))
                              if (session.subagentCount > 0) meta.push(t('subagentBadge', { count: session.subagentCount }))
                              if (session.eventCount) meta.push(t('messages', { count: session.eventCount }))
                            const isConfirmingHere = pendingConfirm !== null && pendingConfirm.target === session.id
                            const isPreparingHere = preparingTarget === session.id
                            const rowError = openError && openError.id === session.id ? openError.message : null

                            return h(
                              'div',
                              {
                                key: session.id,
                                style: { ...STYLE.rowWrap, ...(index === displaySessions.length - 1 ? STYLE.rowWrapLast : {}) },
                              },
                              h(
                                'div',
                                { style: STYLE.row },
                                h('input', {
                                  type: 'checkbox',
                                  style: STYLE.checkbox,
                                  checked: selected.has(session.id),
                                  disabled: session.live === true || deleting,
                                  onChange: () => toggleSession(session.id),
                                  'aria-label': title,
                                }),
                                h(
                                  'div',
                                  { style: STYLE.grow },
                                  h(
                                    'div',
                                    { style: STYLE.strong },
                                    title,
                                    session.live ? badge(t('live'), STYLE.badgeWarn) : null,
                                    session.open && !session.live ? badge(t('opened'), STYLE.badgeWarn) : null,
                                    session.missing ? badge(t('missing'), STYLE.badgeDanger) : null,
                                  ),
                                  h('div', { style: STYLE.meta }, meta.join(' · ')),
                                  h('div', { style: STYLE.mono }, session.id),
                                  rowError ? h('div', { style: STYLE.error }, rowError) : null,
                                ),
                                h(
                                  'div',
                                  { style: STYLE.inline },
                                  h(FolderButton, {
                                    disabled: typeof openPath !== 'string' || openPath.length === 0,
                                    busy: openingId === session.id,
                                    title: openPath ? t('openFolder') : t('noFolderPath'),
                                    onClick: () => openFolder(session),
                                  }),
                                  h('button', {
                                    type: 'button',
                                    disabled: session.live === true || busy,
                                    style: {
                                      ...STYLE.button,
                                      ...STYLE.dangerGhost,
                                      ...(session.live === true || busy ? STYLE.disabled : {}),
                                    },
                                    onClick: () => prepareDelete(session.id, [session.id], t('confirmSingleTitle', { title })),
                                  }, isPreparingHere ? t('preparing') : t('delete')),
                                ),
                              ),
                              isConfirmingHere
                                ? h(ConfirmPanel, {
                                    plan: pendingConfirm.plan,
                                    title: pendingConfirm.title,
                                    deleting,
                                    error: actionError,
                                    onConfirm: confirmDeleteNow,
                                    onCancel: cancelConfirm,
                                  })
                                : null,
                            )
                          }),
                        ),

              visibleSessions.length > displaySessions.length
                ? h('button', {
                    type: 'button',
                    style: { ...STYLE.button, marginTop: 10 },
                    onClick: () => setSessionLimit((value) => value + SESSION_PAGE),
                  }, t('showMoreSessions', { count: visibleSessions.length - displaySessions.length }))
                : null,
            ),
          ),

          unsupportedBackend !== 'sqlite'
            ? h(OrphanMaintenanceCard, {
                disabled: busy,
                onCleaned: async () => {
                  await refreshClientSessions()
                  await load()
                },
              })
            : null,
        )
      }

      /* 1. Settings → Session cleanup (batch management) */
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'session-cleaner',
        order: 30,
        label: () => t('navLabel'),
      }, CleanupPage))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'session-cleaner',
      }, TrashIcon))

      /* 2. Sidebar `...` / right-click context menu shortcut (archived Sessions only) */
      if (typeof ctx.inject === 'function') {
        ctx.inject(['contextMenus', 'workspaces'], (scope) => {
          scope.slots.inject('contextMenu.icon', () => scope.slots.register({
            name: 'contextMenu.icon',
            key: 'session-cleaner.delete',
          }, TrashIcon))

          scope.effect(() => scope.contextMenus.register({
            id: 'session-cleaner.delete',
            target: 'session',
            order: 650,
            observe: () => [
              scope.workspaces.list,
              ctx.locale,
              ...(typeof ctx.sessions?.list?.subscribe === 'function' ? [ctx.sessions.list] : []),
              deferredStore,
            ],
            resolve: ({ sessionId, displayTitle }) => {
              const archivedIds = scope.workspaces.list.getSnapshot()?.archivedSessionIds ?? []
              if (!archivedIds.includes(sessionId)) return []
              if (deferredStore.getSnapshot().has(sessionId)) return []
              const running = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.running === true
              return [{
                id: 'delete-permanently',
                label: t('menuDelete'),
                icon: { key: 'session-cleaner.delete' },
                danger: true,
                afterContent: true,
                disabled: running,
                run: () => {
                  quickDeleteStore.set({
                    sessionId,
                    displayTitle: displayTitle || t('untitled'),
                    notify: typeof scope.contextMenus.notify === 'function' ? scope.contextMenus.notify : null,
                  })
                },
              }]
            },
          }), 'session-cleaner: sidebar session delete menu')

          scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay',
            id: 'session-cleaner.quick-delete',
          }, QuickDeleteOverlay))

          scope.effect(() => () => {
            quickDeleteStore.set(null)
          }, 'session-cleaner: quick-delete modal cleanup')
        })
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply,
    }
  },
})
