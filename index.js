/**
 * Session Cleanup — Host half.
 *
 * Permanently deletes archived DeepSeek Harness Sessions (Session logs,
 * projection checkpoints, exclusive attachments, spilled tool output, and
 * archive/workspace bookkeeping) while leaving every file produced in user
 * workspaces completely untouched.
 *
 * All authority stays on the Host: the browser only submits Session ids and
 * confirmation, never filesystem paths.
 */
import { createHash, randomBytes } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path'
import {
  lstat,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'

import {
  extractWorktreeCreations,
  extractWorktreeReferences,
  inspectWorktrees,
  removeWorktreeEntry,
} from './lib/worktrees.js'

/** Cordis function-plugin name. */
export const name = 'session-cleaner'

/** Every service the cleanup engine needs; the UI is useless without them. */
export const inject = [
  'webServer',
  'connection',
  'sessionPersistence',
  'sessionQuery',
  'workspaceRegistry',
  'sessions',
  'agents',
  'storageDomain',
]

const ROUTE_PATH = '/dsh-session-cleaner/api'
const MAX_BODY_BYTES = 1024 * 1024
const MAX_SESSIONS_PER_REQUEST = 200
const MAX_REFERENCE_SESSIONS = 400
const SCAN_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_SCAN_CACHE = 200
const PLAN_TOKEN_TTL_MS = 15 * 60 * 1000
const MAX_PLAN_TOKENS = 50
const PAGE_EVENTS = 500
const MAX_EVENTS_PER_SESSION = 100000
const MAX_LOG_SCAN_ENTRIES = 50000
const PENDING_FILE = 'session-cleaner-pending.json'
const LOCK_FILE = 'session-cleaner.lock'
const LOCK_INCOMPLETE_STALE_MS = 30000
const LOCK_RETRY_DELAY_MS = 100
const REWIND_DIR_NAME = 'rewind-snapshots'
const LEGACY_JOURNAL_FILE = 'session-cleaner-journal.json'
const LEGACY_JOURNAL_HISTORY_DIR = 'session-cleaner-journal-history'
const STALE_TEMP_PREFIX_RE = /^dsh-(?:spill|workspace-changes|subprocess|subprocess-launch|acl-skill)-[A-Za-z0-9_-]{6,}$/
const DEFAULT_STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1000
const CORDIS_EFFECT_SYMBOL = Symbol.for('cordis.effect')
const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
const UNLOAD_TIMEOUT_MS = 10000
const ORPHAN_CATEGORIES = [
  'orphanSubagents',
  'orphanCheckpoints',
  'orphanRewindSnapshots',
  'orphanAttachments',
  'requestImageCache',
  'staleTempDirs',
  'legacyJournals',
]

/* ------------------------------------------------------------------------- *
 * Test-only seam & small filesystem helpers
 * ------------------------------------------------------------------------- */

const TEST_HOOKS = Symbol.for('dsh.session-cleaner.test-hooks')

function testHook(hookName) {
  const hooks = globalThis[TEST_HOOKS]
  if (hooks === null || typeof hooks !== 'object') return undefined
  const hook = hooks[hookName]
  return typeof hook === 'function' ? hook : undefined
}

function injectedFsError(operation, path) {
  const factory = testHook('fsError')
  if (factory === undefined) return undefined
  const error = factory(operation, path)
  return error instanceof Error ? error : undefined
}

function errorCode(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : 'UNKNOWN'
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error)
}

function describeFsError(error) {
  const code = errorCode(error)
  if (code === 'ENOENT') return 'not found'
  if (code === 'EACCES' || code === 'EPERM') return `permission denied (${code})`
  return `${formatError(error)} (${code})`
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

async function lstatSafe(path) {
  try {
    return await lstat(path)
  } catch {
    return undefined
  }
}

async function lstatResult(path) {
  const injected = injectedFsError('lstat', path)
  if (injected !== undefined) return { error: injected }
  try {
    return { info: await lstat(path) }
  } catch (error) {
    return { error }
  }
}

async function isRealDirectory(path) {
  const info = await lstatSafe(path)
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink()
}

async function sizeOfFile(path) {
  const info = await lstatSafe(path)
  return info !== undefined && info.isFile() && !info.isSymbolicLink() ? info.size : 0
}

async function sizeOfDirectory(path, budget = 50000) {
  let total = 0
  let seen = 0
  const stack = [path]
  while (stack.length > 0 && seen < budget) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen > budget) break
      if (entry.isSymbolicLink()) continue
      const child = join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else if (entry.isFile()) total += await sizeOfFile(child)
    }
  }
  return total
}

async function listNamesResult(path) {
  const injected = injectedFsError('listNames', path)
  if (injected !== undefined) return { error: injected }
  try {
    const entries = await readdir(path, { withFileTypes: true })
    return { names: entries.filter((entry) => entry.isFile()).map((entry) => entry.name) }
  } catch (error) {
    return { error }
  }
}

async function readJsonFileDetailed(path) {
  try {
    return { value: JSON.parse(await readFile(path, 'utf8')) }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { missing: true }
    return { error }
  }
}

async function writeJsonAtomic(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    try {
      await unlink(temporary)
    } catch {
      /* no temporary file to clean */
    }
    throw error
  }
}

function isInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

function pathKey(path) {
  const normal = resolve(path)
  return process.platform === 'win32' ? normal.toLowerCase() : normal
}

/**
 * Reject paths that cross a symlink or Windows junction inside a trusted root.
 */
async function hasSymlinkAncestor(path, boundary) {
  if (typeof path !== 'string' || typeof boundary !== 'string') return false
  const stop = resolve(boundary)
  let current = resolve(path)
  if (!isInside(current, stop)) return false
  while (isInside(current, stop)) {
    const parent = dirname(current)
    if (samePath(parent, stop)) break
    const info = await lstatSafe(parent)
    if (info !== undefined && info.isSymbolicLink()) return true
    current = parent
  }
  return false
}

const worktreeHelpers = {
  pathKey,
  samePath,
  isInside,
  lstatSafe,
  sizeOfDirectory,
  hasSymlinkAncestor,
}

async function isSqlitePersistence(ctx) {
  const service = ctx?.sessionPersistence
  if (service?.kind === 'sqlite') return true
  if (service?.kind === 'jsonl') return false
  const ctorName = service?.constructor?.name
  if (ctorName === 'SqliteSessionPersistence') return true
  if (ctorName === 'JsonlSessionPersistence') return false
  const dbPath = join(persistenceRoot(ctx), '.segments', 'sessions.sqlite')
  const info = await lstatSafe(dbPath)
  return info !== undefined && info.isFile() && !info.isSymbolicLink()
}

function persistenceCapabilities(ctx) {
  const service = ctx?.sessionPersistence
  if (service === undefined || service === null || typeof service.capabilities !== 'function') {
    return undefined
  }
  try {
    const caps = service.capabilities()
    return caps !== null && typeof caps === 'object' ? caps : undefined
  } catch {
    return undefined
  }
}

function supportsNativeDeletion(ctx) {
  const caps = persistenceCapabilities(ctx)
  return caps?.delete === true && typeof ctx?.sessionPersistence?.reserveDeletion === 'function'
}

async function unsupportedPersistenceBackend(ctx) {
  if (supportsNativeDeletion(ctx)) return null
  const caps = persistenceCapabilities(ctx)
  if (caps?.delete === false) {
    return (await isSqlitePersistence(ctx)) ? 'sqlite' : 'unsupported'
  }
  return (await isSqlitePersistence(ctx)) ? 'sqlite' : null
}

async function assertSupportedPersistence(ctx) {
  const backend = await unsupportedPersistenceBackend(ctx)
  if (backend === 'sqlite') {
    throw new HttpError(
      409,
      'sqlite-backend-unsupported',
      'This Harness profile uses SQLite session persistence (.segments/sessions.sqlite), which does not support deleting Sessions.',
    )
  }
  if (backend === 'unsupported') {
    throw new HttpError(
      409,
      'persistence-delete-unsupported',
      'This Harness session persistence backend does not support deleting Sessions.',
    )
  }
}

function isCascadedChildOrigin(origin) {
  return origin === 'subagent' || origin === 'side'
}

/**
 * Collect descendant Sessions whose `header.origin` is `'subagent'` or `'side'`.
 * Manual user forks (`origin !== 'subagent' && origin !== 'side'`) are never cascaded.
 */
function collectSubagentDescendants(rootIds, snapshots) {
  const childrenByParent = new Map()
  const snapshotBySubagentId = new Map()
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (!isCascadedChildOrigin(header?.origin)) continue
    if (!isSafeSessionId(header.id) || typeof header.parentSession !== 'string') continue
    let list = childrenByParent.get(header.parentSession)
    if (list === undefined) {
      list = []
      childrenByParent.set(header.parentSession, list)
    }
    list.push(snapshot)
    snapshotBySubagentId.set(header.id, snapshot)
  }

  const subagentIds = []
  const rootParentBySubagent = new Map()
  const subagentsByParent = new Map()
  const seen = new Set(rootIds)
  const queue = []

  for (const rootId of rootIds) {
    subagentsByParent.set(rootId, [])
    queue.push(rootId)
  }

  while (queue.length > 0) {
    const parentId = queue.shift()
    const rootParent = subagentsByParent.has(parentId) ? parentId : rootParentBySubagent.get(parentId)
    const children = childrenByParent.get(parentId)
    if (children === undefined || rootParent === undefined) continue
    for (const child of children) {
      const childId = child.header.id
      if (seen.has(childId)) continue
      seen.add(childId)
      subagentIds.push(childId)
      rootParentBySubagent.set(childId, rootParent)
      subagentsByParent.get(rootParent).push(childId)
      queue.push(childId)
    }
  }

  return { subagentIds, rootParentBySubagent, subagentsByParent, snapshotBySubagentId }
}

/**
 * A Session in `ctx.sessions` only means it is loaded in this Host process.
 * Archiving can leave an idle Agent published; only `status === 'running'`
 * indicates active work that must block deletion.
 */
function isAgentRunning(ctx, id) {
  try {
    return ctx.agents.get(id)?.status === 'running'
  } catch {
    return false
  }
}

function isSessionOpen(ctx, id) {
  return ctx.sessions.get(id) !== undefined
}

function isAgentLoaded(ctx, id) {
  try {
    return ctx.agents?.get?.(id) !== undefined
  } catch {
    return false
  }
}

function addFiberCandidate(fibers, seen, fiber) {
  if (fiber === null || fiber === undefined || typeof fiber !== 'object') return
  if (seen.has(fiber)) return
  seen.add(fiber)
  fibers.push(fiber)
}

function collectCandidateFibers(ctx) {
  const fibers = []
  const seen = new Set()
  const getService = typeof ctx?.get === 'function' ? (name) => ctx.get(name) : () => undefined
  const getImpl = typeof ctx?.reflect?._getImpl === 'function'
    ? (name) => ctx.reflect._getImpl(name)
    : () => undefined
  for (const serviceName of ['sessionController', 'subagents', 'subagentManager', 'agentLoop']) {
    try {
      addFiberCandidate(fibers, seen, getImpl(serviceName)?.ctx?.fiber)
    } catch {
      /* optional service impl unavailable */
    }
    try {
      addFiberCandidate(fibers, seen, getService(serviceName)?.ctx?.fiber)
    } catch {
      /* optional service unavailable */
    }
  }
  try {
    addFiberCandidate(fibers, seen, ctx?.fiber)
  } catch {
    /* optional caller fiber unavailable */
  }
  try {
    addFiberCandidate(fibers, seen, ctx?.[CORDIS_ROOT_SYMBOL]?.fiber)
  } catch {
    /* optional root fiber unavailable */
  }
  try {
    const registry = ctx?.registry
    if (registry !== null && typeof registry === 'object' && typeof registry.values === 'function') {
      for (const runtime of registry.values()) {
        const runtimeFibers = runtime?.fibers
        if (runtimeFibers !== null && runtimeFibers !== undefined && typeof runtimeFibers[Symbol.iterator] === 'function') {
          for (const fiber of runtimeFibers) {
            addFiberCandidate(fibers, seen, fiber)
          }
        }
      }
    }
  } catch {
    /* optional Cordis registry unavailable */
  }
  return fibers
}

function findEffectDisposer(fiber, targetLabel) {
  const disposables = fiber?._disposables
  if (disposables === null || disposables === undefined || typeof disposables[Symbol.iterator] !== 'function') {
    return undefined
  }
  for (const disposable of disposables) {
    if (typeof disposable === 'function' && disposable[CORDIS_EFFECT_SYMBOL]?.label === targetLabel) {
      return disposable
    }
  }
  return undefined
}

function findAgentLifecycleDisposer(ctx, id) {
  const fibers = collectCandidateFibers(ctx)
  const lifecycleLabel = `agentLoop.lifecycle(${id})`
  for (const fiber of fibers) {
    const disposer = findEffectDisposer(fiber, lifecycleLabel)
    if (disposer !== undefined) return disposer
  }
  const scopeLabel = `agentLoop.scope(${id})`
  for (const fiber of fibers) {
    const disposer = findEffectDisposer(fiber, scopeLabel)
    if (disposer !== undefined) return disposer
  }
  return undefined
}

function canUnloadOpenSession(ctx, id) {
  if (typeof ctx.agents?.dispose === 'function') return true
  try {
    if (typeof ctx.agents?.get?.(id)?.dispose === 'function') return true
  } catch {
    /* ignore lookup errors */
  }
  return findAgentLifecycleDisposer(ctx, id) !== undefined
}

