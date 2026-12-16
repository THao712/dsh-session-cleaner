/**
 * Harness Git worktree & temporary branch cleanup helpers.
 *
 * Strictly scoped to checkouts created by `@deepseek-ai/dsh-experimental-worktree`
 * (`plugin:worktree/created` with `owned: true`) inside the configured pool
 * (default `<repo>/.agents/worktrees/<name>`). Never touches a repository's
 * primary checkout, primary `.git/` directory, or shared worktrees.
 */
import { execFile } from 'node:child_process'
import { lstat, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const TEST_HOOKS = Symbol.for('dsh.session-cleaner.test-hooks')
const PROTECTED_BRANCHES = new Set(['main', 'master'])

function hasUnsafeText(value) {
  return typeof value !== 'string' || value.length === 0 || /[\0\r\n]/.test(value)
}

function isValidRelativePool(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.includes('\\') || value.includes(':') || /[\0\r\n]/.test(value)) return false
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

async function realpathSafe(targetPath) {
  try {
    return await realpath(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

export function configuredWorktreeSettings(ctx) {
  let poolRelative = '.agents/worktrees'
  let namePrefix = 'dsh-'
  try {
    const config = typeof ctx?.get === 'function' ? ctx.get('worktrees')?.config : undefined
    if (config && typeof config === 'object') {
      if (isValidRelativePool(config.directory)) poolRelative = config.directory
      if (typeof config.namePrefix === 'string' && config.namePrefix.length > 0 && !/[\0\r\n\\:]/.test(config.namePrefix)) {
        namePrefix = config.namePrefix
      }
    }
  } catch {
    /* optional worktree service unavailable; keep defaults */
  }
  return { poolRelative, namePrefix }
}

/**
 * Extract worktree creation records owned (or inherited) by a Session.
 */
export function extractWorktreeCreations(events, inheritedEventCount = 0) {
  if (!Array.isArray(events)) return []
  const byPath = new Map()
  const baseInherited = Number.isInteger(inheritedEventCount) && inheritedEventCount >= 0 ? inheritedEventCount : 0
  for (const event of events) {
    if (event?.ignorable !== true || event?.type !== 'plugin:worktree/created') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (hasUnsafeText(data.path) || hasUnsafeText(data.branch) || hasUnsafeText(data.baseCommit) || hasUnsafeText(data.repositoryRoot)) {
      continue
    }
    const owned = typeof event.seq === 'number' ? event.seq >= baseInherited : baseInherited === 0
    const normalizedPath = resolve(data.path)
    const key = process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
    const existing = byPath.get(key)
    if (existing === undefined || (!existing.owned && owned)) {
      byPath.set(key, {
        path: normalizedPath,
        rawPath: data.path,
        branch: data.branch,
        baseCommit: data.baseCommit,
        repositoryRoot: resolve(data.repositoryRoot),
        owned,
      })
    }
  }
  return [...byPath.values()]
}

/**
 * Extract all checkout paths created or entered by a Session so surviving
 * Sessions protect any shared worktree from deletion.
 */
export function extractWorktreeReferences(events) {
  if (!Array.isArray(events)) return []
  const refs = new Set()
  for (const event of events) {
    if (event?.ignorable !== true) continue
    if (event?.type !== 'plugin:worktree/created' && event?.type !== 'plugin:worktree/entered') continue
    const targetPath = event.data?.path
    if (!hasUnsafeText(targetPath)) refs.add(resolve(targetPath))
  }
  return [...refs]
}

export async function runGit(cwd, args, options = {}) {
  const hook = globalThis[TEST_HOOKS]?.gitCommand
  if (typeof hook === 'function') {
    const hooked = await hook({ cwd, args, options })
    if (hooked !== undefined) {
      if (hooked.exitCode !== 0 && options.allowFailure !== true) {
        throw new Error(hooked.stderr?.trim() || `git ${args[0]} failed with code ${hooked.exitCode}`)
      }
      return hooked
    }
  }
  try {
    const result = await execFileAsync('git', ['-C', cwd, ...args], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 15000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        LC_ALL: 'C',
      },
    })
    return { exitCode: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  } catch (error) {
    if (options.allowFailure === true && Number.isInteger(error?.code)) {
      return {
        exitCode: error.code,
        stdout: typeof error.stdout === 'string' ? error.stdout : '',
        stderr: typeof error.stderr === 'string' ? error.stderr : '',
      }
    }
    const detail = typeof error?.stderr === 'string' && error.stderr.trim().length > 0
      ? error.stderr.trim()
      : error instanceof Error
        ? error.message
        : String(error)
    throw new Error(`git ${args[0]} failed: ${detail}`)
  }
}

export function parseWorktreePorcelain(stdout) {
  const entries = []
  let current = null
  const flush = () => {
    if (current !== null) {
      entries.push({ ...current, isPrimary: entries.length === 0 })
      current = null
    }
  }
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.length === 0) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      const wtPath = line.slice('worktree '.length)
      current = {
        worktree: resolve(wtPath),
        rawWorktree: wtPath,
        head: null,
        branchRef: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      }
      continue
    }
    if (current === null) continue
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length)
    else if (line.startsWith('branch ')) current.branchRef = line.slice('branch '.length)
    else if (line === 'bare') current.bare = true
    else if (line === 'detached') current.detached = true
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true
  }
  flush()
  return entries
}

