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
const ATTACHMENT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_ATTACHMENT_CACHE = 200
const PLAN_TOKEN_TTL_MS = 15 * 60 * 1000
const MAX_PLAN_TOKENS = 50
const PAGE_EVENTS = 500
const MAX_EVENTS_PER_SESSION = 100000
const MAX_LOG_SCAN_ENTRIES = 50000
const PENDING_FILE = 'session-cleaner-pending.json'
const LOCK_FILE = 'session-cleaner.lock'
const LOCK_INCOMPLETE_STALE_MS = 30000
const LOCK_RETRY_DELAY_MS = 100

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
 * Attachment reference extraction & LRU cache
 * ------------------------------------------------------------------------- */

async function readEvents(ctx, id) {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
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

const attachmentCache = new Map()

function cachedAttachments(id, revision) {
  const entry = attachmentCache.get(id)
  if (entry === undefined) return undefined
  if (entry.revision !== revision) return undefined
  if (Date.now() - entry.time > ATTACHMENT_CACHE_TTL_MS) {
    attachmentCache.delete(id)
    return undefined
  }
  attachmentCache.delete(id)
  attachmentCache.set(id, entry)
  return entry.result
}

function rememberAttachments(id, revision, result) {
  if (typeof revision !== 'string' && typeof revision !== 'number') return
  attachmentCache.delete(id)
  while (attachmentCache.size >= MAX_ATTACHMENT_CACHE) {
    const oldest = attachmentCache.keys().next().value
    if (oldest === undefined) break
    attachmentCache.delete(oldest)
  }
  attachmentCache.set(id, { revision, result, time: Date.now() })
}

async function attachmentsFor(ctx, id, revision) {
  const cached = cachedAttachments(id, revision)
  if (cached !== undefined) return cached
  const read = await readEvents(ctx, id)
  const result = {
    attachments: extractAttachments(read.events),
    truncated: read.truncated,
  }
  rememberAttachments(id, revision, result)
  return result
}

async function indexRemainingAttachments(ctx, snapshots, warnings) {
  const referenced = new Map()
  let unreadable = false
  let index = 0
  const workers = Array.from({ length: Math.min(4, snapshots.length) }, async () => {
    while (index < snapshots.length) {
      const current = snapshots[index]
      index += 1
      let result
      try {
        const live = ctx.sessions.get(current.header.id)
        if (live !== undefined && typeof live.snapshotEvents === 'function') {
          const events = live.snapshotEvents()
          if (events.length >= MAX_EVENTS_PER_SESSION) {
            throw new Error(`live event log reaches the ${MAX_EVENTS_PER_SESSION}-event scan limit`)
          }
          result = { attachments: extractAttachments(events), truncated: false }
        } else {
          result = await attachmentsFor(ctx, current.header.id, current.revision)
        }
      } catch (error) {
        unreadable = true
        warnings.push(`Session ${current.header.id}: its event log could not be read (${formatError(error)}); attachments cannot be proven unreferenced and will be kept.`)
        continue
      }
      if (result.truncated === true) {
        unreadable = true
        warnings.push(`Session ${current.header.id}: its event log exceeds ${MAX_EVENTS_PER_SESSION} events; attachments cannot be proven unreferenced and will be kept.`)
        continue
      }
      for (const attachmentId of result.attachments.keys()) {
        const users = referenced.get(attachmentId)
        if (users === undefined) referenced.set(attachmentId, new Set([current.header.id]))
        else users.add(current.header.id)
      }
    }
  })
  await Promise.all(workers)
  return { referenced, unreadable }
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

async function removeProjectionCache(ctx, id, warnings, expectedBytes) {
  const path = projectionCachePath(id)
  if (await hasSymlinkAncestor(path, join(homeDirectory(), 'storages'))) {
    const error = new Error('path crosses a symlink or junction')
    warnings.push(`Projection checkpoint ${id}: ${error.message}; kept.`)
    return { status: 'failed', removed: false, bytes: 0, path, error }
  }
  const statResult = await lstatResult(path)
  if (statResult.error !== undefined) {
    if (errorCode(statResult.error) === 'ENOENT') {
      return { status: 'missing', removed: false, bytes: 0, path }
    }
    return {
      status: 'failed',
      removed: false,
      bytes: 0,
      path,
      error: new Error(`cannot inspect checkpoint: ${describeFsError(statResult.error)}`),
    }
  }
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
  const bytes = info.size
  if (typeof expectedBytes === 'number' && bytes !== expectedBytes) {
    return { status: 'changed', removed: false, bytes: 0, path }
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
        const workspace = workspaces.find((item) => item.sessionIds.includes(id))
        if (workspace !== undefined) await workspace.detachSession(id)
        await registry.unarchiveSession(id)
        await registry.unpinSession(id)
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

const planTokens = new Map()

function planFingerprint(plan) {
  const sessions = (plan.sessions || [])
    .map((session) => [
      session.id,
      session.revision ?? null,
      session.logManifestHash ?? null,
      session.logBytes ?? 0,
      session.projectionCache?.exists === true,
      session.projectionCache?.bytes ?? 0,
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const attachments = (plan.attachments || [])
    .map((attachment) => [attachment.id, attachment.deletable === true, attachment.bytes ?? 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  const spills = (plan.spills || [])
    .map((spill) => [spill.directory, spill.bytes ?? 0])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  return JSON.stringify({ sessions, attachments, spills })
}

function prunePlanTokens() {
  const now = Date.now()
  for (const [token, record] of planTokens) {
    if (record.expiresAt <= now) planTokens.delete(token)
  }
  while (planTokens.size > MAX_PLAN_TOKENS) {
    const oldest = planTokens.keys().next().value
    if (oldest === undefined) break
    planTokens.delete(oldest)
  }
}

function rememberPlan(ids, plan) {
  prunePlanTokens()
  const token = randomBytes(24).toString('base64url')
  planTokens.set(token, {
    ids: [...new Set(ids)].sort(),
    fingerprint: planFingerprint(plan),
    expiresAt: Date.now() + PLAN_TOKEN_TTL_MS,
    state: 'ready',
    started: false,
  })
  prunePlanTokens()
  return token
}

function claimPlanToken(token) {
  if (typeof token !== 'string' || token.length === 0) return undefined
  const record = planTokens.get(token)
  if (record === undefined) return undefined
  if (record.expiresAt <= Date.now()) {
    planTokens.delete(token)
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

async function listArchived(ctx) {
  const registry = ctx.workspaceRegistry
  const pending = new Set(await readPendingIds())
  const archivedIds = [...registry.archivedSessionIds]
    .filter(isSafeSessionId)
    .filter((id) => !pending.has(id))
  const snapshots = await ctx.sessionPersistence.list()
  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const workspaceBySession = new Map()
  for (const workspace of registry.list()) {
    for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace)
  }
  let titles = new Map()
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
  const sessions = archivedIds.map((id) => {
    const snapshot = snapshotById.get(id)
    const workspace = workspaceBySession.get(id)
    return {
      id,
      title: titles.get(id) ?? undefined,
      cwd: snapshot?.header.cwd,
      createdAt: snapshot?.header.createdAt ?? 0,
      sizeBytes: snapshot?.sizeBytes ?? 0,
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
  return {
    sessions,
    pendingIds: [...pending],
    totalBytes: sessions.reduce((sum, session) => sum + (session.sizeBytes || 0), 0),
  }
}

async function buildPlan(ctx, ids) {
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
  const attachments = new Map()
  const warnings = []
  const unreadable = new Set()
  let sessionBytes = 0
  let projectionBytes = 0

  for (const id of unique) {
    const snapshot = snapshotById.get(id)
    const cachePath = projectionCachePath(id)
    const cacheSize = await sizeOfFile(cachePath)
    projectionBytes += cacheSize

    const entry = {
      id,
      title: titles.get(id) ?? undefined,
      cwd: snapshot?.header.cwd,
      revision: snapshot?.revision,
      open: isSessionOpen(ctx, id),
      missing: snapshot === undefined,
      logDir: undefined,
      logBytes: 0,
      logManifestHash: null,
      logMissing: snapshot === undefined,
      logError: undefined,
      projectionCache: { path: cachePath, exists: cacheSize > 0, bytes: cacheSize },
      readError: undefined,
    }

    if (snapshot !== undefined) {
      const logResult = await resolveSessionDirectoryResult(root, snapshot.header, id)
      if (logResult.directory !== undefined) {
        entry.logDir = logResult.directory
        const logStats = await scanLogDirectory(logResult.directory)
        entry.logBytes = logStats.bytes
        entry.logManifestHash = logStats.manifestHash
        sessionBytes += logStats.bytes
        if (logStats.complete !== true) {
          warnings.push(`Session ${id}: log size could not be fully read (${logStats.errors[0] ?? 'scan incomplete'}).`)
        }
      } else if (logResult.error !== undefined) {
        entry.logError = `cannot inspect the log directory: ${describeFsError(logResult.error)}`
        warnings.push(`Session ${id}: ${entry.logError}; its archive and checkpoint records will be kept.`)
      } else {
        entry.logMissing = true
      }

      try {
        const read = await attachmentsFor(ctx, id, snapshot.revision)
        if (read.truncated === true) {
          unreadable.add(id)
          entry.readError = `event log exceeds ${MAX_EVENTS_PER_SESSION} events`
          warnings.push(`Session ${id}: ${entry.readError}; attachments will be kept to avoid deleting a shared object.`)
        } else {
          for (const attachment of read.attachments.values()) {
            if (!attachments.has(attachment.id)) attachments.set(attachment.id, attachment)
          }
          const live = ctx.sessions.get(id)
          if (live !== undefined && typeof live.snapshotEvents === 'function') {
            for (const attachment of extractAttachments(live.snapshotEvents()).values()) {
              if (!attachments.has(attachment.id)) attachments.set(attachment.id, attachment)
            }
          }
        }
      } catch (error) {
        unreadable.add(id)
        entry.readError = formatError(error)
        warnings.push(`Session ${id}: event log could not be read (${entry.readError}); attachments will be kept.`)
      }
    }

    sessions.push(entry)
  }

  const spills = await findSpillDirectories(ctx, unique)
  const spillBytes = spills.reduce((sum, spill) => sum + spill.bytes, 0)

  let remainingUnreadable = false
  let referenced = new Map()
  if (attachments.size > 0) {
    const remaining = snapshots.filter((snapshot) => !unique.includes(snapshot.header.id))
    if (remaining.length > MAX_REFERENCE_SESSIONS) {
      remainingUnreadable = true
      warnings.push(`There are more than ${MAX_REFERENCE_SESSIONS} remaining Sessions; attachment sharing was not checked so attachments will be kept.`)
    } else {
      const indexed = await indexRemainingAttachments(ctx, remaining, warnings)
      remainingUnreadable = indexed.unreadable
      referenced = indexed.referenced
    }
  }

  const attachmentList = []
  for (const attachment of attachments.values()) {
    const users = referenced.get(attachment.id)
    const sharedWith = users === undefined ? [] : [...users].filter((id) => !unique.includes(id))
    const recognized = /^sha256:[0-9a-f]{64}$/i.test(attachment.id)
    const deletable = recognized && !remainingUnreadable && sharedWith.length === 0 && unreadable.size === 0
    let reasonCode
    if (!recognized) reasonCode = 'unrecognised'
    else if (unreadable.size > 0) reasonCode = 'unreadable-selected'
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

  const attachmentBytes = attachmentList
    .filter((item) => item.deletable)
    .reduce((sum, item) => sum + item.bytes, 0)

  return {
    sessions,
    attachments: attachmentList,
    spills,
    warnings,
    totals: {
      sessionBytes,
      projectionBytes,
      attachmentBytes,
      spillBytes,
      totalBytes: sessionBytes + projectionBytes + attachmentBytes + spillBytes,
    },
  }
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
  for (const session of plan.sessions) {
    if (isAgentRunning(ctx, session.id)) {
      throw new HttpError(409, 'session-live', `Session ${session.id} is still running; stop it before deleting.`)
    }
  }
  tokenRecord.started = true

  const report = {
    sessions: { requested: plan.sessions.length, removed: 0, missing: 0, deferred: 0 },
    logs: { removed: 0, bytes: 0 },
    projection: { removed: 0, bytes: 0 },
    attachments: { removed: 0, bytes: 0, skipped: 0 },
    spills: { removed: 0, bytes: 0, skipped: 0 },
    pending: [],
    errors: [],
    warnings: [...plan.warnings],
  }

  const workspaceBySession = new Map()
  for (const workspace of ctx.workspaceRegistry.list()) {
    for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace)
  }

  const root = persistenceRoot(ctx)
  const failedSessions = new Set()
  const removedSessions = []

  /* Phase 1: Verify log accessibility first, then remove checkpoint & log. */
  for (const session of plan.sessions) {
    const id = session.id
    const workspace = workspaceBySession.get(id)

    if (isAgentRunning(ctx, id)) {
      failedSessions.add(id)
      report.errors.push({ scope: 'session-live', id, message: 'The Session started running; its log was kept.' })
      continue
    }

    const wasOpen = isSessionOpen(ctx, id)
    let logResolution
    if (session.missing === true) {
      logResolution = { missing: true }
    } else {
      logResolution = await resolveSessionDirectoryResult(root, { cwd: session.cwd }, id)
      if (logResolution.error !== undefined) {
        failedSessions.add(id)
        report.errors.push({
          scope: 'session-log',
          id,
          message: `cannot inspect the Session log directory: ${describeFsError(logResolution.error)}`,
        })
        continue
      }
    }

    if (isAgentRunning(ctx, id)) {
      failedSessions.add(id)
      report.errors.push({ scope: 'session-live', id, message: 'The Session started running before deletion; its log was kept.' })
      continue
    }

    const expectedProjectionBytes = session.projectionCache?.exists === true
      ? session.projectionCache.bytes
      : undefined
    const projection = await removeProjectionCache(ctx, id, report.warnings, expectedProjectionBytes)
    if (projection.removed) {
      report.projection.removed += 1
      report.projection.bytes += projection.bytes
    } else if (projection.status === 'changed') {
      report.errors.push({ scope: 'projection', id, message: 'The checkpoint changed and was kept.' })
    } else if (projection.status === 'failed') {
      report.errors.push({ scope: 'projection', id, message: formatError(projection.error) })
    }

    if (logResolution.missing === true) {
      report.sessions.missing += 1
    } else {
      try {
        const removal = await removeSessionDirectory(root, logResolution.directory, id, session.logManifestHash)
        if (removal.removed) {
          report.logs.removed += 1
          report.logs.bytes += removal.bytes
        } else {
          report.sessions.missing += 1
        }
      } catch (error) {
        failedSessions.add(id)
        report.errors.push({ scope: 'session-log', id, message: formatError(error) })
        continue
      }
    }

    report.sessions.removed += 1
    removedSessions.push({ session, wasOpen, workspace })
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
      attachmentCache.delete(id)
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
      attachmentCache.delete(id)
      continue
    }
    try {
      await ctx.workspaceRegistry.unarchiveSession(id)
    } catch (error) {
      report.errors.push({ scope: 'unarchive', id, message: formatError(error) })
      await deferPending(id, `Session ${id}: files were removed, but unarchiving failed; bookkeeping will retry on the next start.`)
      attachmentCache.delete(id)
      continue
    }
    try {
      await ctx.workspaceRegistry.unpinSession(id)
    } catch (error) {
      report.errors.push({ scope: 'unpin', id, message: formatError(error) })
      await deferPending(id, `Session ${id}: files were removed, but unpinning failed; bookkeeping will retry on the next start.`)
    }
    attachmentCache.delete(id)
  }

  /* Phase 3: Protect artifacts still referenced by any Session whose log failed to delete. */
  let protectedAttachments = null
  let protectedSpills = null
  if (failedSessions.size > 0) {
    protectedAttachments = new Set()
    protectedSpills = new Set(failedSessions)
    try {
      const snapshots = await ctx.sessionPersistence.list()
      const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
      for (const id of failedSessions) {
        const snapshot = snapshotById.get(id)
        if (snapshot === undefined) continue
        const read = await attachmentsFor(ctx, id, snapshot.revision)
        if (read.truncated === true) throw new Error('surviving Session log exceeds the event limit')
        for (const attachmentId of read.attachments.keys()) protectedAttachments.add(attachmentId)
      }
    } catch (error) {
      protectedAttachments = 'all'
      protectedSpills = 'all'
      report.warnings.push(`A surviving Session could not be inspected (${formatError(error)}); attachments and spill directories were kept.`)
    }
    report.warnings.push(`${failedSessions.size} Session log(s) could not be deleted; artifacts referenced by surviving Sessions were kept.`)
  }

  const isBlocked = (set, key) => set === 'all' || (set !== null && set.has(key))

  /* Phase 4: Spilled tool output & unreferenced attachments. */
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

  /* Phase 5: Background reconciliation for the derived search index. */
  if (report.sessions.removed > 0 && typeof ctx.sessionQuery.searchSessions === 'function') {
    Promise.resolve()
      .then(() => ctx.sessionQuery.searchSessions({ query: 'session-cleaner', limit: 1 }))
      .catch(() => {})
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

export function apply(ctx) {
  const handler = async (req, res) => {
    const rejection = ctx.connection.requestRejection(req)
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
        const tokenRecord = claimPlanToken(body.confirmToken)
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
    handler,
  }), `session-cleaner: POST ${ROUTE_PATH}`)

  void runStartupFinalization(ctx).catch((error) => {
    ctx.logger?.warn?.(`session-cleaner: startup finalization failed: ${formatError(error)}`)
  })
}