async function withTimeout(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${ms}ms`))
        }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function unloadOpenSession(ctx, id) {
  if (isAgentRunning(ctx, id)) {
    return { unloaded: false, reason: 'running' }
  }
  if (!isSessionOpen(ctx, id) && !isAgentLoaded(ctx, id)) {
    return { unloaded: true, reason: 'already-unloaded' }
  }
  let action
  if (typeof ctx.agents?.dispose === 'function') {
    action = () => ctx.agents.dispose(id)
  } else {
    let agentDispose
    try {
      const agent = ctx.agents?.get?.(id)
      if (typeof agent?.dispose === 'function') agentDispose = () => agent.dispose()
    } catch {
      agentDispose = undefined
    }
    if (agentDispose !== undefined) {
      action = agentDispose
    } else {
      const disposer = findAgentLifecycleDisposer(ctx, id)
      if (disposer !== undefined) action = () => disposer()
    }
  }
  if (action === undefined) {
    return { unloaded: false, reason: 'unavailable' }
  }
  let caughtError
  try {
    await withTimeout(action(), UNLOAD_TIMEOUT_MS, `unloading Session ${id}`)
  } catch (error) {
    caughtError = error
  }
  if (!isSessionOpen(ctx, id) && !isAgentLoaded(ctx, id)) {
    return { unloaded: true }
  }
  if (caughtError !== undefined) {
    return { unloaded: false, reason: 'failed', error: caughtError }
  }
  return { unloaded: false, reason: 'still-loaded' }
}

function isSafeSessionId(id) {
  return typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 200 &&
    id !== '.' &&
    id !== '..' &&
    /^[A-Za-z0-9._-]+$/.test(id)
}

/* ------------------------------------------------------------------------- *
 * Session-persistence path derivation & verification
 * ------------------------------------------------------------------------- */

function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function homeDirectory() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0 && isAbsolute(fromEnv)) return resolve(fromEnv)
  return join(homedir(), '.dsh')
}

function persistenceRoot(ctx) {
  const service = ctx.sessionPersistence
  if (service !== undefined && typeof service.root === 'string' && isAbsolute(service.root)) {
    return resolve(service.root)
  }
  return join(homeDirectory(), 'sessions')
}

function projectionCachePath(id) {
  if (!isSafeSessionId(id)) throw new Error('unsafe Session id for the projection cache path')
  return join(homeDirectory(), 'storages', 'session_projcache', 'sessions', `${id}.json`)
}

function isSessionLogName(fileName) {
  return /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(fileName)
}

async function existingSessionDirectoryResult(project, encoded) {
  const projectInfo = await lstatResult(project)
  if (projectInfo.error !== undefined) {
    if (errorCode(projectInfo.error) === 'ENOENT') return { missing: true }
    return { error: projectInfo.error }
  }
  if (!projectInfo.info.isDirectory() || projectInfo.info.isSymbolicLink()) return { missing: true }
  const candidate = join(project, encoded)
  const candidateInfo = await lstatResult(candidate)
  if (candidateInfo.error !== undefined) {
    if (errorCode(candidateInfo.error) === 'ENOENT') return { missing: true }
    return { error: candidateInfo.error }
  }
  if (!candidateInfo.info.isDirectory() || candidateInfo.info.isSymbolicLink()) return { missing: true }
  const names = await listNamesResult(candidate)
  if (names.error !== undefined) return { error: names.error }
  if (!names.names.some(isSessionLogName)) return { missing: true }
  return { directory: candidate }
}

/**
 * Distinguishes "log directory is confirmed missing" (ENOENT) from "cannot be
 * inspected" (EACCES/EPERM/I/O). Unreadable logs block checkpoint and archive
 * removal so nothing is silently dropped on permission errors.
 */
async function resolveSessionDirectoryResult(root, header, id) {
  const encoded = encodeSegment(id)
  const candidates = []
  if (typeof header?.cwd === 'string' && header.cwd.length > 0) {
    candidates.push(join(root, projectKey(header.cwd)))
  }
  candidates.push(join(root, '_no-cwd'))
  let readError
  for (const project of candidates) {
    const result = await existingSessionDirectoryResult(project, encoded)
    if (result.directory !== undefined) return { directory: result.directory }
    if (result.error !== undefined && readError === undefined) readError = result.error
  }
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (errorCode(error) === 'ENOENT' && readError === undefined) return { missing: true }
    return { error: readError ?? error }
  }
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const result = await existingSessionDirectoryResult(join(root, entry.name), encoded)
    if (result.directory !== undefined) return { directory: result.directory }
    if (result.error !== undefined && readError === undefined) readError = result.error
  }
  if (readError !== undefined) return { error: readError }
  return { missing: true }
}

function assertOwnedSessionDirectory(root, directory, id) {
  const resolvedRoot = resolve(root)
  const resolvedDirectory = resolve(directory)
  if (basename(resolvedDirectory) !== encodeSegment(id)) {
    throw new Error('refusing to delete a directory that is not named after this Session')
  }
  const parent = dirname(resolvedDirectory)
  const parentIsProject = samePath(parent, resolvedRoot) ||
    (samePath(dirname(parent), resolvedRoot) && isInside(parent, resolvedRoot))
  if (!parentIsProject) {
    throw new Error('refusing to delete a Session directory outside the persistence root')
  }
  if (samePath(resolvedDirectory, resolvedRoot)) {
    throw new Error('refusing to delete the persistence root')
  }
}

async function scanLogDirectory(directory) {
  const hash = createHash('sha256')
  let totalBytes = 0
  let entriesScanned = 0
  let complete = true
  const errors = []

  const visit = async (current, relativeBase) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      complete = false
      errors.push(`${relativeBase || '.'}: ${describeFsError(error)}`)
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entriesScanned >= MAX_LOG_SCAN_ENTRIES) {
        complete = false
        errors.push(`entry limit (${MAX_LOG_SCAN_ENTRIES}) reached`)
        return
      }
      const child = join(current, entry.name)
      const rel = relativeBase.length > 0 ? `${relativeBase}/${entry.name}` : entry.name
      const result = await lstatResult(child)
      if (result.info === undefined) {
        complete = false
        errors.push(`${rel}: ${describeFsError(result.error)}`)
        continue
      }
      const info = result.info
      entriesScanned += 1
      const kind = info.isSymbolicLink()
        ? 'link'
        : info.isDirectory()
          ? 'dir'
          : info.isFile()
            ? 'file'
            : 'other'
      hash.update(`${rel}\0${kind}\0${info.size}\0${Math.round(info.mtimeMs)}\0${Math.round(info.ctimeMs)}\n`)
      if (kind === 'dir') await visit(child, rel)
      else if (kind === 'file') totalBytes += info.size
    }
  }

  await visit(resolve(directory), '')
  return {
    bytes: totalBytes,
    complete,
    errors,
    manifestHash: complete ? hash.digest('hex') : null,
  }
}

/* ------------------------------------------------------------------------- *
 * Session event scan & LRU cache (attachments + worktrees)
 * ------------------------------------------------------------------------- */

async function readEvents(ctx, id) {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const inheritedEventCount = typeof handle.inheritedEventCount === 'number' && handle.inheritedEventCount >= 0
      ? handle.inheritedEventCount
      : 0
    const events = []
    let offset = 0
    while (events.length < MAX_EVENTS_PER_SESSION) {
      const page = await handle.read(offset, PAGE_EVENTS)
      if (page.events.length === 0) break
      for (const event of page.events) events.push(event)
      offset += page.events.length
      if (page.events.length < PAGE_EVENTS) break
    }
    return {
      events,
      truncated: events.length >= MAX_EVENTS_PER_SESSION,
      inheritedEventCount,
    }
  } finally {
    try {
      await handle.close()
    } catch {
      /* an already closed read handle is harmless */
    }
  }
}

function collectAttachments(value, found) {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectAttachments(item, found)
    return
  }
  const attachment = value.attachment
  if (attachment !== null && typeof attachment === 'object' && typeof attachment.attachmentId === 'string') {
    const kind = value.type === 'file' ? 'file' : value.type === 'image' ? 'image' : 'unknown'
    const previous = found.get(attachment.attachmentId)
    if (previous === undefined) {
      found.set(attachment.attachmentId, {
        id: attachment.attachmentId,
        kind,
        name: typeof attachment.name === 'string' ? attachment.name : undefined,
        bytes: typeof attachment.bytes === 'number' ? attachment.bytes : 0,
        mediaType: typeof attachment.mediaType === 'string' ? attachment.mediaType : undefined,
      })
    } else if (previous.kind === 'unknown' && kind !== 'unknown') {
      previous.kind = kind
    }
  }
  for (const key of Object.keys(value)) {
    if (key === 'attachment') continue
    collectAttachments(value[key], found)
  }
}

function extractAttachments(events) {
  const found = new Map()
  for (const event of events) collectAttachments(event?.data, found)
  return found
}

function extractEventArtifacts(events, inheritedEventCount = 0) {
  return {
    attachments: extractAttachments(events),
    worktreeCreations: extractWorktreeCreations(events, inheritedEventCount),
    worktreeRefs: extractWorktreeReferences(events),
  }
}

const sessionScanCache = new Map()

function cachedSessionScan(id, revision) {
  const entry = sessionScanCache.get(id)
  if (entry === undefined) return undefined
  if (entry.revision !== revision) return undefined
  if (Date.now() - entry.time > SCAN_CACHE_TTL_MS) {
    sessionScanCache.delete(id)
    return undefined
  }
  sessionScanCache.delete(id)
  sessionScanCache.set(id, entry)
  return entry.result
}

function rememberSessionScan(id, revision, result) {
  if (typeof revision !== 'string' && typeof revision !== 'number') return
  sessionScanCache.delete(id)
  while (sessionScanCache.size >= MAX_SCAN_CACHE) {
    const oldest = sessionScanCache.keys().next().value
    if (oldest === undefined) break
    sessionScanCache.delete(oldest)
  }
  sessionScanCache.set(id, { revision, result, time: Date.now() })
}

async function scanSessionEvents(ctx, id, revision) {
  const cached = cachedSessionScan(id, revision)
  if (cached !== undefined) return cached
  const read = await readEvents(ctx, id)
  const extracted = extractEventArtifacts(read.events, read.inheritedEventCount)
  const result = {
    ...extracted,
    truncated: read.truncated,
  }
  rememberSessionScan(id, revision, result)
  return result
}

async function indexRemainingSessions(ctx, snapshots, warnings, options = {}) {
  const referenced = new Map()
  const worktreeRefs = new Set()
  let unreadable = false
  let index = 0
  let completed = 0
  const workers = Array.from({ length: Math.min(4, snapshots.length) }, async () => {
    while (index < snapshots.length) {
      const current = snapshots[index]
      index += 1
      try {
        let result
        try {
          const live = ctx.sessions.get(current.header.id)
          if (live !== undefined && typeof live.snapshotEvents === 'function') {
            const events = live.snapshotEvents()
            if (events.length >= MAX_EVENTS_PER_SESSION) {
              throw new Error(`live event log reaches the ${MAX_EVENTS_PER_SESSION}-event scan limit`)
            }
            const inherited = typeof live.inheritedEventCount === 'number' ? live.inheritedEventCount : 0
            result = { ...extractEventArtifacts(events, inherited), truncated: false }
          } else {
            result = await scanSessionEvents(ctx, current.header.id, current.revision)
          }
        } catch (error) {
          unreadable = true
          warnings.push(`Session ${current.header.id}: its event log could not be read (${formatError(error)}); ${options.reason ?? 'referenced artifacts cannot be proven unreferenced and will be kept.'}`)
          continue
        }
        if (result.truncated === true) {
          unreadable = true
          warnings.push(`Session ${current.header.id}: its event log exceeds ${MAX_EVENTS_PER_SESSION} events; ${options.reason ?? 'referenced artifacts cannot be proven unreferenced and will be kept.'}`)
          continue
        }
        for (const attachmentId of result.attachments.keys()) {
          const users = referenced.get(attachmentId)
          if (users === undefined) referenced.set(attachmentId, new Set([current.header.id]))
          else users.add(current.header.id)
        }
        for (const wtPath of result.worktreeRefs) {
          worktreeRefs.add(wtPath)
        }
      } finally {
        completed += 1
        if (typeof options.onProgress === 'function') {
          options.onProgress(completed, snapshots.length)
        }
      }
    }
  })
  await Promise.all(workers)
  return { referenced, worktreeRefs, unreadable }
}

/* ------------------------------------------------------------------------- *
 * Session-scoped spilled tool output
 * ------------------------------------------------------------------------- */

const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9]{6}$/

function spillSessionName(id) {
  return `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

async function spillRoots(ctx) {
  const roots = new Set()
  try {
    const spill = typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined
    if (spill !== undefined && typeof spill.root === 'string' && isAbsolute(spill.root)) {
      roots.add(resolve(spill.root))
    }
  } catch {
    /* an unavailable spill service contributes no configured root */
  }
  try {
    const base = tmpdir()
    const entries = await readdir(base, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !SPILL_ROOT_RE.test(entry.name)) continue
      roots.add(join(base, entry.name))
    }
  } catch {
    /* a missing temp directory is not a cleanup failure */
  }
  return [...roots]
}

async function findSpillDirectories(ctx, ids) {
  const roots = await spillRoots(ctx)
  const found = []
  for (const id of ids) {
    const dirName = spillSessionName(id)
    for (const root of roots) {
      const directory = join(root, dirName)
      if (!(await isRealDirectory(directory))) continue
      found.push({
        id,
        root,
        directory,
        bytes: await sizeOfDirectory(directory),
      })
    }
  }
  return found
}

async function removeSpillDirectory(ctx, entry) {
  if (!(await isRealDirectory(entry.directory))) return { removed: false, bytes: 0, reason: 'missing' }
  const roots = await spillRoots(ctx)
  if (!roots.some((root) => samePath(root, entry.root))) {
    throw new Error('refusing to delete a spill directory under an unknown root')
  }
  if (basename(entry.directory) !== spillSessionName(entry.id)) {
    throw new Error('refusing to delete a spill directory that is not named for this Session')
  }
  if (!samePath(dirname(entry.directory), entry.root)) {
    throw new Error('refusing to delete a spill directory outside its root')
  }
  if (await hasSymlinkAncestor(entry.directory, entry.root)) {
    throw new Error('refusing to delete a spill directory reached through a symlink or junction')
  }
  const bytes = await sizeOfDirectory(entry.directory)
  if (typeof entry.bytes === 'number' && bytes !== entry.bytes) {
    return { removed: false, bytes: 0, reason: 'changed' }
  }
  await rm(entry.directory, { recursive: true, force: false, maxRetries: 3 })
  return { removed: true, bytes }
}

/* ------------------------------------------------------------------------- *
 * Deletion primitives (strictly scoped to Harness internal storage)
 * ------------------------------------------------------------------------- */