function parsePorcelainStatusZ(stdout) {
  const tokens = String(stdout ?? '').split('\0').filter((part) => part.length > 0)
  const files = []
  let dirtyCount = 0
  for (let i = 0; i < tokens.length; i += 1) {
    dirtyCount += 1
    const token = tokens[i]
    const code = token.slice(0, 2)
    const file = token.length > 3 ? token.slice(3) : token
    if (files.length < 10) files.push(file)
    // Rename/copy entries include a second NUL-terminated original path token.
    if ((code[0] === 'R' || code[0] === 'C') && i + 1 < tokens.length) i += 1
  }
  return { dirtyCount, files }
}

async function resolveRepoContext(repositoryRoot, helpers, repoCache) {
  const key = helpers.pathKey(repositoryRoot)
  if (repoCache.has(key)) return repoCache.get(key)

  const repoInfo = await helpers.lstatSafe(repositoryRoot)
  if (repoInfo === undefined || !repoInfo.isDirectory() || repoInfo.isSymbolicLink()) {
    const invalid = { valid: false, reason: 'repository directory is missing or invalid' }
    repoCache.set(key, invalid)
    return invalid
  }

  let topOut
  try {
    topOut = await runGit(repositoryRoot, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    const invalid = { valid: false, reason: error instanceof Error ? error.message : String(error) }
    repoCache.set(key, invalid)
    return invalid
  }
  const actualTop = resolve(topOut.stdout.trim())
  const canonicalExpected = await realpathSafe(repositoryRoot)
  const canonicalActual = await realpathSafe(actualTop)
  if (!helpers.samePath(actualTop, repositoryRoot) && !helpers.samePath(canonicalActual, canonicalExpected)) {
    const invalid = { valid: false, reason: 'repository root no longer matches git toplevel' }
    repoCache.set(key, invalid)
    return invalid
  }

  const listOut = await runGit(repositoryRoot, ['worktree', 'list', '--porcelain'])
  const entries = parseWorktreePorcelain(listOut.stdout)
  const headRefRes = await runGit(repositoryRoot, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
  const primaryBranchRef = headRefRes.exitCode === 0 ? headRefRes.stdout.trim() : null

  const resolved = {
    valid: true,
    repositoryRoot: canonicalActual,
    entries,
    primaryBranchRef,
  }
  repoCache.set(key, resolved)
  return resolved
}

function pathMatchesSurviving(candidatePath, survivingPaths, helpers) {
  for (const surviving of survivingPaths) {
    if (helpers.samePath(surviving, candidatePath) || helpers.isInside(surviving, candidatePath)) {
      return true
    }
  }
  return false
}

async function inspectBranch(repoRoot, worktreePath, branch, baseCommit, entries, primaryBranchRef, helpers) {
  const branchRef = `refs/heads/${branch}`
  const existsRes = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', branchRef], { allowFailure: true })
  if (existsRes.exitCode !== 0) {
    return {
      branchExists: false,
      branchCheckedOutElsewhere: false,
      branchProtected: false,
      branchDeletableByDefault: false,
      branchRequiresForce: false,
      unmergedCommits: 0,
    }
  }

  const checkedOutElsewhere = primaryBranchRef === branchRef || entries.some(
    (entry) => !helpers.samePath(entry.worktree, worktreePath) && entry.branchRef === branchRef,
  )
  const branchProtected = PROTECTED_BRANCHES.has(branch)
  if (checkedOutElsewhere || branchProtected) {
    return {
      branchExists: true,
      branchCheckedOutElsewhere: checkedOutElsewhere,
      branchProtected,
      branchDeletableByDefault: false,
      branchRequiresForce: false,
      unmergedCommits: 0,
    }
  }

  const mergedRes = await runGit(repoRoot, ['merge-base', '--is-ancestor', branchRef, 'HEAD'], { allowFailure: true })
  if (mergedRes.exitCode === 0) {
    return {
      branchExists: true,
      branchCheckedOutElsewhere: false,
      branchProtected: false,
      branchDeletableByDefault: true,
      branchRequiresForce: false,
      unmergedCommits: 0,
    }
  }

  const aheadRes = await runGit(repoRoot, ['rev-list', '--count', `${baseCommit}..${branchRef}`], { allowFailure: true })
  const aheadCount = aheadRes.exitCode === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) : Number.NaN
  if (Number.isInteger(aheadCount) && aheadCount === 0) {
    return {
      branchExists: true,
      branchCheckedOutElsewhere: false,
      branchProtected: false,
      branchDeletableByDefault: true,
      branchRequiresForce: false,
      unmergedCommits: 0,
    }
  }

  const headAheadRes = await runGit(repoRoot, ['rev-list', '--count', `HEAD..${branchRef}`], { allowFailure: true })
  const headAhead = headAheadRes.exitCode === 0 ? Number.parseInt(headAheadRes.stdout.trim(), 10) : 1
  return {
    branchExists: true,
    branchCheckedOutElsewhere: false,
    branchProtected: false,
    branchDeletableByDefault: false,
    branchRequiresForce: true,
    unmergedCommits: Number.isInteger(headAhead) && headAhead > 0 ? headAhead : (Number.isInteger(aheadCount) && aheadCount > 0 ? aheadCount : 1),
  }
}

/**
 * Inspect owned worktree candidates for deletion safety, size, dirty files, and branch merge status.
 */
export async function inspectWorktrees(ctx, ownedCandidates, survivingPaths, helpers, warnings) {
  if (!Array.isArray(ownedCandidates) || ownedCandidates.length === 0) return []
  const { poolRelative } = configuredWorktreeSettings(ctx)
  const deduped = new Map()
  for (const item of ownedCandidates) {
    const key = helpers.pathKey(item.path)
    let grouped = deduped.get(key)
    if (grouped === undefined) {
      grouped = {
        path: resolve(item.path),
        branch: item.branch,
        baseCommit: item.baseCommit,
        repositoryRoot: resolve(item.repositoryRoot),
        sessionIds: [item.sessionId],
      }
      deduped.set(key, grouped)
    } else if (!grouped.sessionIds.includes(item.sessionId)) {
      grouped.sessionIds.push(item.sessionId)
    }
  }

  const repoCache = new Map()
  const results = []

  for (const candidate of deduped.values()) {
    const repoCtx = await resolveRepoContext(candidate.repositoryRoot, helpers, repoCache)
    if (!repoCtx.valid) {
      warnings.push(`Worktree ${candidate.path}: skipped (${repoCtx.reason}).`)
      continue
    }

    const poolAbs = resolve(repoCtx.repositoryRoot, poolRelative)
    if (
      !helpers.isInside(poolAbs, repoCtx.repositoryRoot) ||
      !helpers.isInside(candidate.path, poolAbs) ||
      helpers.samePath(candidate.path, poolAbs) ||
      helpers.samePath(candidate.path, repoCtx.repositoryRoot)
    ) {
      warnings.push(`Worktree ${candidate.path}: skipped because it lies outside the configured worktree pool (${poolAbs}).`)
      continue
    }

    if (await helpers.hasSymlinkAncestor(candidate.path, repoCtx.repositoryRoot)) {
      warnings.push(`Worktree ${candidate.path}: skipped because its path crosses a symlink or junction.`)
      continue
    }

    const pathInfo = await helpers.lstatSafe(candidate.path)
    if (pathInfo !== undefined && pathInfo.isSymbolicLink()) {
      warnings.push(`Worktree ${candidate.path}: skipped because the checkout directory is a symlink.`)
      continue
    }

    const registration = repoCtx.entries.find(
      (entry) => !entry.isPrimary && helpers.samePath(entry.worktree, candidate.path),
    )

    if (pathMatchesSurviving(candidate.path, survivingPaths, helpers)) {
      const bytes = pathInfo !== undefined && pathInfo.isDirectory() ? await helpers.sizeOfDirectory(candidate.path) : 0
      results.push({
        ...candidate,
        repositoryRoot: repoCtx.repositoryRoot,
        poolAbs,
        status: 'shared',
        bytes,
        dirtyCount: 0,
        dirtyFiles: [],
        hasSubmodules: false,
        branchExists: false,
        branchDeletableByDefault: false,
        branchRequiresForce: false,
        unmergedCommits: 0,
        deletableByDefault: false,
        requiresForce: false,
      })
      continue
    }

    const branchState = await inspectBranch(
      repoCtx.repositoryRoot,
      candidate.path,
      candidate.branch,
      candidate.baseCommit,
      repoCtx.entries,
      repoCtx.primaryBranchRef,
      helpers,
    )

    if (pathInfo !== undefined && pathInfo.isDirectory() && registration !== undefined) {
      if (registration.locked) {
        const bytes = await helpers.sizeOfDirectory(candidate.path)
        results.push({
          ...candidate,
          repositoryRoot: repoCtx.repositoryRoot,
          poolAbs,
          status: 'locked',
          bytes,
          dirtyCount: 0,
          dirtyFiles: [],
          hasSubmodules: false,
          ...branchState,
          deletableByDefault: false,
          requiresForce: false,
        })
        continue
      }

      const gitPointerInfo = await helpers.lstatSafe(resolve(candidate.path, '.git'))
      const hasGitPointer = gitPointerInfo !== undefined && !gitPointerInfo.isSymbolicLink()
      let parsedStatus = { dirtyCount: 1, files: ['(.git pointer missing)'] }
      let hasSubmodules = false
      if (hasGitPointer && !registration.prunable) {
        const statusRes = await runGit(
          candidate.path,
          ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
          { allowFailure: true },
        )
        parsedStatus = statusRes.exitCode === 0
          ? parsePorcelainStatusZ(statusRes.stdout)
          : { dirtyCount: 1, files: ['(status-unreadable)'] }

        const modulesRes = await runGit(candidate.path, ['rev-parse', '--git-path', 'modules'], { allowFailure: true })
        if (modulesRes.exitCode === 0 && modulesRes.stdout.trim().length > 0) {
          const modPath = resolve(candidate.path, modulesRes.stdout.trim())
          hasSubmodules = (await helpers.lstatSafe(modPath)) !== undefined
        }
      }

      const bytes = await helpers.sizeOfDirectory(candidate.path)
      const isClean = hasGitPointer && !registration.prunable && parsedStatus.dirtyCount === 0 && !hasSubmodules && !registration.detached
      results.push({
        ...candidate,
        repositoryRoot: repoCtx.repositoryRoot,
        poolAbs,
        status: isClean ? 'clean' : 'dirty',
        bytes,
        dirtyCount: parsedStatus.dirtyCount,
        dirtyFiles: parsedStatus.files,
        hasSubmodules,
        ...branchState,
        deletableByDefault: isClean,
        requiresForce: !isClean,
      })
      continue
    }

    if (pathInfo === undefined && (registration !== undefined || branchState.branchExists)) {
      const status = registration !== undefined ? 'prunable' : 'branch-only'
      results.push({
        ...candidate,
        repositoryRoot: repoCtx.repositoryRoot,
        poolAbs,
        status,
        bytes: 0,
        dirtyCount: 0,
        dirtyFiles: [],
        hasSubmodules: false,
        ...branchState,
        deletableByDefault: registration !== undefined,
        requiresForce: false,
      })
    }
  }

  return results
}

async function cleanupEmptyPoolDirectories(entry, helpers) {
  const poolInfo = await lstat(entry.poolAbs).catch(() => undefined)
  if (poolInfo === undefined || !poolInfo.isDirectory() || poolInfo.isSymbolicLink()) return
  let entries
  try {
    entries = await readdir(entry.poolAbs, { withFileTypes: true })
  } catch {
    return
  }
  if (entries.length === 1 && entries[0].name === '.gitignore' && entries[0].isFile() && !entries[0].isSymbolicLink()) {
    const gitignorePath = resolve(entry.poolAbs, '.gitignore')
    try {
      const text = await readFile(gitignorePath, 'utf8')
      if (/^\*\r?\n?$/.test(text)) {
        await unlink(gitignorePath)
        entries = []
      }
    } catch {
      return
    }
  }
  if (entries.length === 0) {
    try {
      await rmdir(entry.poolAbs)
    } catch {
      return
    }
    const parent = dirname(entry.poolAbs)
    if (basename(parent) === '.agents' && helpers.samePath(dirname(parent), entry.repositoryRoot)) {
      try {
        await rmdir(parent)
      } catch {
        /* .agents still holds skills or other directories */
      }
    }
  }
}

/**
 * Remove an inspected worktree checkout, prune git metadata, delete eligible local branch,
 * and clean up empty `.agents/worktrees` directories.
 */
export async function removeWorktreeEntry(entry, helpers, options = {}) {
  const force = options.force === true
  const outcome = {
    worktreeRemoved: false,
    branchRemoved: false,
    pruned: false,
    bytes: 0,
    skipped: false,
    skippedReason: undefined,
  }

  if (
    !helpers.isInside(entry.poolAbs, entry.repositoryRoot) ||
    !helpers.isInside(entry.path, entry.poolAbs) ||
    helpers.samePath(entry.path, entry.poolAbs) ||
    helpers.samePath(entry.path, entry.repositoryRoot)
  ) {
    throw new Error('refusing to delete a worktree outside the repository worktree pool')
  }
  if (await helpers.hasSymlinkAncestor(entry.path, entry.repositoryRoot)) {
    throw new Error('refusing to delete a worktree reached through a symlink or junction')
  }

  if (entry.status === 'shared' || entry.status === 'locked') {
    outcome.skipped = true
    outcome.skippedReason = entry.status
    return outcome
  }

  if (entry.status === 'clean') {
    await runGit(entry.repositoryRoot, ['worktree', 'remove', '--', entry.path])
    outcome.worktreeRemoved = true
    outcome.bytes = entry.bytes || 0
  } else if (entry.status === 'dirty') {
    if (force) {
      await runGit(entry.repositoryRoot, ['worktree', 'remove', '--force', '--', entry.path])
      outcome.worktreeRemoved = true
      outcome.bytes = entry.bytes || 0
    } else {
      outcome.skipped = true
      outcome.skippedReason = 'dirty'
    }
  }

  if (outcome.worktreeRemoved || entry.status === 'prunable') {
    await runGit(entry.repositoryRoot, ['worktree', 'prune'], { allowFailure: true })
    outcome.pruned = true
  }

  const branchRef = `refs/heads/${entry.branch}`
  if (entry.branchExists && !entry.branchCheckedOutElsewhere && !entry.branchProtected) {
    const canDeleteSafe = entry.branchDeletableByDefault
    const canDeleteForce = entry.branchRequiresForce && force
    if (canDeleteSafe || canDeleteForce) {
      const listRes = await runGit(entry.repositoryRoot, ['worktree', 'list', '--porcelain'], { allowFailure: true })
      const stillCheckedOut = listRes.exitCode === 0 && parseWorktreePorcelain(listRes.stdout).some(
        (wt) => wt.branchRef === branchRef,
      )
      if (!stillCheckedOut) {
        const flag = canDeleteSafe ? '-d' : '-D'
        const delRes = await runGit(entry.repositoryRoot, ['branch', flag, '--', entry.branch], { allowFailure: true })
        if (delRes.exitCode === 0) outcome.branchRemoved = true
      }
    }
  }

  await cleanupEmptyPoolDirectories(entry, helpers)
  return outcome
}