async function removeProjectionCache(ctx, id, warnings, expectedBytes, options = {}) {
  const forceDomainDelete = options.forceDomainDelete === true
  const path = projectionCachePath(id)
  if (await hasSymlinkAncestor(path, join(homeDirectory(), 'storages'))) {
    const error = new Error('path crosses a symlink or junction')
    warnings.push(`Projection checkpoint ${id}: ${error.message}; kept.`)
    return { status: 'failed', removed: false, bytes: 0, path, error }
  }
  const statResult = await lstatResult(path)
  let bytes = 0
  if (statResult.error !== undefined) {
    if (errorCode(statResult.error) === 'ENOENT') {
      if (!forceDomainDelete) {
        return { status: 'missing', removed: false, bytes: 0, path }
      }
    } else {
      return {
        status: 'failed',
        removed: false,
        bytes: 0,
        path,
        error: new Error(`cannot inspect checkpoint: ${describeFsError(statResult.error)}`),
      }
    }
  } else {
    const info = statResult.info
    if (!info.isFile() || info.isSymbolicLink()) {
      return {
        status: 'failed',
        removed: false,
        bytes: 0,
        path,
        error: new Error('checkpoint is not a regular file'),
      }
    }
    bytes = info.size
    if (typeof expectedBytes === 'number' && bytes !== expectedBytes) {
      return { status: 'changed', removed: false, bytes: 0, path }
    }
  }
  let domainRemoved = false
  try {
    const domain = typeof ctx.storageDomain.get === 'function' ? ctx.storageDomain.get('session_projcache') : undefined
    const table = domain !== undefined && typeof domain.table === 'function' ? domain.table('sessions') : undefined
    if (table !== undefined && typeof table.delete === 'function') {
      domainRemoved = (await table.delete(id)) === true
    }
  } catch (error) {
    warnings.push(`Projection checkpoint ${id}: domain deletion failed (${formatError(error)}); removing the file directly.`)
  }
  let fileRemoved = false
  let fileError
  const injected = injectedFsError('unlink', path)
  if (injected !== undefined) {
    fileError = injected
  } else {
    if (bytes === 0 && forceDomainDelete) {
      const afterInfo = await lstatSafe(path)
      if (afterInfo !== undefined && afterInfo.isFile() && !afterInfo.isSymbolicLink()) {
        bytes = afterInfo.size
      }
    }
    try {
      await unlink(path)
      fileRemoved = true
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') fileError = error
    }
  }
  if (fileError !== undefined) {
    return {
      status: 'failed',
      removed: false,
      bytes: 0,
      path,
      error: new Error(`cannot remove checkpoint: ${describeFsError(fileError)}`),
    }
  }
  let backupBytes = 0
  const backupErrors = []
  try {
    const directory = dirname(path)
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(`${id}.json.bak.`)) continue
      const backup = join(directory, entry.name)
      const size = await sizeOfFile(backup)
      try {
        await unlink(backup)
        backupBytes += size
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') backupErrors.push(`${backup}: ${describeFsError(error)}`)
      }
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') backupErrors.push(`${dirname(path)}: ${describeFsError(error)}`)
  }
  if (backupErrors.length > 0) {
    return {
      status: 'failed',
      removed: fileRemoved || domainRemoved,
      bytes: backupBytes,
      path,
      error: new Error(`checkpoint backup cleanup failed: ${backupErrors[0]}`),
    }
  }
  if (fileRemoved || domainRemoved) {
    return { status: 'removed', removed: true, bytes: bytes + backupBytes, path }
  }
  return { status: 'missing', removed: false, bytes: backupBytes, path }
}

async function stopSessionOwners(ctx, sessionIds) {
  if (typeof ctx?.parallel !== 'function' || !Array.isArray(sessionIds) || sessionIds.length === 0) return
  try {
    await withTimeout(
      ctx.parallel('workspace/session-stop', { sessionIds }),
      UNLOAD_TIMEOUT_MS,
      `stopping session owners for ${sessionIds.join(', ')}`,
    )
  } catch (error) {
    ctx.logger?.warn?.(`session-cleaner: workspace/session-stop failed (${formatError(error)}); continuing cleanup.`)
  }
}

function announceDeletedSessions(ctx, sessionIds) {
  if (typeof ctx?.parallel !== 'function' || !Array.isArray(sessionIds) || sessionIds.length === 0) return
  try {
    Promise.resolve(ctx.parallel('workspace/session-deleted', { sessionIds })).catch((error) => {
      ctx.logger?.warn?.(`session-cleaner: workspace/session-deleted failed (${formatError(error)}).`)
    })
  } catch (error) {
    ctx.logger?.warn?.(`session-cleaner: workspace/session-deleted threw (${formatError(error)}).`)
  }
}

async function removeSessionWithNativeReservation(ctx, root, directory, id, expectedManifestHash, fallbackBytes) {
  let bytes = 0
  if (directory !== undefined) {
    assertOwnedSessionDirectory(root, directory, id)
    const statResult = await lstatResult(directory)
    if (statResult.error !== undefined) {
      if (errorCode(statResult.error) === 'ENOENT') return { removed: false, reason: 'missing' }
      throw new Error(`cannot inspect the Session log directory: ${describeFsError(statResult.error)}`)
    }
    const info = statResult.info
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('refusing to delete a Session directory that is not a real directory')
    }
    if (await hasSymlinkAncestor(directory, root)) {
      throw new Error('refusing to delete a Session directory reached through a symlink or junction')
    }
    const stats = await scanLogDirectory(directory)
    if (stats.complete !== true) {
      throw new Error(`refusing to delete a Session directory that changed or could not be fully scanned: ${stats.errors[0] ?? 'unknown scan error'}`)
    }
    if (typeof expectedManifestHash === 'string' && stats.manifestHash !== expectedManifestHash) {
      throw new Error('the Session log changed after confirmation was prepared; try again')
    }
    bytes = stats.bytes
    const injected = injectedFsError('rm', directory)
    if (injected !== undefined) throw injected
  } else {
    bytes = typeof fallbackBytes === 'number' && fallbackBytes > 0 ? fallbackBytes : 0
  }

  const reservation = await ctx.sessionPersistence.reserveDeletion(id)
  try {
    await reservation.delete()
  } finally {
    try {
      await reservation.release()
    } catch {
      /* reservation already released */
    }
  }

  if (directory !== undefined) {
    const project = dirname(directory)
    if (!samePath(project, resolve(root))) {
      try {
        await rmdir(project)
      } catch {
        /* another Session still uses this project directory */
      }
    }
  }
  return { removed: true, bytes }
}

async function removeSessionDirectory(root, directory, id, expectedManifestHash) {
  if (directory === undefined) return { removed: false, reason: 'missing' }
  assertOwnedSessionDirectory(root, directory, id)
  const statResult = await lstatResult(directory)
  if (statResult.error !== undefined) {
    if (errorCode(statResult.error) === 'ENOENT') return { removed: false, reason: 'missing' }
    throw new Error(`cannot inspect the Session log directory: ${describeFsError(statResult.error)}`)
  }
  const info = statResult.info
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('refusing to delete a Session directory that is not a real directory')
  }
  if (await hasSymlinkAncestor(directory, root)) {
    throw new Error('refusing to delete a Session directory reached through a symlink or junction')
  }
  const stats = await scanLogDirectory(directory)
  if (stats.complete !== true) {
    throw new Error(`refusing to delete a Session directory that changed or could not be fully scanned: ${stats.errors[0] ?? 'unknown scan error'}`)
  }
  if (typeof expectedManifestHash === 'string' && stats.manifestHash !== expectedManifestHash) {
    throw new Error('the Session log changed after confirmation was prepared; try again')
  }
  const bytes = stats.bytes
  const injected = injectedFsError('rm', directory)
  if (injected !== undefined) throw injected
  const project = dirname(directory)
  try {
    await rm(directory, { recursive: true, force: false, maxRetries: 3 })
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { removed: false, reason: 'missing' }
    throw error
  }
  if (!samePath(project, resolve(root))) {
    try {
      await rmdir(project)
    } catch {
      /* another Session still uses this project directory */
    }
  }
  return { removed: true, bytes }
}

function attachmentPaths(attachment) {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(attachment.id)
  if (match === null) return undefined
  const digest = match[1].toLowerCase()
  const home = homeDirectory()
  const prefix = digest.slice(0, 2)
  return {
    digest,
    imageObject: join(home, 'attachments', 'v1', 'objects', prefix, digest),
    fileObject: join(home, 'attachments', 'v1', 'file-objects', prefix, digest),
    fileReference: join(home, 'attachments', 'v1', 'files', prefix, digest),
  }
}

async function removeAttachment(attachment) {
  const paths = attachmentPaths(attachment)
  if (paths === undefined) {
    return { removed: false, bytes: 0, reason: 'unrecognised attachment id' }
  }
  const attachmentRoot = join(homeDirectory(), 'attachments', 'v1')
  for (const path of [paths.imageObject, paths.fileObject, paths.fileReference]) {
    if (await hasSymlinkAncestor(path, attachmentRoot)) {
      throw new Error('refusing to delete an attachment reached through a symlink or junction')
    }
  }
  let bytes = 0
  let removed = false
  const removeFile = async (path) => {
    const result = await lstatResult(path)
    if (result.error !== undefined) {
      if (errorCode(result.error) === 'ENOENT') return
      throw new Error(`cannot inspect attachment ${path}: ${describeFsError(result.error)}`)
    }
    const info = result.info
    if (!info.isFile() || info.isSymbolicLink()) return
    await unlink(path)
    bytes += info.size
    removed = true
  }
  await removeFile(paths.imageObject)
  const referenceStat = await lstatResult(paths.fileReference)
  if (referenceStat.error !== undefined && errorCode(referenceStat.error) !== 'ENOENT') {
    throw new Error(`cannot inspect attachment reference ${paths.fileReference}: ${describeFsError(referenceStat.error)}`)
  }
  const referenceInfo = referenceStat.info
  if (referenceInfo !== undefined && referenceInfo.isSymbolicLink()) {
    throw new Error('refusing to delete a file-reference entry that is a symlink')
  }
  if (referenceInfo !== undefined) {
    const referenceBytes = referenceInfo.isFile() ? referenceInfo.size : await sizeOfDirectory(paths.fileReference)
    try {
      await rm(paths.fileReference, { recursive: true, force: true })
      bytes += referenceBytes
      removed = true
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
  }
  await removeFile(paths.fileObject)
  for (const directory of new Set([
    dirname(paths.imageObject),
    dirname(paths.fileObject),
    dirname(paths.fileReference),
  ])) {
    try {
      await rmdir(directory)
    } catch {
      /* the prefix directory still holds another object */
    }
  }
  return { removed, bytes }
}

function rewindSnapshotsRoot() {
  return join(homeDirectory(), REWIND_DIR_NAME)
}

async function inspectRewindSnapshot(id) {
  if (!isSafeSessionId(id)) return undefined
  const root = rewindSnapshotsRoot()
  const directory = join(root, id)
  const info = await lstatSafe(directory)
  if (info === undefined) return undefined
  if (info.isSymbolicLink() || await hasSymlinkAncestor(directory, root)) {
    return { id, root, directory, bytes: 0, symlink: true }
  }
  if (!info.isDirectory()) return undefined
  return { id, root, directory, bytes: await sizeOfDirectory(directory), symlink: false }
}

async function removeRewindSnapshot(entry) {
  if (!isSafeSessionId(entry.id) || !samePath(dirname(entry.directory), entry.root)) {
    throw new Error('refusing to delete a rewind snapshot directory outside the snapshot root')
  }
  if (entry.symlink === true || await hasSymlinkAncestor(entry.directory, entry.root)) {
    throw new Error('refusing to delete a rewind snapshot reached through a symlink or junction')
  }
  const info = await lstatSafe(entry.directory)
  if (info === undefined) return { removed: false, bytes: 0, reason: 'missing' }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('refusing to delete a rewind snapshot entry that is not a real directory')
  }
  const bytes = await sizeOfDirectory(entry.directory)
  if (typeof entry.bytes === 'number' && bytes !== entry.bytes) {
    return { removed: false, bytes: 0, reason: 'changed' }
  }
  await rm(entry.directory, { recursive: true, force: false, maxRetries: 3 })
  return { removed: true, bytes }
}

/* ------------------------------------------------------------------------- *
 * Pending deferred bookkeeping & cross-process cleanup lock
 * ------------------------------------------------------------------------- */

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function pendingPath() {
  return join(homeDirectory(), PENDING_FILE)
}

let pendingQueue = Promise.resolve()

function withPendingLock(task) {
  const run = pendingQueue.then(() => task(), () => task())
  pendingQueue = run.then(() => undefined, () => undefined)
  return run
}

async function readPendingIds() {
  const result = await readJsonFileDetailed(pendingPath())
  if (result.missing === true) return []
  if (result.error !== undefined) {
    throw new Error(`cannot read ${pendingPath()}: ${describeFsError(result.error)}`)
  }
  if (!Array.isArray(result.value)) return []
  return [...new Set(result.value.filter(isSafeSessionId))]
}

async function writePendingIds(ids) {
  const path = pendingPath()
  const unique = [...new Set(ids.filter(isSafeSessionId))]
  if (unique.length === 0) {
    try {
      await unlink(path)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
    return
  }
  await writeJsonAtomic(path, unique)
}

async function addPendingId(id) {
  return withPendingLock(async () => {
    const pending = await readPendingIds()
    if (!pending.includes(id)) pending.push(id)
    await writePendingIds(pending)
  })
}

async function inspectSessionLogPresence(ctx, id) {
  let snapshot
  try {
    const snapshots = await ctx.sessionPersistence.list()
    snapshot = snapshots.find((entry) => entry.header.id === id)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { missing: true }
    return { error }
  }
  if (snapshot === undefined) return { missing: true }
  const result = await resolveSessionDirectoryResult(persistenceRoot(ctx), snapshot.header, id)
  if (result.error !== undefined) return { error: result.error }
  return { exists: result.directory !== undefined }
}

/**
 * Archived Sessions still resident in `ctx.sessions` keep their archive and
 * workspace slot until the next Host start so the sidebar does not turn them
 * into "未分组" ghosts. Startup finalization verifies the log is still gone
 * before detaching/unarchiving.
 */
async function finalizePending(ctx) {
  return withPendingLock(async () => {
    const pending = await readPendingIds()
    if (pending.length === 0) return
    const registry = ctx.workspaceRegistry
    const workspaces = registry.list()
    const remaining = []
    for (const id of pending) {
      if (isSessionOpen(ctx, id) || isAgentRunning(ctx, id)) {
        remaining.push(id)
        continue
      }
      let presence
      try {
        presence = await inspectSessionLogPresence(ctx, id)
      } catch (error) {
        presence = { error }
      }
      if (presence.error !== undefined) {
        remaining.push(id)
        ctx.logger?.warn?.(`session-cleaner: pending Session ${id} was kept because its log cannot be inspected: ${describeFsError(presence.error)}`)
        continue
      }
      if (presence.exists === true) {
        ctx.logger?.warn?.(`session-cleaner: pending Session ${id} has a log again; deferred bookkeeping was cancelled.`)
        continue
      }
      try {
        const matched = workspaces.find((item) => item.sessionIds.includes(id))
        if (matched !== undefined) {
          await matched.detachSession(id)
        } else {
          for (const workspace of workspaces) {
            await workspace.detachSession(id)
          }
        }
        await registry.unarchiveSession(id)
        await registry.unpinSession(id)
        await removeProjectionCache(ctx, id, [], undefined, { forceDomainDelete: true }).catch(() => {})
      } catch (error) {
        remaining.push(id)
        ctx.logger?.warn?.(`session-cleaner: could not finalize pending Session ${id}: ${formatError(error)}`)
      }
    }
    if (remaining.length !== pending.length) await writePendingIds(remaining)
  })
}

const ACTIVE_LOCKS = Symbol.for('dsh.session-cleaner.active-locks')

function activeLockRegistry() {
  if (!(globalThis[ACTIVE_LOCKS] instanceof Map)) globalThis[ACTIVE_LOCKS] = new Map()
  return globalThis[ACTIVE_LOCKS]
}

function cleanupLockPath() {
  return join(homeDirectory(), LOCK_FILE)
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== 'ESRCH'
  }
}

function validLockRecord(record) {
  return record !== null && typeof record === 'object' &&
    typeof record.token === 'string' && record.token.length > 0 &&
    Number.isInteger(record.pid) && record.pid > 0 &&
    typeof record.startedAt === 'number'
}

async function readLockState(path) {
  const result = await lstatResult(path)
  if (result.error !== undefined) {
    if (errorCode(result.error) === 'ENOENT') return { missing: true }
    return { error: result.error }
  }
  const info = result.info
  if (!info.isFile()) return { invalid: true, info }
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { missing: true }
    return { invalid: true, info, error }
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    record = undefined
  }
  if (!validLockRecord(record)) return { invalid: true, info }
  return { record, info }
}

function lockIdentity(info) {
  return [info?.dev, info?.ino, info?.size, info?.mtimeMs, info?.birthtimeMs].map(String).join(':')
}

async function restoreQuarantinedLock(quarantine, path) {
  try {
    await rename(quarantine, path)
  } catch {
    try {
      await unlink(quarantine)
    } catch {
      /* harmless orphan quarantine file */
    }
  }
}

async function breakStaleLock(path, state) {
  const quarantine = `${path}.stale-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    await rename(path, quarantine)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw new HttpError(409, 'cleanup-locked', `The cleanup lock could not be recovered safely: ${formatError(error)}`)
  }
  const after = await lstatResult(quarantine)
  if (after.error !== undefined || state.info === undefined || lockIdentity(state.info) !== lockIdentity(after.info)) {
    await restoreQuarantinedLock(quarantine, path)
    throw new HttpError(409, 'cleanup-locked', 'The cleanup lock changed while it was being recovered; retry.')
  }
  const check = await readLockState(quarantine)
  if (check.record !== undefined) {
    const ownerActive = check.record.pid === process.pid
      ? activeLockRegistry().has(pathKey(path))
      : isProcessAlive(check.record.pid)
    if (ownerActive) {
      await restoreQuarantinedLock(quarantine, path)
      throw new HttpError(409, 'cleanup-locked', 'Another cleanup task still owns the lock; retry after it finishes.')
    }
  }
  try {
    await unlink(quarantine)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw new HttpError(409, 'cleanup-locked', `The stale cleanup lock could not be removed: ${formatError(error)}`)
    }
  }
}

async function releaseCleanupLock(path, token) {
  const key = pathKey(path)
  const registry = activeLockRegistry()
  try {
    const hook = testHook('beforeLockRelease')
    if (hook !== undefined) {
      try {
        await hook({ path, token })
      } catch {
        /* a test hook must not block release */
      }
    }
    const state = await readLockState(path)
    if (state.record !== undefined && state.record.token === token) {
      try {
        await unlink(path)
      } catch {
        /* a lock that cannot be removed is recovered after its PID exits */
      }
    }
  } finally {
    if (registry.get(key) === token) registry.delete(key)
  }
}

async function acquireCleanupLock(label) {
  const path = cleanupLockPath()
  const key = pathKey(path)
  const registry = activeLockRegistry()
  if (registry.has(key)) {
    throw new HttpError(409, 'cleanup-locked', 'This Harness process is already running a cleanup task.')
  }
  const token = randomBytes(12).toString('hex')
  const record = { version: 1, token, pid: process.pid, label, startedAt: Date.now() }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let created = false
    try {
      const handle = await open(path, 'wx')
      created = true
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      registry.set(key, token)
      return () => releaseCleanupLock(path, token)
    } catch (error) {
      if (created) {
        try {
          await unlink(path)
        } catch {
          /* reclaimed after grace period */
        }
      }
      if (errorCode(error) !== 'EEXIST') {
        throw new HttpError(500, 'lock-failed', `Cannot create the cleanup lock: ${formatError(error)}`)
      }
    }
    const state = await readLockState(path)
    if (state.missing === true) continue
    if (state.error !== undefined) {
      throw new HttpError(409, 'cleanup-locked', `The cleanup lock cannot be read: ${describeFsError(state.error)}`)
    }
    if (state.record !== undefined) {
      const owner = state.record
      if (owner.pid === process.pid) {
        if (registry.has(key)) {
          throw new HttpError(409, 'cleanup-locked', 'This Harness process is already running a cleanup task.')
        }
      } else if (isProcessAlive(owner.pid)) {
        throw new HttpError(409, 'cleanup-locked', `Another Harness process (PID ${owner.pid}) is already running a cleanup task.`)
      }
      await breakStaleLock(path, state)
      continue
    }
    const age = Date.now() - (Number.isFinite(state.info?.mtimeMs) ? state.info.mtimeMs : 0)
    if (age < LOCK_INCOMPLETE_STALE_MS) {
      if (attempt < 2) {
        await delay(LOCK_RETRY_DELAY_MS * (attempt + 1))
        continue
      }
      throw new HttpError(409, 'cleanup-locked', 'Another process is creating the cleanup lock; retry after it finishes.')
    }
    await breakStaleLock(path, state)
  }
  throw new HttpError(409, 'cleanup-locked', 'Could not acquire the cleanup lock; retry after the other cleanup finishes.')
}

let deletionQueue = Promise.resolve()

function withDeletionLock(task) {
  const run = deletionQueue.then(() => task(), () => task())
  deletionQueue = run.then(() => undefined, () => undefined)
  return run
}

/* ------------------------------------------------------------------------- *
 * Plan tokens (single-use confirmation binding)
 * ------------------------------------------------------------------------- */

function createTokenStore() {
  return new Map()
}

const planTokens = createTokenStore()
const orphanPlanTokens = createTokenStore()

function sessionEntriesFingerprint(list) {
  return (list || [])
    .map((session) => [
      session.id,
      session.revision ?? null,
      session.logManifestHash ?? null,
      session.logBytes ?? 0,
      session.projectionCache?.exists === true,
      session.projectionCache?.bytes ?? 0,
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
}

function planFingerprint(plan) {
  const sessions = sessionEntriesFingerprint(plan.sessions)
  const subagents = sessionEntriesFingerprint(plan.subagents)
  const attachments = (plan.attachments || [])
    .map((attachment) => [attachment.id, attachment.deletable === true, attachment.bytes ?? 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const spills = (plan.spills || [])
    .map((spill) => [spill.directory, spill.bytes ?? 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const rewindSnapshots = (plan.rewindSnapshots || [])
    .map((item) => [item.directory, item.bytes ?? 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const worktrees = (plan.worktrees || [])
    .map((wt) => [
      wt.path,
      wt.status,
      wt.bytes ?? 0,
      wt.branch ?? null,
      wt.branchDeletableByDefault === true,
      wt.branchRequiresForce === true,
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  return JSON.stringify({ sessions, subagents, attachments, spills, rewindSnapshots, worktrees })
}

function pruneTokens(store) {
  const now = Date.now()
  for (const [token, record] of store) {
    if (record.expiresAt <= now) store.delete(token)
  }
  while (store.size > MAX_PLAN_TOKENS) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

function issueToken(store, data) {
  pruneTokens(store)
  const token = randomBytes(24).toString('base64url')
  store.set(token, {
    ...data,
    expiresAt: Date.now() + PLAN_TOKEN_TTL_MS,
    state: 'ready',
    started: false,
  })
  pruneTokens(store)
  return token
}

function rememberPlan(ids, plan) {
  return issueToken(planTokens, {
    ids: [...new Set(ids)].sort(),
    fingerprint: planFingerprint(plan),
  })
}

function claimToken(store, token) {
  if (typeof token !== 'string' || token.length === 0) return undefined
  const record = store.get(token)
  if (record === undefined) return undefined
  if (record.expiresAt <= Date.now()) {
    store.delete(token)
    return undefined
  }
  if (record.state === 'running') {
    throw new HttpError(409, 'plan-in-use', 'This deletion is already being executed.')
  }
  if (record.state === 'completed') {
    throw new HttpError(409, 'plan-consumed', 'This confirmation was already used. Confirm again before deleting.')
  }
  record.state = 'running'
  record.started = false
  return record
}

function releasePlanToken(record) {
  if (record !== undefined && record.started !== true) record.state = 'ready'
}

function completePlanToken(record) {
  if (record === undefined) return
  record.state = 'completed'
  record.completedAt = Date.now()
}

/* ------------------------------------------------------------------------- *
 * Core operations: list, prepare, delete
 * ------------------------------------------------------------------------- */

async function listArchived(ctx, onProgress) {
  const emit = typeof onProgress === 'function' ? onProgress : () => {}
  emit(10, 'list-check')
  const unsupportedBackend = await unsupportedPersistenceBackend(ctx)
  if (unsupportedBackend !== null) {
    emit(100, 'done')
    return {
      sessions: [],
      pendingIds: [],
      totalBytes: 0,
      unsupportedBackend,
    }
  }
  const registry = ctx.workspaceRegistry
  const pending = new Set(await readPendingIds())
  const archivedIds = [...registry.archivedSessionIds]
    .filter(isSafeSessionId)
    .filter((id) => !pending.has(id))
  emit(25, 'list-sessions')
  const snapshots = await ctx.sessionPersistence.list()
  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const { subagentsByParent } = collectSubagentDescendants(archivedIds, snapshots)
  const workspaceBySession = new Map()
  for (const workspace of registry.list()) {
    for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace)
  }
  let titles = new Map()
  if (archivedIds.length > 0) {
    emit(55, 'list-titles', 0, archivedIds.length)
  }
  try {
    const results = await ctx.sessionQuery.readTitleSnapshots(archivedIds)
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.title !== undefined) {
        titles.set(result.sessionId, result.value.title.title)
      }
    }
  } catch {
    titles = new Map()
  }
  emit(88, 'list-finalize', archivedIds.length, archivedIds.length)
  const sessions = archivedIds.map((id) => {
    const snapshot = snapshotById.get(id)
    const workspace = workspaceBySession.get(id)
    const childSubIds = subagentsByParent.get(id) ?? []
    const subagentBytes = childSubIds.reduce((sum, subId) => sum + (snapshotById.get(subId)?.sizeBytes || 0), 0)
    return {
      id,
      title: titles.get(id) ?? undefined,
      cwd: snapshot?.header.cwd,
      createdAt: snapshot?.header.createdAt ?? 0,
      sizeBytes: snapshot?.sizeBytes ?? 0,
      subagentCount: childSubIds.length,
      subagentBytes,
      eventCount: snapshot?.eventCount ?? 0,
      live: isAgentRunning(ctx, id),
      open: isSessionOpen(ctx, id),
      missing: snapshot === undefined,
      workspace: workspace === undefined ? null : { title: workspace.title, path: workspace.path },
    }
  })
  sessions.sort((left, right) => {
    if (left.missing !== right.missing) return left.missing ? 1 : -1
    return right.createdAt - left.createdAt
  })
  emit(100, 'done')
  return {
    sessions,
    pendingIds: [...pending],
    totalBytes: sessions.reduce((sum, session) => sum + (session.sizeBytes || 0) + (session.subagentBytes || 0), 0),
  }
}

async function inspectTargetSessionArtifact(ctx, root, id, snapshot, title, warnings, collector) {
  const cachePath = projectionCachePath(id)
  const cacheSize = await sizeOfFile(cachePath)

  const open = isSessionOpen(ctx, id)
  const entry = {
    id,
    title,
    cwd: snapshot?.header.cwd,
    revision: snapshot?.revision,
    open,
    willDefer: open && !canUnloadOpenSession(ctx, id),
    missing: snapshot === undefined,
    logDir: undefined,
    logBytes: 0,
    logManifestHash: null,
    logMissing: snapshot === undefined,
    logError: undefined,
    projectionCache: { path: cachePath, exists: cacheSize > 0, bytes: cacheSize },
    readError: undefined,
  }

  let logBytes = 0
  if (snapshot !== undefined) {
    const isNonJsonlNative = supportsNativeDeletion(ctx) && await isSqlitePersistence(ctx)
    if (isNonJsonlNative) {
      logBytes = snapshot.sizeBytes ?? 0
      entry.logBytes = logBytes
      entry.logMissing = false
    } else {
      const logResult = await resolveSessionDirectoryResult(root, snapshot.header, id)
      if (logResult.directory !== undefined) {
        entry.logDir = logResult.directory
        const logStats = await scanLogDirectory(logResult.directory)
        entry.logBytes = logStats.bytes
        entry.logManifestHash = logStats.manifestHash
        logBytes = logStats.bytes
        if (logStats.complete !== true) {
          warnings.push(`Session ${id}: log size could not be fully read (${logStats.errors[0] ?? 'scan incomplete'}).`)
        }
      } else if (logResult.error !== undefined) {
        entry.logError = `cannot inspect the log directory: ${describeFsError(logResult.error)}`
        warnings.push(`Session ${id}: ${entry.logError}; its archive and checkpoint records will be kept.`)
      } else {
        entry.logMissing = true
      }
    }

    try {
      const scan = await scanSessionEvents(ctx, id, snapshot.revision)
      if (scan.truncated === true) {
        collector.unreadable.add(id)
        entry.readError = `event log exceeds ${MAX_EVENTS_PER_SESSION} events`
        warnings.push(`Session ${id}: ${entry.readError}; attachments will be kept to avoid deleting a shared object.`)
      } else {
        for (const attachment of scan.attachments.values()) {
          if (!collector.attachments.has(attachment.id)) collector.attachments.set(attachment.id, attachment)
          if (collector.attachmentOwners !== undefined) collector.attachmentOwners.add(attachment.id)
        }
        for (const wt of scan.worktreeCreations) {
          if (wt.owned === true && collector.ownedWorktrees !== undefined) {
            collector.ownedWorktrees.push({ sessionId: id, ...wt })
          }
        }
        const live = ctx.sessions.get(id)
        if (live !== undefined && typeof live.snapshotEvents === 'function') {
          const liveInherited = typeof live.inheritedEventCount === 'number' ? live.inheritedEventCount : 0
          const liveArtifacts = extractEventArtifacts(live.snapshotEvents(), liveInherited)
          for (const attachment of liveArtifacts.attachments.values()) {
            if (!collector.attachments.has(attachment.id)) collector.attachments.set(attachment.id, attachment)
            if (collector.attachmentOwners !== undefined) collector.attachmentOwners.add(attachment.id)
          }
          for (const wt of liveArtifacts.worktreeCreations) {
            if (wt.owned === true && collector.ownedWorktrees !== undefined) {
              collector.ownedWorktrees.push({ sessionId: id, ...wt })
            }
          }
        }
      }
    } catch (error) {
      collector.unreadable.add(id)
      entry.readError = formatError(error)
      warnings.push(`Session ${id}: event log could not be read (${entry.readError}); attachments will be kept.`)
    }
  }

  let rewindBytes = 0
  const rewindEntry = await inspectRewindSnapshot(id)
  if (rewindEntry !== undefined) {
    if (rewindEntry.symlink === true) {
      warnings.push(`Rewind snapshot ${id}: directory crosses a symlink or junction; kept.`)
    } else if (collector.rewindSnapshots !== undefined) {
      collector.rewindSnapshots.push(rewindEntry)
      rewindBytes = rewindEntry.bytes
    }
  }

  return { entry, logBytes, projectionBytes: cacheSize, rewindBytes }
}

function collectSurvivingWorktreePaths(ctx, remainingSnapshots, excludedSet, indexedWorktreeRefs) {
  const paths = new Set()
  const addPath = (value) => {
    if (typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value)) paths.add(resolve(value))
  }
  for (const snapshot of remainingSnapshots) addPath(snapshot.header?.cwd)
  for (const wtPath of indexedWorktreeRefs) addPath(wtPath)
  try {
    const workingDirService = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    const seenLive = new Set()
    for (const snapshot of remainingSnapshots) {
      const live = ctx.sessions.get(snapshot.header.id)
      if (live === undefined) continue
      seenLive.add(snapshot.header.id)
      addPath(workingDirService?.get?.(live))
    }
    if (typeof ctx.sessions?.values === 'function') {
      for (const live of ctx.sessions.values()) {
        if (live?.id && !excludedSet.has(live.id) && !seenLive.has(live.id)) {
          addPath(workingDirService?.get?.(live))
        }
      }
    }
  } catch {
    /* optional workingDirectory service unavailable */
  }
  return paths
}

async function resolveAttachmentsWithRemaining(ctx, attachments, remaining, excludedSet, unreadableSelected, collectorWarnings) {
  let remainingUnreadable = false
  let referenced = new Map()
  let worktreeRefs = new Set()
  const needEventsScan = attachments.size > 0 || remaining.needWorktreeRefs === true

  if (needEventsScan) {
    if (remaining.snapshots.length > MAX_REFERENCE_SESSIONS) {
      remainingUnreadable = true
      collectorWarnings.push(`There are more than ${MAX_REFERENCE_SESSIONS} remaining Sessions; shared artifacts cannot be fully verified and will be kept.`)
    } else {
      const indexed = await indexRemainingSessions(ctx, remaining.snapshots, collectorWarnings, {
        reason: 'referenced artifacts cannot be proven unreferenced and will be kept.',
      })
      remainingUnreadable = indexed.unreadable
      referenced = indexed.referenced
      worktreeRefs = indexed.worktreeRefs
    }
  }

  const attachmentList = []
  for (const attachment of attachments.values()) {
    const users = referenced.get(attachment.id)
    const sharedWith = users === undefined ? [] : [...users].filter((id) => !excludedSet.has(id))
    const recognized = /^sha256:[0-9a-f]{64}$/i.test(attachment.id)
    const deletable = recognized && !remainingUnreadable && sharedWith.length === 0 && unreadableSelected.size === 0
    let reasonCode
    if (!recognized) reasonCode = 'unrecognised'
    else if (unreadableSelected.size > 0) reasonCode = 'unreadable-selected'
    else if (remainingUnreadable) reasonCode = 'unreadable-remaining'
    else if (sharedWith.length > 0) reasonCode = 'shared'
    attachmentList.push({
      id: attachment.id,
      kind: attachment.kind,
      name: attachment.name,
      bytes: attachment.bytes,
      deletable,
      reasonCode,
      sharedWith,
    })
  }

  return { attachmentList, remainingUnreadable, worktreeRefs }
}

async function buildPlan(ctx, ids) {
  await assertSupportedPersistence(ctx)
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new HttpError(400, 'no-sessions', 'Select at least one archived Session.')
  }
  if (ids.length > MAX_SESSIONS_PER_REQUEST) {
    throw new HttpError(400, 'too-many-sessions', `Select at most ${MAX_SESSIONS_PER_REQUEST} Sessions at once.`)
  }
  const unique = [...new Set(ids)]
  const registry = ctx.workspaceRegistry
  const archived = new Set(registry.archivedSessionIds)
  const pending = new Set(await readPendingIds())
  for (const id of unique) {
    if (!isSafeSessionId(id)) {
      throw new HttpError(400, 'unsafe-session-id', `Session ${id} has an id that cannot be used as a filesystem key.`)
    }
    if (pending.has(id)) {
      throw new HttpError(409, 'already-pending', `Session ${id} was already deleted; its archive record will clear automatically on the next Harness start.`)
    }
    if (!archived.has(id)) {
      throw new HttpError(409, 'not-archived', `Session ${id} is not archived; refresh the list and try again.`)
    }
    if (isAgentRunning(ctx, id)) {
      throw new HttpError(409, 'session-live', `Session ${id} is still running; stop it before deleting.`)
    }
  }

  const snapshots = await ctx.sessionPersistence.list()
  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const { subagentIds, rootParentBySubagent } = collectSubagentDescendants(unique, snapshots)
  for (const subId of subagentIds) {
    if (isAgentRunning(ctx, subId)) {
      throw new HttpError(409, 'session-live', `Subagent Session ${subId} is still running; stop it before deleting.`)
    }
  }

  let titles = new Map()
  try {
    const results = await ctx.sessionQuery.readTitleSnapshots(unique)
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.title !== undefined) {
        titles.set(result.sessionId, result.value.title.title)
      }
    }
  } catch {
    titles = new Map()
  }

  const root = persistenceRoot(ctx)
  const sessions = []
  const subagents = []
  const warnings = []
  const collector = {
    attachments: new Map(),
    unreadable: new Set(),
    ownedWorktrees: [],
    rewindSnapshots: [],
  }
  let sessionBytes = 0
  let subagentBytes = 0
  let projectionBytes = 0
  let rewindBytes = 0

  for (const id of unique) {
    const inspected = await inspectTargetSessionArtifact(
      ctx,
      root,
      id,
      snapshotById.get(id),
      titles.get(id) ?? undefined,
      warnings,
      collector,
    )
    sessions.push(inspected.entry)
    sessionBytes += inspected.logBytes
    projectionBytes += inspected.projectionBytes
    rewindBytes += inspected.rewindBytes
  }

  for (const subId of subagentIds) {
    const inspected = await inspectTargetSessionArtifact(
      ctx,
      root,
      subId,
      snapshotById.get(subId),
      undefined,
      warnings,
      collector,
    )
    inspected.entry.parentRootId = rootParentBySubagent.get(subId)
    subagents.push(inspected.entry)
    subagentBytes += inspected.logBytes
    projectionBytes += inspected.projectionBytes
    rewindBytes += inspected.rewindBytes
  }

  const allTargetIds = [...unique, ...subagentIds]
  const allTargetSet = new Set(allTargetIds)
  const spills = await findSpillDirectories(ctx, allTargetIds)
  const spillBytes = spills.reduce((sum, spill) => sum + spill.bytes, 0)

  const remainingSnapshots = snapshots.filter((snapshot) => !allTargetSet.has(snapshot.header.id))
  const resolvedRemaining = await resolveAttachmentsWithRemaining(
    ctx,
    collector.attachments,
    {
      snapshots: remainingSnapshots,
      needWorktreeRefs: collector.ownedWorktrees.length > 0,
    },
    allTargetSet,
    collector.unreadable,
    warnings,
  )

  let worktrees = []
  if (collector.ownedWorktrees.length > 0) {
    const survivingPaths = collectSurvivingWorktreePaths(
      ctx,
      remainingSnapshots,
      allTargetSet,
      resolvedRemaining.worktreeRefs,
    )
    worktrees = await inspectWorktrees(ctx, collector.ownedWorktrees, survivingPaths, worktreeHelpers, warnings)
    if (resolvedRemaining.remainingUnreadable) {
      warnings.push('Some remaining Sessions could not be verified; eligible worktrees were kept conservatively.')
      worktrees = worktrees.map((wt) => (
        wt.status === 'shared'
          ? wt
          : {
              ...wt,
              status: 'shared',
              deletableByDefault: false,
              requiresForce: false,
              branchDeletableByDefault: false,
              branchRequiresForce: false,
            }
      ))
    }
  }

  const attachmentBytes = resolvedRemaining.attachmentList
    .filter((item) => item.deletable)
    .reduce((sum, item) => sum + item.bytes, 0)
  const worktreeBytes = worktrees
    .filter((wt) => wt.deletableByDefault === true)
    .reduce((sum, wt) => sum + (wt.bytes || 0), 0)
  const dirtyWorktreeBytes = worktrees
    .filter((wt) => wt.deletableByDefault !== true && wt.requiresForce === true)
    .reduce((sum, wt) => sum + (wt.bytes || 0), 0)

  return {
    sessions,
    subagents,
    attachments: resolvedRemaining.attachmentList,
    spills,
    rewindSnapshots: collector.rewindSnapshots,
    worktrees,
    warnings,
    totals: {
      sessionBytes,
      subagentBytes,
      projectionBytes,
      attachmentBytes,
      spillBytes,
      rewindBytes,
      worktreeBytes,
      dirtyWorktreeBytes,
      totalBytes: sessionBytes + subagentBytes + projectionBytes + attachmentBytes + spillBytes + rewindBytes + worktreeBytes,
    },
  }
}

async function removeSingleSessionLogAndCheckpoint(ctx, root, session, report, failedSessions, counterBucket) {
  const id = session.id
  if (isAgentRunning(ctx, id)) {
    failedSessions.add(id)
    report.errors.push({ scope: 'session-live', id, message: 'The Session started running; its log was kept.' })
    return { removed: false }
  }

  const initiallyLoaded = isSessionOpen(ctx, id) || isAgentLoaded(ctx, id)
  const useNative = supportsNativeDeletion(ctx)
  const isNonJsonlNative = useNative && await isSqlitePersistence(ctx)
  let logResolution
  if (session.missing === true) {
    logResolution = { missing: true }
  } else if (isNonJsonlNative) {
    logResolution = { missing: false, directory: undefined }
  } else {
    logResolution = await resolveSessionDirectoryResult(root, { cwd: session.cwd }, id)
    if (logResolution.error !== undefined) {
      failedSessions.add(id)
      report.errors.push({
        scope: 'session-log',
        id,
        message: `cannot inspect the Session log directory: ${describeFsError(logResolution.error)}`,
      })
      return { removed: false }
    }
  }

  if (isAgentRunning(ctx, id)) {
    failedSessions.add(id)
    report.errors.push({ scope: 'session-live', id, message: 'The Session started running before deletion; its log was kept.' })
    return { removed: false }
  }

  let unloaded = false
  if (initiallyLoaded) {
    if (logResolution.missing !== true && logResolution.directory !== undefined && typeof session.logManifestHash === 'string') {
      try {
        assertOwnedSessionDirectory(root, logResolution.directory, id)
        const preInfo = await lstatResult(logResolution.directory)
        if (preInfo.error !== undefined) {
          throw new Error(`cannot inspect the Session log directory: ${describeFsError(preInfo.error)}`)
        }
        if (!preInfo.info.isDirectory() || preInfo.info.isSymbolicLink()) {
          throw new Error('refusing to delete a Session directory that is not a real directory')
        }
        if (await hasSymlinkAncestor(logResolution.directory, root)) {
          throw new Error('refusing to delete a Session directory reached through a symlink or junction')
        }
        const preStats = await scanLogDirectory(logResolution.directory)
        if (preStats.complete !== true) {
          throw new Error(`refusing to delete a Session directory that changed or could not be fully scanned: ${preStats.errors[0] ?? 'unknown scan error'}`)
        }
        if (preStats.manifestHash !== session.logManifestHash) {
          throw new Error('the Session log changed after confirmation was prepared; try again')
        }
      } catch (error) {
        failedSessions.add(id)
        report.errors.push({ scope: 'session-log', id, message: formatError(error) })
        return { removed: false }
      }
    }
    await stopSessionOwners(ctx, [id])
    const unload = await unloadOpenSession(ctx, id)
    if (unload.reason === 'running') {
      failedSessions.add(id)
      report.errors.push({ scope: 'session-live', id, message: 'The Session started running before deletion; its log was kept.' })
      return { removed: false }
    }
    if (unload.unloaded === true) {
      unloaded = true
    } else if (unload.error !== undefined) {
      report.warnings.push(`Session ${id}: could not unload live Session before deletion (${formatError(unload.error)}); archive bookkeeping will finalize on the next Harness start.`)
    }
  } else {
    await stopSessionOwners(ctx, [id])
  }

  const wasOpen = isSessionOpen(ctx, id)
  const expectedProjectionBytes = !unloaded && session.projectionCache?.exists === true
    ? session.projectionCache.bytes
    : undefined
  const projection = await removeProjectionCache(
    ctx,
    id,
    report.warnings,
    expectedProjectionBytes,
    { forceDomainDelete: unloaded },
  )
  if (projection.removed) {
    report.projection.removed += 1
    report.projection.bytes += projection.bytes
  } else if (projection.status === 'changed') {
    report.errors.push({ scope: 'projection', id, message: 'The checkpoint changed and was kept.' })
  } else if (projection.status === 'failed') {
    report.errors.push({ scope: 'projection', id, message: formatError(projection.error) })
  }

  if (logResolution.missing === true) {
    counterBucket.missing += 1
  } else {
    try {
      const expectedHash = unloaded ? undefined : session.logManifestHash
      const removal = useNative
        ? await removeSessionWithNativeReservation(ctx, root, logResolution.directory, id, expectedHash, session.logBytes)
        : await removeSessionDirectory(root, logResolution.directory, id, expectedHash)
      if (removal.removed) {
        report.logs.removed += 1
        report.logs.bytes += removal.bytes
      } else {
        counterBucket.missing += 1
      }
    } catch (error) {
      failedSessions.add(id)
      report.errors.push({ scope: 'session-log', id, message: formatError(error) })
      return { removed: false }
    }
  }

  counterBucket.removed += 1
  return { removed: true, wasOpen }
}

async function executeDeletion(ctx, body, tokenRecord) {
  if (tokenRecord === undefined) {
    throw new HttpError(409, 'plan-required', 'Confirm the deletion again before executing.')
  }
  if (body.confirmed !== true) {
    throw new HttpError(400, 'confirmation-required', 'Explicit confirmation is required.')
  }
  const requestedIds = Array.isArray(body.ids) ? [...new Set(body.ids)].sort() : []
  if (JSON.stringify(requestedIds) !== JSON.stringify(tokenRecord.ids)) {
    throw new HttpError(409, 'stale-plan', 'The selected Sessions changed. Try again.')
  }
  const plan = await buildPlan(ctx, body.ids)
  if (planFingerprint(plan) !== tokenRecord.fingerprint) {
    throw new HttpError(409, 'stale-plan', 'Session data changed after confirmation was prepared. Try again.')
  }
  for (const session of [...plan.sessions, ...(plan.subagents || [])]) {
    if (isAgentRunning(ctx, session.id)) {
      throw new HttpError(409, 'session-live', `Session ${session.id} is still running; stop it before deleting.`)
    }
  }
  tokenRecord.started = true

  const forceDirtyWorktrees = body.forceDirtyWorktrees === true
  const report = {
    sessions: { requested: plan.sessions.length, removed: 0, missing: 0, deferred: 0 },
    subagents: { requested: (plan.subagents || []).length, removed: 0, missing: 0 },
    logs: { removed: 0, bytes: 0 },
    projection: { removed: 0, bytes: 0 },
    attachments: { removed: 0, bytes: 0, skipped: 0 },
    spills: { removed: 0, bytes: 0, skipped: 0 },
    rewind: { removed: 0, bytes: 0, skipped: 0 },
    worktrees: { removed: 0, branchesRemoved: 0, pruned: 0, bytes: 0, skipped: 0 },
    pending: [],
    errors: [],
    warnings: [...plan.warnings],
  }

  const workspaceBySession = new Map()
  for (const workspace of ctx.workspaceRegistry.list()) {
    for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace)
  }

  const root = persistenceRoot(ctx)
  const failedParents = new Set()
  const failedSessions = new Set()
  const removedSessions = []
  const removedSubagents = []

  /* Phase 1: Remove parent checkpoints/logs, then cascade to child subagents. */
  for (const session of plan.sessions) {
    const res = await removeSingleSessionLogAndCheckpoint(ctx, root, session, report, failedSessions, report.sessions)
    if (!res.removed) {
      failedParents.add(session.id)
      continue
    }
    removedSessions.push({ session, wasOpen: res.wasOpen, workspace: workspaceBySession.get(session.id) })
  }

  for (const sub of (plan.subagents || [])) {
    if (failedParents.has(sub.parentRootId)) {
      failedSessions.add(sub.id)
      continue
    }
    const res = await removeSingleSessionLogAndCheckpoint(ctx, root, sub, report, failedSessions, report.subagents)
    if (res.removed) {
      removedSubagents.push({ session: sub, wasOpen: res.wasOpen, workspace: workspaceBySession.get(sub.id) })
    }
  }

  /* Phase 2: Workspace, archive, and pin bookkeeping. */
  const pendingReported = new Set()
  const deferPending = async (id, warning) => {
    try {
      await addPendingId(id)
      if (!pendingReported.has(id)) {
        pendingReported.add(id)
        report.pending.push(id)
        report.sessions.deferred += 1
      }
      report.warnings.push(warning)
    } catch (error) {
      report.errors.push({ scope: 'pending', id, message: formatError(error) })
    }
  }

  for (const { session, wasOpen, workspace } of removedSessions) {
    const id = session.id
    if (wasOpen || isSessionOpen(ctx, id)) {
      await deferPending(id, `Session ${id}: files were removed now; workspace and archive bookkeeping will finalize on the next Harness start.`)
      sessionScanCache.delete(id)
      continue
    }
    let detached = workspace === undefined
    if (workspace !== undefined) {
      try {
        await workspace.detachSession(id)
        detached = true
      } catch (error) {
        report.errors.push({ scope: 'workspace', id, message: formatError(error) })
      }
    }
    if (!detached) {
      await deferPending(id, `Session ${id}: files were removed, but detaching from workspace failed; bookkeeping will retry on the next start.`)
      sessionScanCache.delete(id)
      continue
    }
    try {
      await ctx.workspaceRegistry.unarchiveSession(id)
    } catch (error) {
      report.errors.push({ scope: 'unarchive', id, message: formatError(error) })
      await deferPending(id, `Session ${id}: files were removed, but unarchiving failed; bookkeeping will retry on the next start.`)
      sessionScanCache.delete(id)
      continue
    }
    try {
      await ctx.workspaceRegistry.unpinSession(id)
    } catch (error) {
      report.errors.push({ scope: 'unpin', id, message: formatError(error) })
      await deferPending(id, `Session ${id}: files were removed, but unpinning failed; bookkeeping will retry on the next start.`)
    }
    sessionScanCache.delete(id)
  }

  const archivedSet = new Set(ctx.workspaceRegistry.archivedSessionIds)
  for (const { session, wasOpen, workspace } of removedSubagents) {
    const id = session.id
    if (workspace !== undefined || archivedSet.has(id)) {
      if (wasOpen || isSessionOpen(ctx, id)) {
        await deferPending(id, `Subagent Session ${id}: files were removed now; archive bookkeeping will finalize on the next Harness start.`)
      } else {
        try {
          if (workspace !== undefined) await workspace.detachSession(id)
          if (archivedSet.has(id)) await ctx.workspaceRegistry.unarchiveSession(id)
          await ctx.workspaceRegistry.unpinSession(id)
        } catch (error) {
          report.errors.push({ scope: 'workspace', id, message: formatError(error) })
        }
      }
    }
    sessionScanCache.delete(id)
  }

  const announcedDeletedIds = [
    ...removedSessions.map((item) => item.session.id),
    ...removedSubagents.map((item) => item.session.id),
  ]
  announceDeletedSessions(ctx, announcedDeletedIds)

  /* Phase 3: Protect artifacts still referenced by any Session whose log failed to delete. */
  let protectedAttachments = null
  let protectedSpills = null
  let protectedRewinds = null
  let protectedWorktreeSessions = null
  if (failedSessions.size > 0) {
    protectedAttachments = new Set()
    protectedSpills = new Set(failedSessions)
    protectedRewinds = new Set(failedSessions)
    protectedWorktreeSessions = new Set(failedSessions)
    try {
      const snapshots = await ctx.sessionPersistence.list()
      const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
      for (const id of failedSessions) {
        const snapshot = snapshotById.get(id)
        if (snapshot === undefined) continue
        const scan = await scanSessionEvents(ctx, id, snapshot.revision)
        if (scan.truncated === true) throw new Error('surviving Session log exceeds the event limit')
        for (const attachmentId of scan.attachments.keys()) protectedAttachments.add(attachmentId)
      }
    } catch (error) {
      protectedAttachments = 'all'
      protectedSpills = 'all'
      protectedRewinds = 'all'
      protectedWorktreeSessions = 'all'
      report.warnings.push(`A surviving Session could not be inspected (${formatError(error)}); attachments, spill directories, rewind snapshots, and worktrees were kept.`)
    }
    report.warnings.push(`${failedSessions.size} Session log(s) could not be deleted; artifacts referenced by surviving Sessions were kept.`)
  }

  const isBlocked = (set, key) => set === 'all' || (set !== null && set.has(key))

  /* Phase 4: Spilled tool output, rewind snapshots, unreferenced attachments, and worktrees. */
  for (const spill of plan.spills) {
    if (isBlocked(protectedSpills, spill.id)) {
      report.spills.skipped += 1
      continue
    }
    try {
      const removal = await removeSpillDirectory(ctx, spill)
      if (removal.removed) {
        report.spills.removed += 1
        report.spills.bytes += removal.bytes
      } else {
        report.spills.skipped += 1
        if (removal.reason === 'changed') {
          report.errors.push({ scope: 'spill', id: spill.directory, message: 'The spill directory changed and was kept.' })
        }
      }
    } catch (error) {
      report.errors.push({ scope: 'spill', id: spill.directory, message: formatError(error) })
    }
  }

  for (const rewindEntry of (plan.rewindSnapshots || [])) {
    if (isBlocked(protectedRewinds, rewindEntry.id)) {
      report.rewind.skipped += 1
      continue
    }
    try {
      const removal = await removeRewindSnapshot(rewindEntry)
      if (removal.removed) {
        report.rewind.removed += 1
        report.rewind.bytes += removal.bytes
      } else {
        report.rewind.skipped += 1
        if (removal.reason === 'changed') {
          report.errors.push({ scope: 'rewind', id: rewindEntry.directory, message: 'The rewind snapshot directory changed and was kept.' })
        }
      }
    } catch (error) {
      report.errors.push({ scope: 'rewind', id: rewindEntry.directory, message: formatError(error) })
    }
  }

  for (const attachment of plan.attachments) {
    if (attachment.deletable !== true || isBlocked(protectedAttachments, attachment.id)) {
      report.attachments.skipped += 1
      continue
    }
    try {
      const removal = await removeAttachment(attachment)
      if (removal.removed) {
        report.attachments.removed += 1
        report.attachments.bytes += removal.bytes
      } else {
        report.attachments.skipped += 1
      }
    } catch (error) {
      report.errors.push({ scope: 'attachment', id: attachment.id, message: formatError(error) })
    }
  }

  for (const wt of (plan.worktrees || [])) {
    const blockedByFailed = protectedWorktreeSessions === 'all' ||
      (protectedWorktreeSessions !== null && wt.sessionIds.some((sid) => protectedWorktreeSessions.has(sid)))
    if (blockedByFailed) {
      report.worktrees.skipped += 1
      continue
    }
    try {
      const outcome = await removeWorktreeEntry(wt, worktreeHelpers, { force: forceDirtyWorktrees })
      if (outcome.worktreeRemoved) {
        report.worktrees.removed += 1
        report.worktrees.bytes += outcome.bytes
      }
      if (outcome.branchRemoved) report.worktrees.branchesRemoved += 1
      if (outcome.pruned) report.worktrees.pruned += 1
      if (outcome.skipped) report.worktrees.skipped += 1
    } catch (error) {
      report.errors.push({ scope: 'worktree', id: wt.path, message: formatError(error) })
    }
  }

  /* Phase 5: Background reconciliation for the derived search index. */
  if ((report.sessions.removed > 0 || report.subagents.removed > 0) && typeof ctx.sessionQuery.searchSessions === 'function') {
    Promise.resolve()
      .then(() => ctx.sessionQuery.searchSessions({ query: 'session-cleaner', limit: 1 }))
      .catch(() => {})
  }

  completePlanToken(tokenRecord)
  return report
}

/* ------------------------------------------------------------------------- *
 * Orphan residuals & rebuildable cache maintenance (Settings only)
 * ------------------------------------------------------------------------- */

function hasLiveSubagentChain(sessionId, ctx, snapshotById, workspaceIds, archivedIds, memo) {
  if (memo.has(sessionId)) return memo.get(sessionId)
  const visiting = new Set()
  const chain = []
  let currentId = sessionId
  let alive = false
  while (typeof currentId === 'string' && currentId.length > 0) {
    if (visiting.has(currentId)) {
      alive = true
      break
    }
    visiting.add(currentId)
    chain.push(currentId)
    if (isSessionOpen(ctx, currentId) || isAgentRunning(ctx, currentId)) {
      alive = true
      break
    }
    if (workspaceIds.has(currentId) || archivedIds.has(currentId)) {
      alive = true
      break
    }
    const snap = snapshotById.get(currentId)
    if (snap === undefined) {
      alive = false
      break
    }
    if (!isCascadedChildOrigin(snap.header?.origin)) {
      alive = true
      break
    }
    currentId = snap.header?.parentSession
  }
  for (const id of chain) memo.set(id, alive)
  return alive
}

async function scanOrphanCheckpoints(ctx, allKnownIds, warnings) {
  const dir = join(homeDirectory(), 'storages', 'session_projcache', 'sessions')
  const storageRoot = join(homeDirectory(), 'storages')
  const items = []
  let dirEntries
  try {
    dirEntries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') warnings.push(`Checkpoints: cannot scan ${dir} (${describeFsError(error)}).`)
    return items
  }
  for (const entry of dirEntries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    const match = /^([A-Za-z0-9._-]+)\.json(?:\.bak\..+)?$/.exec(entry.name)
    if (match === null) continue
    const id = match[1]
    if (!isSafeSessionId(id) || allKnownIds.has(id) || isSessionOpen(ctx, id) || isAgentRunning(ctx, id)) continue
    const path = join(dir, entry.name)
    if (await hasSymlinkAncestor(path, storageRoot)) continue
    const info = await lstatSafe(path)
    if (info !== undefined && info.isFile() && !info.isSymbolicLink()) {
      items.push({ id, path, bytes: info.size })
    }
  }
  return items
}

async function scanOrphanRewinds(ctx, allKnownIds) {
  const root = rewindSnapshotsRoot()
  const items = []
  let dirEntries
  try {
    dirEntries = await readdir(root, { withFileTypes: true })
  } catch {
    return items
  }
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeSessionId(entry.name)) continue
    if (allKnownIds.has(entry.name) || isSessionOpen(ctx, entry.name) || isAgentRunning(ctx, entry.name)) continue
    const inspected = await inspectRewindSnapshot(entry.name)
    if (inspected !== undefined && inspected.symlink !== true) items.push(inspected)
  }
  return items
}

async function scanOrphanAttachments(ctx, snapshots, warnings, onProgress) {
  const attachmentRoot = join(homeDirectory(), 'attachments', 'v1')
  const byId = new Map()
  for (const sub of ['objects', 'file-objects', 'files']) {
    const base = join(attachmentRoot, sub)
    let prefixes
    try {
      prefixes = await readdir(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const prefixEntry of prefixes) {
      if (!prefixEntry.isDirectory() || prefixEntry.isSymbolicLink() || !/^[0-9a-f]{2}$/i.test(prefixEntry.name)) continue
      const prefixDir = join(base, prefixEntry.name)
      let files
      try {
        files = await readdir(prefixDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const fileEntry of files) {
        if (fileEntry.isSymbolicLink() || !/^[0-9a-f]{64}$/i.test(fileEntry.name)) continue
        const digest = fileEntry.name.toLowerCase()
        const id = `sha256:${digest}`
        const full = join(prefixDir, fileEntry.name)
        let bytes = 0
        if (fileEntry.isFile()) bytes = await sizeOfFile(full)
        else if (fileEntry.isDirectory() && sub === 'files') bytes = await sizeOfDirectory(full)
        else continue
        const prev = byId.get(id)
        if (prev === undefined) byId.set(id, { id, digest, bytes })
        else prev.bytes += bytes
      }
    }
  }
  if (byId.size === 0) return { items: [], verified: true }

  if (snapshots.length > MAX_REFERENCE_SESSIONS) {
    warnings.push(`There are more than ${MAX_REFERENCE_SESSIONS} Sessions; orphan attachments were skipped for safety.`)
    return { items: [], verified: false }
  }
  const indexed = await indexRemainingSessions(ctx, snapshots, warnings, {
    reason: 'attachments cannot be proven unreferenced and were skipped.',
    onProgress,
  })
  if (indexed.unreadable) {
    return { items: [], verified: false }
  }
  const items = []
  for (const item of byId.values()) {
    if (!indexed.referenced.has(item.id)) items.push(item)
  }
  return { items, verified: true }
}

async function scanRequestImageCache() {
  const root = join(homeDirectory(), 'cache', 'attachments', 'request-images')
  const items = []
  const rootInfo = await lstatSafe(root)
  if (rootInfo === undefined || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return items
  const stack = [root]
  let seen = 0
  while (stack.length > 0 && seen < MAX_LOG_SCAN_ENTRIES) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen > MAX_LOG_SCAN_ENTRIES) break
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        const info = await lstatSafe(full)
        if (info !== undefined && info.isFile() && !info.isSymbolicLink()) {
          items.push({ path: full, root, bytes: info.size })
        }
      }
    }
  }
  return items
}

async function scanStaleTempDirs(ctx, onProgress) {
  const tempHook = testHook('tempRoot')
  const tempBase = resolve(typeof tempHook === 'function' ? tempHook() : tmpdir())
  const ageHook = testHook('staleTempAgeMs')
  const staleAgeMs = typeof ageHook === 'function' ? ageHook() : DEFAULT_STALE_TEMP_AGE_MS
  const cutoff = Date.now() - staleAgeMs

  let activeSpillRoot
  try {
    const spill = typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined
    if (spill !== undefined && typeof spill.root === 'string' && isAbsolute(spill.root)) {
      activeSpillRoot = resolve(spill.root)
    }
  } catch {
    activeSpillRoot = undefined
  }

  const items = []
  let entries
  try {
    entries = await readdir(tempBase, { withFileTypes: true })
  } catch {
    return items
  }
  const totalEntries = entries.length
  let processed = 0
  for (const entry of entries) {
    processed += 1
    if (typeof onProgress === 'function') {
      onProgress(processed, totalEntries)
    }
    if (!entry.isDirectory() || entry.isSymbolicLink() || !STALE_TEMP_PREFIX_RE.test(entry.name)) continue
    const full = join(tempBase, entry.name)
    if (activeSpillRoot !== undefined && samePath(full, activeSpillRoot)) continue
    const info = await lstatSafe(full)
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory() || info.mtimeMs > cutoff) continue

    let childRecent = false
    try {
      const children = await readdir(full, { withFileTypes: true })
      for (const child of children) {
        const childInfo = await lstatSafe(join(full, child.name))
        if (childInfo !== undefined && childInfo.mtimeMs > cutoff) {
          childRecent = true
          break
        }
      }
    } catch {
      continue
    }
    if (childRecent) continue
    items.push({ path: full, base: tempBase, name: entry.name, bytes: await sizeOfDirectory(full) })
  }
  return items
}

async function scanLegacyJournals() {
  const home = homeDirectory()
  const items = []
  const filePath = join(home, LEGACY_JOURNAL_FILE)
  const fileInfo = await lstatSafe(filePath)
  if (fileInfo !== undefined && fileInfo.isFile() && !fileInfo.isSymbolicLink()) {
    items.push({ path: filePath, kind: 'file', home, bytes: fileInfo.size })
  }
  const histPath = join(home, LEGACY_JOURNAL_HISTORY_DIR)
  const histInfo = await lstatSafe(histPath)
  if (histInfo !== undefined && histInfo.isDirectory() && !histInfo.isSymbolicLink()) {
    items.push({ path: histPath, kind: 'dir', home, bytes: await sizeOfDirectory(histPath) })
  }
  return items
}

async function buildOrphanScan(ctx, onProgress) {
  const emit = typeof onProgress === 'function' ? onProgress : () => {}
  await assertSupportedPersistence(ctx)
  emit(5, 'init')
  const snapshots = await ctx.sessionPersistence.list()
  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const registry = ctx.workspaceRegistry
  const workspaceIds = new Set()
  for (const workspace of registry.list()) {
    for (const sessionId of workspace.sessionIds) workspaceIds.add(sessionId)
  }
  const archivedIds = new Set(registry.archivedSessionIds)
  const pinnedIds = new Set(Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : [])
  const pendingIds = await readPendingIds()
  const allKnownIds = new Set([
    ...snapshotById.keys(),
    ...workspaceIds,
    ...archivedIds,
    ...pinnedIds,
    ...pendingIds,
  ])

  const warnings = []
  const root = persistenceRoot(ctx)
  const chainMemo = new Map()
  const orphanSubIds = []
  for (const snapshot of snapshots) {
    const id = snapshot.header?.id
    if (!isCascadedChildOrigin(snapshot.header?.origin) || !isSafeSessionId(id)) continue
    if (!hasLiveSubagentChain(id, ctx, snapshotById, workspaceIds, archivedIds, chainMemo)) {
      orphanSubIds.push(id)
    }
  }

  emit(10, 'subagents', 0, orphanSubIds.length)
  const subagentCollector = {
    attachments: new Map(),
    unreadable: new Set(),
    rewindSnapshots: [],
  }
  const orphanSubagentSessions = []
  let subLogBytes = 0
  let subProjBytes = 0
  let subRewindBytes = 0
  for (let i = 0; i < orphanSubIds.length; i += 1) {
    const id = orphanSubIds[i]
    const inspected = await inspectTargetSessionArtifact(ctx, root, id, snapshotById.get(id), undefined, warnings, subagentCollector)
    orphanSubagentSessions.push(inspected.entry)
    subLogBytes += inspected.logBytes
    subProjBytes += inspected.projectionBytes
    subRewindBytes += inspected.rewindBytes
    emit(10 + ((i + 1) / orphanSubIds.length) * 15, 'subagents', i + 1, orphanSubIds.length)
  }
  const orphanSubagentSpills = orphanSubIds.length > 0 ? await findSpillDirectories(ctx, orphanSubIds) : []
  const subSpillBytes = orphanSubagentSpills.reduce((sum, s) => sum + s.bytes, 0)

  emit(28, 'checkpoints')
  const checkpoints = await scanOrphanCheckpoints(ctx, allKnownIds, warnings)
  emit(35, 'rewinds')
  const rewinds = await scanOrphanRewinds(ctx, allKnownIds)
  emit(42, 'attachments', 0, snapshots.length)
  const orphanAttachmentsResult = await scanOrphanAttachments(ctx, snapshots, warnings, (done, total) => {
    const ratio = total > 0 ? done / total : 1
    emit(42 + ratio * 38, 'attachments', done, total)
  })
  emit(82, 'requestImages')
  const requestImages = await scanRequestImageCache()
  emit(88, 'tempDirs')
  const staleTempDirs = await scanStaleTempDirs(ctx, (done, total) => {
    const ratio = total > 0 ? done / total : 1
    emit(88 + ratio * 8, 'tempDirs', done, total)
  })
  emit(97, 'legacyJournals')
  const legacyJournals = await scanLegacyJournals()

  const data = {
    orphanSubagents: {
      sessions: orphanSubagentSessions,
      spills: orphanSubagentSpills,
      rewindSnapshots: subagentCollector.rewindSnapshots,
      attachments: subagentCollector.attachments,
      unreadable: subagentCollector.unreadable,
      count: orphanSubagentSessions.length,
      bytes: subLogBytes + subProjBytes + subSpillBytes + subRewindBytes,
    },
    orphanCheckpoints: {
      items: checkpoints,
      count: checkpoints.length,
      bytes: checkpoints.reduce((sum, item) => sum + item.bytes, 0),
    },
    orphanRewindSnapshots: {
      items: rewinds,
      count: rewinds.length,
      bytes: rewinds.reduce((sum, item) => sum + item.bytes, 0),
    },
    orphanAttachments: {
      items: orphanAttachmentsResult.items,
      verified: orphanAttachmentsResult.verified,
      count: orphanAttachmentsResult.items.length,
      bytes: orphanAttachmentsResult.items.reduce((sum, item) => sum + item.bytes, 0),
    },
    requestImageCache: {
      items: requestImages,
      count: requestImages.length,
      bytes: requestImages.reduce((sum, item) => sum + item.bytes, 0),
    },
    staleTempDirs: {
      items: staleTempDirs,
      count: staleTempDirs.length,
      bytes: staleTempDirs.reduce((sum, item) => sum + item.bytes, 0),
    },
    legacyJournals: {
      items: legacyJournals,
      count: legacyJournals.length,
      bytes: legacyJournals.reduce((sum, item) => sum + item.bytes, 0),
    },
  }

  const categoryFingerprints = {
    orphanSubagents: JSON.stringify({
      sessions: sessionEntriesFingerprint(data.orphanSubagents.sessions),
      spills: data.orphanSubagents.spills.map((s) => [s.directory, s.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
      rewinds: data.orphanSubagents.rewindSnapshots.map((r) => [r.directory, r.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    }),
    orphanCheckpoints: JSON.stringify(
      checkpoints.map((item) => [item.path, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    ),
    orphanRewindSnapshots: JSON.stringify(
      rewinds.map((item) => [item.directory, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    ),
    orphanAttachments: JSON.stringify({
      verified: orphanAttachmentsResult.verified,
      items: orphanAttachmentsResult.items.map((item) => [item.id, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    }),
    requestImageCache: JSON.stringify(
      requestImages.map((item) => [item.path, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    ),
    staleTempDirs: JSON.stringify(
      staleTempDirs.map((item) => [item.path, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    ),
    legacyJournals: JSON.stringify(
      legacyJournals.map((item) => [item.path, item.bytes]).sort((a, b) => a[0].localeCompare(b[0])),
    ),
  }

  return { data, snapshots, categoryFingerprints, warnings }
}

function summarizeOrphanScan(scan, confirmToken) {
  const categories = {}
  let totalBytes = 0
  for (const key of ORPHAN_CATEGORIES) {
    const cat = scan.data[key]
    categories[key] = {
      count: cat.count,
      bytes: cat.bytes,
      ...(key === 'orphanAttachments' ? { verified: cat.verified } : {}),
    }
    totalBytes += cat.bytes
  }
  return {
    categories,
    totalBytes,
    warnings: scan.warnings,
    confirmToken,
  }
}

async function scanOrphans(ctx, onProgress) {
  const emit = typeof onProgress === 'function' ? onProgress : () => {}
  const scan = await buildOrphanScan(ctx, emit)
  const confirmToken = issueToken(orphanPlanTokens, {
    categoryFingerprints: scan.categoryFingerprints,
  })
  emit(100, 'done')
  return summarizeOrphanScan(scan, confirmToken)
}

async function cleanOrphans(ctx, body, tokenRecord) {
  await assertSupportedPersistence(ctx)
  if (tokenRecord === undefined) {
    throw new HttpError(409, 'plan-required', 'Scan residuals again before cleaning.')
  }
  if (body.confirmed !== true) {
    throw new HttpError(400, 'confirmation-required', 'Explicit confirmation is required.')
  }
  const requestedCategories = Array.isArray(body.categories)
    ? [...new Set(body.categories)].filter((key) => ORPHAN_CATEGORIES.includes(key))
    : []
  if (requestedCategories.length === 0) {
    throw new HttpError(400, 'no-orphan-categories', 'Select at least one residual category to clean.')
  }

  const fresh = await buildOrphanScan(ctx)
  for (const key of requestedCategories) {
    if (fresh.categoryFingerprints[key] !== tokenRecord.categoryFingerprints[key]) {
      throw new HttpError(409, 'stale-plan', 'Residual files changed after the scan. Scan again before cleaning.')
    }
  }
  tokenRecord.started = true

  const byCategory = {}
  for (const key of ORPHAN_CATEGORIES) {
    byCategory[key] = { removed: 0, bytes: 0, skipped: 0 }
  }
  const report = {
    freedBytes: 0,
    removedItems: 0,
    byCategory,
    errors: [],
    warnings: [...fresh.warnings],
  }
  const deletedAttachments = new Set()

  if (requestedCategories.includes('orphanAttachments')) {
    const cat = fresh.data.orphanAttachments
    for (const item of cat.items) {
      try {
        const removal = await removeAttachment(item)
        if (removal.removed) {
          deletedAttachments.add(item.id)
          byCategory.orphanAttachments.removed += 1
          byCategory.orphanAttachments.bytes += removal.bytes
        } else {
          byCategory.orphanAttachments.skipped += 1
        }
      } catch (error) {
        report.errors.push({ scope: 'orphanAttachments', id: item.id, message: formatError(error) })
      }
    }
  }

  if (requestedCategories.includes('orphanSubagents')) {
    const sub = fresh.data.orphanSubagents
    const root = persistenceRoot(ctx)
    const failedSub = new Set()
    const subCounter = { removed: 0, missing: 0 }
    const subDummyReport = {
      logs: { removed: 0, bytes: 0 },
      projection: { removed: 0, bytes: 0 },
      errors: report.errors,
      warnings: report.warnings,
    }
    const removedSubIds = new Set()
    for (const session of sub.sessions) {
      const beforeProj = subDummyReport.projection.bytes
      const beforeLog = subDummyReport.logs.bytes
      const res = await removeSingleSessionLogAndCheckpoint(ctx, root, session, subDummyReport, failedSub, subCounter)
      if (res.removed) {
        removedSubIds.add(session.id)
        byCategory.orphanSubagents.removed += 1
        byCategory.orphanSubagents.bytes += (subDummyReport.projection.bytes - beforeProj) + (subDummyReport.logs.bytes - beforeLog)
        sessionScanCache.delete(session.id)
      } else {
        byCategory.orphanSubagents.skipped += 1
      }
    }
    for (const spill of sub.spills) {
      if (failedSub.has(spill.id)) continue
      try {
        const res = await removeSpillDirectory(ctx, spill)
        if (res.removed) byCategory.orphanSubagents.bytes += res.bytes
      } catch (error) {
        report.errors.push({ scope: 'orphanSubagents', id: spill.directory, message: formatError(error) })
      }
    }
    for (const rw of sub.rewindSnapshots) {
      if (failedSub.has(rw.id)) continue
      try {
        const res = await removeRewindSnapshot(rw)
        if (res.removed) byCategory.orphanSubagents.bytes += res.bytes
      } catch (error) {
        report.errors.push({ scope: 'orphanSubagents', id: rw.directory, message: formatError(error) })
      }
    }
    if (removedSubIds.size > 0 && sub.attachments.size > 0 && sub.unreadable.size === 0) {
      const surviving = fresh.snapshots.filter((snap) => !removedSubIds.has(snap.header.id) || failedSub.has(snap.header.id))
      if (surviving.length <= MAX_REFERENCE_SESSIONS) {
        const indexed = await indexRemainingSessions(ctx, surviving, report.warnings)
        if (!indexed.unreadable) {
          for (const att of sub.attachments.values()) {
            if (deletedAttachments.has(att.id) || indexed.referenced.has(att.id)) continue
            if (!/^sha256:[0-9a-f]{64}$/i.test(att.id)) continue
            try {
              const rem = await removeAttachment(att)
              if (rem.removed) {
                deletedAttachments.add(att.id)
                byCategory.orphanSubagents.bytes += rem.bytes
              }
            } catch (error) {
              report.errors.push({ scope: 'orphanSubagents', id: att.id, message: formatError(error) })
            }
          }
        }
      }
    }
    if (removedSubIds.size > 0) {
      announceDeletedSessions(ctx, [...removedSubIds])
    }
    if (removedSubIds.size > 0 && typeof ctx.sessionQuery.searchSessions === 'function') {
      Promise.resolve()
        .then(() => ctx.sessionQuery.searchSessions({ query: 'session-cleaner', limit: 1 }))
        .catch(() => {})
    }
  }

  if (requestedCategories.includes('orphanCheckpoints')) {
    const dir = join(homeDirectory(), 'storages', 'session_projcache', 'sessions')
    const storageRoot = join(homeDirectory(), 'storages')
    for (const item of fresh.data.orphanCheckpoints.items) {
      try {
        if (!samePath(dirname(item.path), dir) || await hasSymlinkAncestor(item.path, storageRoot)) {
          throw new Error('refusing to delete checkpoint outside session_projcache')
        }
        const info = await lstatSafe(item.path)
        if (info === undefined || info.isSymbolicLink() || !info.isFile()) continue
        await unlink(item.path)
        byCategory.orphanCheckpoints.removed += 1
        byCategory.orphanCheckpoints.bytes += info.size
      } catch (error) {
        report.errors.push({ scope: 'orphanCheckpoints', id: item.path, message: formatError(error) })
      }
    }
  }

  if (requestedCategories.includes('orphanRewindSnapshots')) {
    for (const rw of fresh.data.orphanRewindSnapshots.items) {
      try {
        const res = await removeRewindSnapshot(rw)
        if (res.removed) {
          byCategory.orphanRewindSnapshots.removed += 1
          byCategory.orphanRewindSnapshots.bytes += res.bytes
        } else {
          byCategory.orphanRewindSnapshots.skipped += 1
        }
      } catch (error) {
        report.errors.push({ scope: 'orphanRewindSnapshots', id: rw.directory, message: formatError(error) })
      }
    }
  }

  if (requestedCategories.includes('requestImageCache')) {
    const root = join(homeDirectory(), 'cache', 'attachments', 'request-images')
    const parentDirs = new Set()
    for (const item of fresh.data.requestImageCache.items) {
      try {
        if (!isInside(item.path, root) || await hasSymlinkAncestor(item.path, root)) {
          throw new Error('refusing to delete request-image cache entry outside cache root')
        }
        const info = await lstatSafe(item.path)
        if (info === undefined || info.isSymbolicLink() || !info.isFile()) continue
        await unlink(item.path)
        byCategory.requestImageCache.removed += 1
        byCategory.requestImageCache.bytes += info.size
        parentDirs.add(dirname(item.path))
      } catch (error) {
        report.errors.push({ scope: 'requestImageCache', id: item.path, message: formatError(error) })
      }
    }
    for (const dir of [...parentDirs].sort((a, b) => b.length - a.length)) {
      if (!samePath(dir, root) && isInside(dir, root)) {
        try {
          await rmdir(dir)
        } catch {
          /* directory still holds entries */
        }
      }
    }
  }

  if (requestedCategories.includes('staleTempDirs')) {
    let activeSpillRoot
    try {
      const spill = typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined
      if (spill !== undefined && typeof spill.root === 'string' && isAbsolute(spill.root)) activeSpillRoot = resolve(spill.root)
    } catch {
      activeSpillRoot = undefined
    }
    for (const item of fresh.data.staleTempDirs.items) {
      try {
        if (
          !samePath(dirname(item.path), item.base) ||
          !STALE_TEMP_PREFIX_RE.test(basename(item.path)) ||
          (activeSpillRoot !== undefined && samePath(item.path, activeSpillRoot)) ||
          await hasSymlinkAncestor(item.path, item.base)
        ) {
          throw new Error('refusing to remove temp directory outside verified temp scope')
        }
        if (!(await isRealDirectory(item.path))) continue
        const bytes = await sizeOfDirectory(item.path)
        await rm(item.path, { recursive: true, force: false, maxRetries: 3 })
        byCategory.staleTempDirs.removed += 1
        byCategory.staleTempDirs.bytes += bytes
      } catch (error) {
        report.errors.push({ scope: 'staleTempDirs', id: item.path, message: formatError(error) })
      }
    }
  }

  if (requestedCategories.includes('legacyJournals')) {
    const home = homeDirectory()
    for (const item of fresh.data.legacyJournals.items) {
      try {
        if (!samePath(dirname(item.path), home) || await hasSymlinkAncestor(item.path, home)) {
          throw new Error('refusing to delete legacy journal outside DSH_HOME')
        }
        const info = await lstatSafe(item.path)
        if (info === undefined || info.isSymbolicLink()) continue
        if (item.kind === 'file' && info.isFile()) {
          await unlink(item.path)
          byCategory.legacyJournals.removed += 1
          byCategory.legacyJournals.bytes += info.size
        } else if (item.kind === 'dir' && info.isDirectory()) {
          const bytes = await sizeOfDirectory(item.path)
          await rm(item.path, { recursive: true, force: false, maxRetries: 3 })
          byCategory.legacyJournals.removed += 1
          byCategory.legacyJournals.bytes += bytes
        }
      } catch (error) {
        report.errors.push({ scope: 'legacyJournals', id: item.path, message: formatError(error) })
      }
    }
  }

  for (const key of ORPHAN_CATEGORIES) {
    report.removedItems += byCategory[key].removed
    report.freedBytes += byCategory[key].bytes
  }

  completePlanToken(tokenRecord)
  return report
}

async function runStartupFinalization(ctx) {
  let pending
  try {
    pending = await readPendingIds()
  } catch {
    pending = ['retry']
  }
  if (pending.length === 0) return
  await withDeletionLock(async () => {
    let release
    try {
      release = await acquireCleanupLock('startup-finalization')
    } catch (error) {
      if (error instanceof HttpError && error.code === 'cleanup-locked') {
        ctx.logger?.warn?.(`session-cleaner: startup finalization skipped because ${formatError(error)}`)
        return
      }
      throw error
    }
    try {
      await finalizePending(ctx)
    } finally {
      await release()
    }
  })
}

/* ------------------------------------------------------------------------- *
 * HTTP transport & plugin entry
 * ------------------------------------------------------------------------- */

function sendJson(res, status, payload) {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function beginNdjsonStream(req, res) {
  let closed = false
  let lastStage
  let lastPercent = -1
  let lastEmitAt = 0
  const markClosed = () => { closed = true }
  res.on?.('close', markClosed)
  req.on?.('aborted', markClosed)
  if (!res.headersSent) {
    res.statusCode = 200
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-accel-buffering', 'no')
    res.flushHeaders?.()
  }
  const writeLine = (obj) => {
    if (closed || res.writableEnded || res.destroyed) return
    try {
      res.write(`${JSON.stringify(obj)}\n`)
    } catch {
      closed = true
    }
  }
  return {
    progress(percent, stage, current, total) {
      const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(percent) ? percent : 0)))
      const now = Date.now()
      const stageChanged = stage !== lastStage
      if (!stageChanged && clamped < 100 && clamped === lastPercent && now - lastEmitAt < 60) return
      if (!stageChanged && clamped < 100 && now - lastEmitAt < 60) return
      lastStage = stage
      lastPercent = clamped
      lastEmitAt = now
      const event = { type: 'progress', percent: clamped, stage }
      if (typeof current === 'number' && Number.isFinite(current)) event.current = current
      if (typeof total === 'number' && Number.isFinite(total)) event.total = total
      writeLine(event)
    },
    finishOk(value) {
      if (closed || res.writableEnded || res.destroyed) return
      closed = true
      try {
        res.end(`${JSON.stringify({ type: 'result', ok: true, value })}\n`)
      } catch {
        /* client disconnected */
      }
    },
    finishError(error) {
      if (closed || res.writableEnded || res.destroyed) return
      closed = true
      const code = error instanceof HttpError ? error.code : 'internal-error'
      try {
        res.end(`${JSON.stringify({ type: 'result', ok: false, error: { code, message: formatError(error) } })}\n`)
      } catch {
        /* client disconnected */
      }
    },
  }
}

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body-too-large', 'Request body is too large.')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid-json', 'Request body is not valid JSON.')
  }
}

function checkRequestAuth(ctx, req, peer) {
  /* Harness >= 0.2.2-rc.5 authenticates `auth: 'required'` routes in webServer
     via `webserver/authorize` and supplies the admitted Peer as the 3rd arg. */
  if (peer !== undefined && peer !== null) return undefined
  const conn = ctx.connection
  if (conn !== undefined && conn !== null) {
    if (typeof conn.admit === 'function') {
      let url
      try {
        url = new URL(req.url ?? ROUTE_PATH, 'http://localhost').href
      } catch {
        url = `http://localhost${ROUTE_PATH}`
      }
      const admission = conn.admit({
        headers: req.headers,
        method: req.method,
        url,
        transport: 'http',
        socket: req.socket,
      })
      return admission !== undefined && admission !== null && typeof admission.rejection === 'number'
        ? admission.rejection
        : undefined
    }
    if (typeof conn.requestRejection === 'function') {
      return conn.requestRejection(req)
    }
  }
  return 403
}

export function apply(ctx) {
  const handler = async (req, res, peer) => {
    const rejection = checkRequestAuth(ctx, req, peer)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST.' } })
      return
    }
    const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'Send application/json.' } })
      return
    }
    try {
      const body = await readJsonBody(req)
      if (body === null || typeof body !== 'object') {
        throw new HttpError(400, 'invalid-body', 'Request body must be a JSON object.')
      }
      const op = typeof body.op === 'string' ? body.op : ''
      if (op === 'list') {
        if (body.stream === true) {
          const stream = beginNdjsonStream(req, res)
          try {
            stream.finishOk(await listArchived(ctx, stream.progress))
          } catch (error) {
            stream.finishError(error)
          }
          return
        }
        sendJson(res, 200, { ok: true, value: await listArchived(ctx) })
        return
      }
      if (op === 'prepare') {
        const plan = await buildPlan(ctx, body.ids)
        const confirmToken = rememberPlan(body.ids, plan)
        sendJson(res, 200, { ok: true, value: { ...plan, confirmToken } })
        return
      }
      if (op === 'delete') {
        const tokenRecord = claimToken(planTokens, body.confirmToken)
        try {
          const value = await withDeletionLock(async () => {
            const release = await acquireCleanupLock('session-cleanup')
            try {
              return await executeDeletion(ctx, body, tokenRecord)
            } finally {
              await release()
            }
          })
          sendJson(res, 200, { ok: true, value })
        } catch (error) {
          releasePlanToken(tokenRecord)
          throw error
        }
        return
      }
      if (op === 'scan-orphans') {
        if (body.stream === true) {
          const stream = beginNdjsonStream(req, res)
          try {
            stream.finishOk(await scanOrphans(ctx, stream.progress))
          } catch (error) {
            stream.finishError(error)
          }
          return
        }
        sendJson(res, 200, { ok: true, value: await scanOrphans(ctx) })
        return
      }
      if (op === 'clean-orphans') {
        const tokenRecord = claimToken(orphanPlanTokens, body.confirmToken)
        try {
          const value = await withDeletionLock(async () => {
            const release = await acquireCleanupLock('orphan-cleanup')
            try {
              return await cleanOrphans(ctx, body, tokenRecord)
            } finally {
              await release()
            }
          })
          sendJson(res, 200, { ok: true, value })
        } catch (error) {
          releasePlanToken(tokenRecord)
          throw error
        }
        return
      }
      sendJson(res, 400, { ok: false, error: { code: 'unknown-op', message: 'Unknown operation.' } })
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      const code = error instanceof HttpError ? error.code : 'internal-error'
      sendJson(res, status, {
        ok: false,
        error: { code, message: formatError(error) },
      })
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    auth: 'required',
    handler,
  }), `session-cleaner: POST ${ROUTE_PATH}`)

  void runStartupFinalization(ctx).catch((error) => {
    ctx.logger?.warn?.(`session-cleaner: startup finalization failed: ${formatError(error)}`)
  })
}
