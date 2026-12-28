import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { apply } from '../index.js'

const execFileAsync = promisify(execFile)

async function gitCmd(cwd, args, options = {}) {
  const result = await execFileAsync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'nul' : '/dev/null',
      GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'nul' : '/dev/null',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    ...options,
  })
  return (result.stdout ?? '').trim()
}

let sequence = 0
function nextId() {
  sequence += 1
  return `session-00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`
}

function spillHashDir(id) {
  return `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

async function makeHarness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-cleaner-test-'))
  const home = join(root, 'dsh-home')
  await mkdir(home, { recursive: true })
  process.env.DSH_HOME = home

  const workspacePath = options.workspacePath ?? join(root, 'workspace')
  await mkdir(workspacePath, { recursive: true })

  const id = options.id ?? nextId()
  const snapshots = options.snapshots ?? [
    { header: { id, cwd: workspacePath, createdAt: Date.now() - 600000 }, revision: 'r1', sizeBytes: 128, eventCount: 4 },
  ]
  const events = options.events ?? []
  const eventsById = new Map(options.eventsById ?? [[id, events]])
  if (!eventsById.has(id)) eventsById.set(id, events)
  const liveById = options.liveById ?? new Map(options.live ?? [])
  const openErrorIds = new Set(options.openErrorIds ?? [])
  const sessionIds = options.sessionIds ?? [id]
  const skipSessionDirs = new Set(options.skipSessionDirs ?? [])
  const sessionDirs = new Map()
  for (const sessionId of sessionIds) {
    const directory = join(home, 'sessions', '--test--', sessionId)
    if (!skipSessionDirs.has(sessionId)) {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'session-log-payload')
    }
    sessionDirs.set(sessionId, directory)
  }
  const sessionDir = sessionDirs.get(id)

  if (options.projection === true) {
    const projDir = join(home, 'storages', 'session_projcache', 'sessions')
    await mkdir(projDir, { recursive: true })
    await writeFile(join(projDir, `${id}.json`), '{"checkpoint":1}')
    if (options.projectionBackup === true) {
      await writeFile(join(projDir, `${id}.json.bak.1`), '{"checkpoint":0}')
    }
  }

  let spillRoot
  if (options.spillRoot === true) {
    spillRoot = join(root, 'spill-root')
    await mkdir(spillRoot, { recursive: true })
  } else if (typeof options.spillRootPath === 'string') {
    spillRoot = options.spillRootPath
    await mkdir(spillRoot, { recursive: true })
  }

  const inheritedCounts = options.inheritedCounts ?? new Map()
  const workingDirs = options.workingDirs ?? new Map()
  const agentStatuses = options.agentStatuses ?? new Map()

  const workspace = {
    id: 'workspace-1',
    title: 'Workspace',
    path: workspacePath,
    sessionIds: [...sessionIds],
    detached: [],
    async detachSession(sessionId) {
      if (options.detachError === true) throw new Error('simulated detach failure')
      this.detached.push(sessionId)
      this.sessionIds = this.sessionIds.filter((entry) => entry !== sessionId)
    },
  }
  const archived = new Set(options.archivedIds ?? [id])
  const unpinned = []
  let searchReconciled = 0

  if (Array.isArray(options.pendingIds) && options.pendingIds.length > 0) {
    await writeFile(join(home, 'session-cleaner-pending.json'), JSON.stringify(options.pendingIds))
  }

  let route
  const extraServices = options.services ?? {}
  const ctx = {
    effect(fn) { return fn() },
    get(serviceName) {
      if (serviceName === 'spillStore' && spillRoot !== undefined) return { root: spillRoot }
      if (serviceName === 'workingDirectory' && workingDirs.size > 0) {
        return { get(sessionObj) { return workingDirs.get(sessionObj?.id) } }
      }
      if (Object.hasOwn(extraServices, serviceName)) return extraServices[serviceName]
      return undefined
    },
    ...(options.registry !== undefined ? { registry: options.registry } : {}),
    webServer: { register(value) { route = value; return () => {} } },
    connection: options.connection ?? {
      admit(request) {
        if (typeof options.requestRejection === 'function') {
          const code = options.requestRejection(request)
          if (code !== undefined) return { rejection: code }
        }
        return { peer: { principal: { kind: 'owner' } } }
      },
    },
    sessionPersistence: options.sqlitePersistence === true
      ? new (class SqliteSessionPersistence {
          constructor() { this.root = join(home, 'sessions') }
          async list() { return snapshots }
          async open(sessionId) {
            if (openErrorIds.has(sessionId)) throw new Error('simulated unreadable log')
            return {
              inheritedEventCount: inheritedCounts.get(sessionId) ?? 0,
              async read(offset, length) {
                const list = eventsById.get(sessionId) ?? []
                return { events: list.slice(offset, offset + length), eventState: 'detached' }
              },
              async close() {},
            }
          }
        })()
      : {
          root: join(home, 'sessions'),
          async list() { return snapshots },
          async open(sessionId) {
            if (openErrorIds.has(sessionId)) throw new Error('simulated unreadable log')
            return {
              inheritedEventCount: inheritedCounts.get(sessionId) ?? 0,
              async read(offset, length) {
                const list = eventsById.get(sessionId) ?? []
                return { events: list.slice(offset, offset + length), eventState: 'detached' }
              },
              async close() {},
            }
          },
        },
    sessionQuery: {
      async readTitleSnapshots(ids) {
        return ids.map((sessionId) => ({
          status: 'fulfilled',
          sessionId,
          value: { title: { title: `Chat ${sessionId.slice(-4)}` } },
        }))
      },
      async searchSessions() {
        searchReconciled += 1
        return { items: [] }
      },
    },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      list() { return [workspace] },
      async unpinSession(sessionId) { unpinned.push(sessionId) },
      async unarchiveSession(sessionId) { archived.delete(sessionId) },
    },
    sessions: { get(sessionId) { return liveById.get(sessionId) } },
    agents: {
      get(sessionId) {
        if (agentStatuses.has(sessionId)) return { id: sessionId, status: agentStatuses.get(sessionId) }
        return options.agentStatus === undefined ? undefined : { id: sessionId, status: options.agentStatus }
      },
    },
    storageDomain: {
      get() {
        return options.storageTable === undefined ? undefined : { table() { return options.storageTable } }
      },
    },
  }
  apply(typeof options.wrapCtx === 'function' ? options.wrapCtx(ctx) : ctx)
  assert.equal(route.path, '/dsh-session-cleaner/api')
  assert.equal(route.auth, 'required')

  async function rawCall({ method = 'POST', contentType = 'application/json', body = '{}', headers = {}, peer } = {}) {
    const req = Readable.from([Buffer.from(body)])
    req.method = method
    req.url = '/dsh-session-cleaner/api'
    req.headers = contentType === null ? { ...headers } : { 'content-type': contentType, ...headers }
    let result = ''
    const resHeaders = {}
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      on() { return this },
      flushHeaders() { this.headersSent = true },
      setHeader(key, value) { resHeaders[String(key).toLowerCase()] = value },
      write(value) { result += value ?? ''; return true },
      end(value) { result += value ?? ''; this.headersSent = true; this.writableEnded = true },
    }
    await route.handler(req, res, peer)
    let json = null
    if (result) {
      try {
        json = JSON.parse(result)
      } catch {
        json = null
      }
    }
    return { statusCode: res.statusCode, headers: resHeaders, text: result, json }
  }

  async function call(op, payload = {}) {
    const response = await rawCall({ body: JSON.stringify({ op, ...payload }) })
    return response.json
  }

  return {
    root,
    home,
    workspacePath,
    workspace,
    spillRoot,
    id,
    snapshots,
    sessionDir,
    sessionDirs,
    archived,
    unpinned,
    get searchReconciled() { return searchReconciled },
    call,
    rawCall,
    async cleanup() { await rm(root, { recursive: true, force: true }) },
  }
}

const TEST_HOOKS = Symbol.for('dsh.session-cleaner.test-hooks')
async function withTestHooks(hooks, task) {
  globalThis[TEST_HOOKS] = hooks
  try {
    return await task()
  } finally {
    delete globalThis[TEST_HOOKS]
  }
}

function fsErrorFor(operation, match, code) {
  return (op, path) => {
    if (op !== operation) return undefined
    if (typeof match === 'function' ? !match(path) : path !== match) return undefined
    const error = new Error(`simulated ${code} for ${path}`)
    error.code = code
    return error
  }
}

function attachmentEvent(attachmentId, type = 'image', name = 'item.bin', bytes = 12) {
  return {
    type: 'user/message',
    seq: 0,
    time: Date.now(),
    data: {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type, attachment: { attachmentId, mediaType: 'application/octet-stream', bytes, name } }],
    },
  }
}

test('session cleaner v2 regressions', async (t) => {
  await t.test('confirm token is required, single-use, and safe under concurrent requests', async () => {
    const harness = await makeHarness()
    try {
      const missing = await harness.call('delete', { ids: [harness.id], confirmed: true })
      assert.equal(missing.ok, false)
      assert.equal(missing.error.code, 'plan-required')

      const prepared = await harness.call('prepare', { ids: [harness.id] })
      assert.equal(prepared.ok, true)
      assert.equal(typeof prepared.value.confirmToken, 'string')

      const payload = { ids: [harness.id], confirmToken: prepared.value.confirmToken, confirmed: true }
      const [first, second] = await Promise.all([
        harness.call('delete', payload),
        harness.call('delete', payload),
      ])
      assert.equal([first, second].filter((result) => result.ok).length, 1)
      const rejected = [first, second].find((result) => !result.ok)
      assert.ok(['plan-in-use', 'plan-consumed'].includes(rejected.error.code))

      await assert.rejects(access(harness.sessionDir), /ENOENT/)
      const reused = await harness.call('delete', payload)
      assert.equal(reused.ok, false)
      assert.equal(reused.error.code, 'plan-consumed')
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('workspace deliverables (code, PDFs, docs, conversation folders) are never deleted', async () => {
    const digest = '1'.repeat(64)
    const attachmentId = `sha256:${digest}`
    const harness = await makeHarness({
      projection: true,
      spillRoot: true,
    })
    const codeFile = join(harness.workspacePath, 'src', 'app.py')
    const pdfFile = join(harness.workspacePath, 'report.pdf')
    const convDir = join(harness.workspacePath, 'conversations', '2026-demo')
    const workFile = join(convDir, 'work', 'draft.py')
    const outPdf = join(convDir, 'out', 'final.pdf')
    const indexPath = join(harness.workspacePath, 'conversations', 'index.json')
    await mkdir(join(harness.workspacePath, 'src'), { recursive: true })
    await mkdir(join(convDir, 'work'), { recursive: true })
    await mkdir(join(convDir, 'out'), { recursive: true })
    await writeFile(codeFile, 'print("deliverable")\n')
    await writeFile(pdfFile, '%PDF-1.7 deliverable')
    await writeFile(workFile, '# intermediate')
    await writeFile(outPdf, '%PDF-1.7 final')
    await writeFile(indexPath, JSON.stringify({ [harness.id]: { folder: '2026-demo' } }))

    const events = [
      { type: 'working-directory/change', seq: 0, time: Date.now(), data: { cwd: convDir } },
      { type: 'tool/call', seq: 1, time: Date.now(), data: { name: 'write', arguments: JSON.stringify({ file_path: codeFile }) } },
      { type: 'tool/call', seq: 2, time: Date.now(), data: { name: 'edit', arguments: JSON.stringify({ file_path: workFile }) } },
      { type: 'tool/call', seq: 3, time: Date.now(), data: { name: 'present', arguments: JSON.stringify({ files: [{ path: pdfFile }, { path: outPdf }] }) } },
      attachmentEvent(attachmentId, 'image', 'screenshot.png', 16),
    ]
    const harnessWithEvents = await makeHarness({
      id: harness.id,
      workspacePath: harness.workspacePath,
      events,
      projection: true,
      spillRoot: true,
    })
    try {
      const objectPath = join(harnessWithEvents.home, 'attachments', 'v1', 'objects', '11', digest)
      await mkdir(join(harnessWithEvents.home, 'attachments', 'v1', 'objects', '11'), { recursive: true })
      await writeFile(objectPath, 'image-bytes')

      const spillDir = join(harnessWithEvents.spillRoot, spillHashDir(harnessWithEvents.id))
      await mkdir(spillDir, { recursive: true })
      await writeFile(join(spillDir, 'output.txt'), 'large tool output')

      const prepared = await harnessWithEvents.call('prepare', { ids: [harnessWithEvents.id] })
      assert.equal(prepared.ok, true)
      const deleted = await harnessWithEvents.call('delete', {
        ids: [harnessWithEvents.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.sessions.removed, 1)
      assert.equal(deleted.value.logs.removed, 1)
      assert.equal(deleted.value.projection.removed, 1)
      assert.equal(deleted.value.attachments.removed, 1)
      assert.equal(deleted.value.spills.removed, 1)

      // All conversation-internal data is thoroughly gone
      await assert.rejects(access(harnessWithEvents.sessionDir), /ENOENT/)
      await assert.rejects(access(join(harnessWithEvents.home, 'storages', 'session_projcache', 'sessions', `${harnessWithEvents.id}.json`)), /ENOENT/)
      await assert.rejects(access(objectPath), /ENOENT/)
      await assert.rejects(access(spillDir), /ENOENT/)
      assert.equal(harnessWithEvents.archived.has(harnessWithEvents.id), false)
      assert.deepEqual(harnessWithEvents.workspace.detached, [harnessWithEvents.id])

      // Every workspace deliverable and conversation folder remains 100% untouched
      assert.equal(await readFile(codeFile, 'utf8'), 'print("deliverable")\n')
      assert.equal(await readFile(pdfFile, 'utf8'), '%PDF-1.7 deliverable')
      assert.equal(await readFile(workFile, 'utf8'), '# intermediate')
      assert.equal(await readFile(outPdf, 'utf8'), '%PDF-1.7 final')
      const indexAfter = JSON.parse(await readFile(indexPath, 'utf8'))
      assert.deepEqual(indexAfter[harness.id], { folder: '2026-demo' })
    } finally {
      await harnessWithEvents.cleanup()
      await harness.cleanup()
    }
  })

  await t.test('thoroughly removes checkpoint backups, file/image attachment objects, spills, and triggers search reconciliation', async () => {
    const digest = 'a'.repeat(64)
    const attachmentId = `sha256:${digest}`
    const harness = await makeHarness({
      projection: true,
      projectionBackup: true,
      spillRoot: true,
      storageTable: { async delete() { return false } },
      events: [attachmentEvent(attachmentId, 'file', 'upload.pdf', 32)],
    })
    try {
      const imgObj = join(harness.home, 'attachments', 'v1', 'objects', 'aa', digest)
      const fileObj = join(harness.home, 'attachments', 'v1', 'file-objects', 'aa', digest)
      const fileRef = join(harness.home, 'attachments', 'v1', 'files', 'aa', digest)
      await mkdir(join(harness.home, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
      await mkdir(join(harness.home, 'attachments', 'v1', 'file-objects', 'aa'), { recursive: true })
      await mkdir(fileRef, { recursive: true })
      await writeFile(imgObj, 'img')
      await writeFile(fileObj, 'bin')
      await writeFile(join(fileRef, 'upload.pdf'), 'ref')

      const spillDir = join(harness.spillRoot, spillHashDir(harness.id))
      await mkdir(spillDir, { recursive: true })
      await writeFile(join(spillDir, 'chunk.log'), 'spill-data')

      const prepared = await harness.call('prepare', { ids: [harness.id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.attachments.length, 1)
      assert.equal(prepared.value.attachments[0].deletable, true)
      assert.equal(prepared.value.spills.length, 1)

      const deleted = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.logs.removed, 1)
      assert.equal(deleted.value.projection.removed, 1)
      assert.equal(deleted.value.attachments.removed, 1)
      assert.equal(deleted.value.spills.removed, 1)
      assert.deepEqual(harness.unpinned, [harness.id])

      await assert.rejects(access(join(harness.home, 'storages', 'session_projcache', 'sessions', `${harness.id}.json`)), /ENOENT/)
      await assert.rejects(access(join(harness.home, 'storages', 'session_projcache', 'sessions', `${harness.id}.json.bak.1`)), /ENOENT/)
      await assert.rejects(access(imgObj), /ENOENT/)
      await assert.rejects(access(fileObj), /ENOENT/)
      await assert.rejects(access(fileRef), /ENOENT/)
      await assert.rejects(access(spillDir), /ENOENT/)

      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(harness.searchReconciled, 1)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('shared attachments referenced by persisted or live remaining Sessions are kept', async () => {
    const id = nextId()
    const persistedId = nextId()
    const liveId = nextId()
    const sharedPersistedDigest = '2'.repeat(64)
    const sharedLiveDigest = '3'.repeat(64)
    const exclusiveDigest = '4'.repeat(64)
    const sharedPersistedId = `sha256:${sharedPersistedDigest}`
    const sharedLiveId = `sha256:${sharedLiveDigest}`
    const exclusiveId = `sha256:${exclusiveDigest}`

    const harness = await makeHarness({
      id,
      sessionIds: [id, persistedId, liveId],
      archivedIds: [id],
      snapshots: [
        { header: { id, cwd: tmpdir(), createdAt: Date.now() - 600000 }, revision: 'r1' },
        { header: { id: persistedId, cwd: tmpdir(), createdAt: Date.now() - 700000 }, revision: 'r2' },
        { header: { id: liveId, cwd: tmpdir(), createdAt: Date.now() - 800000 }, revision: 'r3' },
      ],
      eventsById: new Map([
        [id, [
          attachmentEvent(sharedPersistedId),
          attachmentEvent(sharedLiveId),
          attachmentEvent(exclusiveId),
        ]],
        [persistedId, [attachmentEvent(sharedPersistedId)]],
        [liveId, []],
      ]),
      live: [[liveId, { snapshotEvents() { return [attachmentEvent(sharedLiveId)] } }]],
    })
    try {
      const makeObj = async (digest) => {
        const dir = join(harness.home, 'attachments', 'v1', 'objects', digest.slice(0, 2))
        await mkdir(dir, { recursive: true })
        const file = join(dir, digest)
        await writeFile(file, 'blob')
        return file
      }
      const persistedObj = await makeObj(sharedPersistedDigest)
      const liveObj = await makeObj(sharedLiveDigest)
      const exclusiveObj = await makeObj(exclusiveDigest)

      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      const byId = new Map(prepared.value.attachments.map((item) => [item.id, item]))
      assert.equal(byId.get(sharedPersistedId).deletable, false)
      assert.equal(byId.get(sharedPersistedId).reasonCode, 'shared')
      assert.equal(byId.get(sharedLiveId).deletable, false)
      assert.equal(byId.get(sharedLiveId).reasonCode, 'shared')
      assert.equal(byId.get(exclusiveId).deletable, true)

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.attachments.removed, 1)
      assert.equal(deleted.value.attachments.skipped, 2)

      await access(persistedObj)
      await access(liveObj)
      await assert.rejects(access(exclusiveObj), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('unreadable remaining Session keeps attachments conservatively', async () => {
    const id = nextId()
    const remainingId = nextId()
    const digest = '5'.repeat(64)
    const attachmentId = `sha256:${digest}`
    const harness = await makeHarness({
      id,
      sessionIds: [id, remainingId],
      archivedIds: [id],
      snapshots: [
        { header: { id, cwd: tmpdir(), createdAt: Date.now() - 600000 }, revision: 'r1' },
        { header: { id: remainingId, cwd: tmpdir(), createdAt: Date.now() - 900000 }, revision: 'r2' },
      ],
      eventsById: new Map([[id, [attachmentEvent(attachmentId)]], [remainingId, []]]),
      openErrorIds: [remainingId],
    })
    try {
      const obj = join(harness.home, 'attachments', 'v1', 'objects', '55', digest)
      await mkdir(join(harness.home, 'attachments', 'v1', 'objects', '55'), { recursive: true })
      await writeFile(obj, 'blob')

      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.attachments[0].deletable, false)
      assert.equal(prepared.value.attachments[0].reasonCode, 'unreadable-remaining')

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.attachments.removed, 0)
      assert.equal(deleted.value.attachments.skipped, 1)
      await access(obj)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('running Agent, non-archived Session, and unsafe Session id are rejected', async () => {
    const runningId = nextId()
    const runningHarness = await makeHarness({
      id: runningId,
      agentStatus: 'running',
      live: [[runningId, { snapshotEvents() { return [] } }]],
    })
    try {
      const list = await runningHarness.call('list')
      assert.equal(list.value.sessions[0].live, true)

      const prepared = await runningHarness.call('prepare', { ids: [runningId] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'session-live')

      const unsafe = await runningHarness.call('prepare', { ids: ['../escape'] })
      assert.equal(unsafe.ok, false)
      assert.equal(unsafe.error.code, 'unsafe-session-id')
    } finally {
      await runningHarness.cleanup()
    }

    const unarchivedHarness = await makeHarness({ archivedIds: [] })
    try {
      const prepared = await unarchivedHarness.call('prepare', { ids: [unarchivedHarness.id] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'not-archived')
    } finally {
      await unarchivedHarness.cleanup()
    }
  })

  await t.test('idle open Session deletes files immediately and defers bookkeeping', async () => {
    const id = nextId()
    const harness = await makeHarness({
      id,
      agentStatus: 'idle',
      live: [[id, { snapshotEvents() { return [] } }]],
    })
    try {
      const list = await harness.call('list')
      assert.equal(list.value.sessions[0].live, false)
      assert.equal(list.value.sessions[0].open, true)

      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].open, true)

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.deepEqual(deleted.value.pending, [id])
      assert.equal(harness.archived.has(id), true)
      assert.deepEqual(harness.workspace.detached, [])
      await assert.rejects(access(harness.sessionDir), /ENOENT/)

      const pending = JSON.parse(await readFile(join(harness.home, 'session-cleaner-pending.json'), 'utf8'))
      assert.deepEqual(pending, [id])

      const after = await harness.call('list')
      assert.equal(after.value.sessions.some((session) => session.id === id), false)
      assert.deepEqual(after.value.pendingIds, [id])

      const repeatPrepare = await harness.call('prepare', { ids: [id] })
      assert.equal(repeatPrepare.ok, false)
      assert.equal(repeatPrepare.error.code, 'already-pending')
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('pending bookkeeping finalizes on startup when log is gone', async () => {
    const id = nextId()
    const harness = await makeHarness({ id, pendingIds: [id], skipSessionDirs: [id] })
    try {
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(harness.archived.has(id), false)
      assert.deepEqual(harness.workspace.detached, [id])
      await assert.rejects(access(join(harness.home, 'session-cleaner-pending.json')), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('pending bookkeeping is cancelled on startup when log exists again', async () => {
    const id = nextId()
    const harness = await makeHarness({ id, pendingIds: [id] })
    try {
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(harness.archived.has(id), true)
      assert.deepEqual(harness.workspace.detached, [])
      await access(harness.sessionDir)
      await assert.rejects(access(join(harness.home, 'session-cleaner-pending.json')), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('concurrent deletes preserve both pending ids', async () => {
    const firstId = nextId()
    const secondId = nextId()
    const harness = await makeHarness({
      id: firstId,
      snapshots: [
        { header: { id: firstId, cwd: tmpdir(), createdAt: Date.now() - 600000 }, revision: 'r1' },
        { header: { id: secondId, cwd: tmpdir(), createdAt: Date.now() - 900000 }, revision: 'r2' },
      ],
      sessionIds: [firstId, secondId],
      archivedIds: [firstId, secondId],
      agentStatus: 'idle',
      live: [
        [firstId, { snapshotEvents() { return [] } }],
        [secondId, { snapshotEvents() { return [] } }],
      ],
    })
    try {
      const firstPlan = await harness.call('prepare', { ids: [firstId] })
      const secondPlan = await harness.call('prepare', { ids: [secondId] })
      const [first, second] = await Promise.all([
        harness.call('delete', { ids: [firstId], confirmToken: firstPlan.value.confirmToken, confirmed: true }),
        harness.call('delete', { ids: [secondId], confirmToken: secondPlan.value.confirmToken, confirmed: true }),
      ])
      assert.equal(first.ok, true)
      assert.equal(second.ok, true)
      const pending = JSON.parse(await readFile(join(harness.home, 'session-cleaner-pending.json'), 'utf8'))
      assert.deepEqual([...pending].sort(), [firstId, secondId].sort())
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('changed Session log invalidates the confirmation token', async () => {
    const harness = await makeHarness()
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      await writeFile(join(harness.sessionDir, 'session.v4.jsonl.zstd.lock'), 'lock')
      const deleted = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, false)
      assert.equal(deleted.error.code, 'stale-plan')
      await access(harness.sessionDir)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('unreadable log (EACCES) keeps checkpoint and archive bookkeeping intact', async () => {
    const harness = await makeHarness({ projection: true })
    try {
      const projPath = join(harness.home, 'storages', 'session_projcache', 'sessions', `${harness.id}.json`)
      await withTestHooks({
        fsError: fsErrorFor('listNames', harness.sessionDir, 'EACCES'),
      }, async () => {
        const prepared = await harness.call('prepare', { ids: [harness.id] })
        assert.equal(prepared.ok, true)
        assert.match(prepared.value.sessions[0].logError, /permission denied/)

        const deleted = await harness.call('delete', {
          ids: [harness.id],
          confirmToken: prepared.value.confirmToken,
          confirmed: true,
        })
        assert.equal(deleted.ok, true)
        assert.equal(deleted.value.sessions.removed, 0)
        assert.equal(deleted.value.projection.removed, 0)
        assert.equal(deleted.value.errors.some((error) => error.scope === 'session-log'), true)
        assert.equal(harness.archived.has(harness.id), true)
        await access(harness.sessionDir)
        await access(projPath)
      })
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('failed workspace detach keeps Session archived and queues pending retry', async () => {
    const harness = await makeHarness({ detachError: true })
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      const deleted = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.sessions.removed, 1)
      assert.equal(deleted.value.sessions.deferred, 1)
      assert.equal(deleted.value.errors.some((error) => error.scope === 'workspace'), true)
      assert.equal(harness.archived.has(harness.id), true)
      await assert.rejects(access(harness.sessionDir), /ENOENT/)
      const pending = JSON.parse(await readFile(join(harness.home, 'session-cleaner-pending.json'), 'utf8'))
      assert.ok(pending.includes(harness.id))
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('partial batch log failure protects surviving Session attachments and spill directory', async () => {
    const failedId = nextId()
    const okId = nextId()
    const sharedDigest = '6'.repeat(64)
    const failedOnlyDigest = '7'.repeat(64)
    const okOnlyDigest = '8'.repeat(64)
    const harness = await makeHarness({
      id: failedId,
      spillRoot: true,
      sessionIds: [failedId, okId],
      archivedIds: [failedId, okId],
      snapshots: [
        { header: { id: failedId, cwd: tmpdir(), createdAt: Date.now() - 600000 }, revision: 'r1' },
        { header: { id: okId, cwd: tmpdir(), createdAt: Date.now() - 500000 }, revision: 'r2' },
      ],
      eventsById: new Map([
        [failedId, [attachmentEvent(`sha256:${sharedDigest}`), attachmentEvent(`sha256:${failedOnlyDigest}`)]],
        [okId, [attachmentEvent(`sha256:${sharedDigest}`), attachmentEvent(`sha256:${okOnlyDigest}`)]],
      ]),
    })
    try {
      const makeObj = async (digest) => {
        const dir = join(harness.home, 'attachments', 'v1', 'objects', digest.slice(0, 2))
        await mkdir(dir, { recursive: true })
        const file = join(dir, digest)
        await writeFile(file, 'blob')
        return file
      }
      const sharedObj = await makeObj(sharedDigest)
      const failedObj = await makeObj(failedOnlyDigest)
      const okObj = await makeObj(okOnlyDigest)

      const failedSpill = join(harness.spillRoot, spillHashDir(failedId))
      const okSpill = join(harness.spillRoot, spillHashDir(okId))
      await mkdir(failedSpill, { recursive: true })
      await mkdir(okSpill, { recursive: true })
      await writeFile(join(failedSpill, 'a.txt'), 'a')
      await writeFile(join(okSpill, 'b.txt'), 'b')

      const prepared = await harness.call('prepare', { ids: [failedId, okId] })
      assert.equal(prepared.ok, true)

      await withTestHooks({
        fsError: fsErrorFor('rm', harness.sessionDirs.get(failedId), 'EACCES'),
      }, async () => {
        const deleted = await harness.call('delete', {
          ids: [failedId, okId],
          confirmToken: prepared.value.confirmToken,
          confirmed: true,
        })
        assert.equal(deleted.ok, true)
        assert.equal(deleted.value.sessions.removed, 1)
        assert.equal(deleted.value.attachments.removed, 1)
        assert.equal(deleted.value.attachments.skipped, 2)
        assert.equal(deleted.value.spills.removed, 1)
        assert.equal(deleted.value.spills.skipped, 1)
      })

      assert.equal(harness.archived.has(failedId), true)
      assert.equal(harness.archived.has(okId), false)
      await access(harness.sessionDirs.get(failedId))
      await assert.rejects(access(harness.sessionDirs.get(okId)), /ENOENT/)
      await access(sharedObj)
      await access(failedObj)
      await assert.rejects(access(okObj), /ENOENT/)
      await access(failedSpill)
      await assert.rejects(access(okSpill), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('already missing log still cleans checkpoint, spill, and archive record', async () => {
    const id = nextId()
    const harness = await makeHarness({
      id,
      snapshots: [],
      skipSessionDirs: [id],
      projection: true,
      spillRoot: true,
    })
    try {
      const spillDir = join(harness.spillRoot, spillHashDir(id))
      await mkdir(spillDir, { recursive: true })
      await writeFile(join(spillDir, 'leftover.txt'), 'spill')

      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].missing, true)
      assert.equal(prepared.value.sessions[0].projectionCache.exists, true)
      assert.equal(prepared.value.spills.length, 1)

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.sessions.missing, 1)
      assert.equal(deleted.value.projection.removed, 1)
      assert.equal(deleted.value.spills.removed, 1)
      assert.equal(harness.archived.has(id), false)
      await assert.rejects(access(spillDir), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('symlink ancestor inside attachment store is refused', async (t) => {
    const outside = await mkdtemp(join(tmpdir(), 'dsh-link-outside-'))
    const digest = '9'.repeat(64)
    const attachmentId = `sha256:${digest}`
    const harness = await makeHarness({
      events: [attachmentEvent(attachmentId)],
    })
    const objectsRoot = join(harness.home, 'attachments', 'v1', 'objects')
    await mkdir(objectsRoot, { recursive: true })
    const link = join(objectsRoot, '99')
    try {
      await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      await harness.cleanup()
      await rm(outside, { recursive: true, force: true })
      t.skip('symlink/junction creation is unavailable')
      return
    }
    const target = join(outside, digest)
    await writeFile(target, 'outside-secret')
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      const deleted = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.attachments.removed, 0)
      assert.equal(deleted.value.errors.some((error) => error.scope === 'attachment' && /symlink or junction/.test(error.message)), true)
      await access(target)
    } finally {
      await harness.cleanup()
      await rm(outside, { recursive: true, force: true })
    }
  })

  await t.test('live cross-process cleanup lock blocks deletion until removed', async () => {
    const harness = await makeHarness()
    const lock = join(harness.home, 'session-cleaner.lock')
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      await writeFile(lock, JSON.stringify({
        token: 'foreign-lock',
        pid: process.ppid,
        label: 'other-host',
        startedAt: Date.now(),
      }))
      const blocked = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.error.code, 'cleanup-locked')
      await access(harness.sessionDir)

      await rm(lock, { force: true })
      const retried = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(retried.ok, true)
      await assert.rejects(access(harness.sessionDir), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('incomplete lock file blocks deletion and stale incomplete lock is recovered', async () => {
    const harness = await makeHarness()
    const lock = join(harness.home, 'session-cleaner.lock')
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      await writeFile(lock, '')
      const blocked = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.error.code, 'cleanup-locked')

      const old = new Date(Date.now() - 60000)
      await utimes(lock, old, old)
      const deleted = await harness.call('delete', {
        ids: [harness.id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      await assert.rejects(access(harness.sessionDir), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('stale same-process lock is taken over and lock release keeps replaced owner', async () => {
    const harness = await makeHarness()
    const lock = join(harness.home, 'session-cleaner.lock')
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      await writeFile(lock, JSON.stringify({
        token: 'stale-same-process',
        pid: process.pid,
        startedAt: Date.now() - 60000,
      }))
      let replaced = false
      await withTestHooks({
        beforeLockRelease: async ({ path }) => {
          if (replaced) return
          replaced = true
          await writeFile(path, JSON.stringify({ token: 'foreign-token', pid: process.ppid, startedAt: Date.now() }))
        },
      }, async () => {
        const deleted = await harness.call('delete', {
          ids: [harness.id],
          confirmToken: prepared.value.confirmToken,
          confirmed: true,
        })
        assert.equal(deleted.ok, true)
      })
      const current = JSON.parse(await readFile(lock, 'utf8'))
      assert.equal(current.token, 'foreign-token')
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('checkpoint unlink failure is reported while log deletion proceeds', async () => {
    const harness = await makeHarness({ projection: true })
    const projPath = join(harness.home, 'storages', 'session_projcache', 'sessions', `${harness.id}.json`)
    try {
      const prepared = await harness.call('prepare', { ids: [harness.id] })
      await withTestHooks({
        fsError: fsErrorFor('unlink', projPath, 'EACCES'),
      }, async () => {
        const deleted = await harness.call('delete', {
          ids: [harness.id],
          confirmToken: prepared.value.confirmToken,
          confirmed: true,
        })
        assert.equal(deleted.ok, true)
        assert.equal(deleted.value.errors.some((error) => error.scope === 'projection'), true)
        assert.equal(deleted.value.logs.removed, 1)
        await access(projPath)
        await assert.rejects(access(harness.sessionDir), /ENOENT/)
      })
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('HTTP method, content-type, unknown op, and auth rejection guards work', async () => {
    const harness = await makeHarness({
      requestRejection: (req) => (req.headers['x-reject'] ? 403 : undefined),
    })
    try {
      const getResp = await harness.rawCall({ method: 'GET' })
      assert.equal(getResp.statusCode, 405)
      assert.equal(getResp.json.error.code, 'method-not-allowed')

      const badType = await harness.rawCall({ contentType: 'text/plain' })
      assert.equal(badType.statusCode, 415)
      assert.equal(badType.json.error.code, 'unsupported-media-type')

      const rejected = await harness.rawCall({ headers: { 'x-reject': '1' } })
      assert.equal(rejected.statusCode, 403)

      const unknown = await harness.call('folders')
      assert.equal(unknown.ok, false)
      assert.equal(unknown.error.code, 'unknown-op')
    } finally {
      await harness.cleanup()
    }

    // Harness >= 0.2.2-rc.5: admitted peer passed as 3rd argument without requestRejection
    const peerHarness = await makeHarness({ connection: {} })
    try {
      const denied = await peerHarness.rawCall({ body: JSON.stringify({ op: 'list' }) })
      assert.equal(denied.statusCode, 403)
      const allowed = await peerHarness.rawCall({
        body: JSON.stringify({ op: 'list' }),
        peer: { principal: { kind: 'owner' } },
      })
      assert.equal(allowed.statusCode, 200)
      assert.equal(allowed.json.ok, true)
    } finally {
      await peerHarness.cleanup()
    }

    // Legacy Harness: requestRejection fallback
    const legacyHarness = await makeHarness({
      connection: { requestRejection: (req) => (req.headers['x-reject'] ? 403 : undefined) },
    })
    try {
      const denied = await legacyHarness.rawCall({ headers: { 'x-reject': '1' }, body: JSON.stringify({ op: 'list' }) })
      assert.equal(denied.statusCode, 403)
      const allowed = await legacyHarness.rawCall({ body: JSON.stringify({ op: 'list' }) })
      assert.equal(allowed.statusCode, 200)
      assert.equal(allowed.json.ok, true)
    } finally {
      await legacyHarness.cleanup()
    }
  })

  await t.test('sidebar context menu shows permanent delete only on archived Sessions', async () => {
    const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    let loaded
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) { loaded = entry },
        },
      },
      console,
      AbortController,
      AbortSignal,
      URL,
      fetch: async () => ({ status: 200, async json() { return { ok: true, value: {} } } }),
    }
    vm.runInNewContext(code, sandbox)
    assert.equal(loaded.id, 'dsh-session-cleaner-thao712')

    const mod = loaded.factory((specifier) => {
      if (specifier === 'react') {
        return {
          Fragment: Symbol.for('react.fragment'),
          createElement: (...args) => args,
          useCallback: (fn) => fn,
          useEffect: () => {},
          useMemo: (fn) => fn(),
          useRef: (v) => ({ current: v }),
          useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
        }
      }
      throw new Error(`module not found: ${specifier}`)
    })

    const archivedId = nextId()
    const activeId = nextId()
    const runningArchivedId = nextId()
    let registeredMenu = null
    const registeredSlots = []
    const workspacesStore = {
      getSnapshot() { return { archivedSessionIds: [archivedId, runningArchivedId] } },
      subscribe() { return () => {} },
    }
    const sessionsStore = {
      getSnapshot() { return { byId: { [runningArchivedId]: { running: true } } } },
      subscribe() { return () => {} },
    }
    const baseCtx = {
      effect(fn) { fn(); return () => {} },
      locale: {
        register() { return () => {} },
        bind() { return (key) => key },
        subscribe() { return () => {} },
      },
      slots: {
        inject(name, fn) { fn(); return () => {} },
        register(meta, component) { registeredSlots.push({ meta, component }); return () => {} },
      },
      sessions: { list: sessionsStore },
      get(name) { return name === 'sessions' ? baseCtx.sessions : undefined },
      inject(deps, fn) {
        const list = [...deps]
        if (list.length === 2 && list[0] === 'contextMenus' && list[1] === 'workspaces') {
          fn({
            ...baseCtx,
            contextMenus: {
              register(def) { registeredMenu = def; return () => {} },
              notify() {},
            },
            workspaces: { list: workspacesStore },
          })
        }
      },
    }

    mod.apply(baseCtx)
    assert.ok(registeredMenu)
    assert.equal(registeredMenu.target, 'session')
    assert.equal(registeredMenu.order, 650)
    assert.ok(registeredSlots.some((entry) => entry.meta.name === 'settings.section'))
    assert.ok(registeredSlots.some((entry) => entry.meta.name === 'settings.section.icon' && entry.meta.id === 'session-cleaner'))
    assert.ok(registeredSlots.some((entry) => entry.meta.name === 'contextMenu.icon' && entry.meta.key === 'session-cleaner.delete'))
    assert.ok(registeredSlots.some((entry) => entry.meta.name === 'shell.overlay' && entry.meta.id === 'session-cleaner.quick-delete'))

    // Unarchived (white) Session: no delete shortcut
    assert.deepEqual([...registeredMenu.resolve({ sessionId: activeId, displayTitle: 'Active chat' })], [])

    // Archived (gray) idle Session: danger delete item at footer
    const archivedItems = registeredMenu.resolve({ sessionId: archivedId, displayTitle: 'Archived chat' })
    assert.equal(archivedItems.length, 1)
    assert.equal(archivedItems[0].id, 'delete-permanently')
    assert.equal(archivedItems[0].danger, true)
    assert.equal(archivedItems[0].afterContent, true)
    assert.equal(archivedItems[0].disabled, false)
    assert.equal(archivedItems[0].icon.key, 'session-cleaner.delete')

    // Archived but still running Session: shown disabled
    const runningItems = registeredMenu.resolve({ sessionId: runningArchivedId, displayTitle: 'Running archived' })
    assert.equal(runningItems.length, 1)
    assert.equal(runningItems[0].disabled, true)

    // Settings CleanupPage (with OrphanMaintenanceCard) renders without throwing
    const settingsSlot = registeredSlots.find((entry) => entry.meta.name === 'settings.section')
    assert.ok(settingsSlot)
    const renderedTree = settingsSlot.component()
    assert.ok(Array.isArray(renderedTree))
  })

  await t.test('cascades descendant subagent Sessions without deleting user forks, and protects shared artifacts', async () => {
    const parentId = nextId()
    const sub1Id = nextId()
    const sub2Id = nextId()
    const forkId = nextId()
    const treeOnlyDigest = 'b'.repeat(64)
    const sub2OnlyDigest = 'c'.repeat(64)
    const sharedForkDigest = 'd'.repeat(64)

    const harness = await makeHarness({
      id: parentId,
      spillRoot: true,
      sessionIds: [parentId, forkId],
      archivedIds: [parentId],
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 600000 }, revision: 'r1', sizeBytes: 100 },
        { header: { id: sub1Id, cwd: tmpdir(), createdAt: Date.now() - 590000, origin: 'subagent', parentSession: parentId }, revision: 'r2', sizeBytes: 50 },
        { header: { id: sub2Id, cwd: tmpdir(), createdAt: Date.now() - 580000, origin: 'subagent', parentSession: sub1Id }, revision: 'r3', sizeBytes: 40 },
        { header: { id: forkId, cwd: tmpdir(), createdAt: Date.now() - 570000, origin: 'user', parentSession: parentId }, revision: 'r4', sizeBytes: 80 },
      ],
      eventsById: new Map([
        [parentId, [attachmentEvent(`sha256:${treeOnlyDigest}`), attachmentEvent(`sha256:${sharedForkDigest}`)]],
        [sub1Id, [attachmentEvent(`sha256:${treeOnlyDigest}`)]],
        [sub2Id, [attachmentEvent(`sha256:${sub2OnlyDigest}`)]],
        [forkId, [attachmentEvent(`sha256:${sharedForkDigest}`)]],
      ]),
    })

    // Ensure log directories exist on disk for subagents and fork too
    for (const sid of [sub1Id, sub2Id, forkId]) {
      const dir = join(harness.home, 'sessions', '--test--', sid)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'sub-or-fork-log')
      harness.sessionDirs.set(sid, dir)
    }

    try {
      const makeObj = async (digest) => {
        const dir = join(harness.home, 'attachments', 'v1', 'objects', digest.slice(0, 2))
        await mkdir(dir, { recursive: true })
        const file = join(dir, digest)
        await writeFile(file, 'blob')
        return file
      }
      const treeOnlyObj = await makeObj(treeOnlyDigest)
      const sub2OnlyObj = await makeObj(sub2OnlyDigest)
      const sharedForkObj = await makeObj(sharedForkDigest)

      const sub1Spill = join(harness.spillRoot, spillHashDir(sub1Id))
      await mkdir(sub1Spill, { recursive: true })
      await writeFile(join(sub1Spill, 'out.log'), 'sub1-spill')

      const projDir = join(harness.home, 'storages', 'session_projcache', 'sessions')
      await mkdir(projDir, { recursive: true })
      await writeFile(join(projDir, `${sub2Id}.json`), '{"sub":2}')

      const list = await harness.call('list')
      assert.equal(list.ok, true)
      assert.equal(list.value.sessions[0].subagentCount, 2)
      assert.equal(list.value.sessions[0].subagentBytes, 90)

      const prepared = await harness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, true)
      assert.deepEqual(prepared.value.subagents.map((s) => s.id).sort(), [sub1Id, sub2Id].sort())
      assert.equal(prepared.value.subagents.some((s) => s.id === forkId), false)

      const attById = new Map(prepared.value.attachments.map((a) => [a.id, a]))
      assert.equal(attById.get(`sha256:${treeOnlyDigest}`).deletable, true)
      assert.equal(attById.get(`sha256:${sub2OnlyDigest}`).deletable, true)
      assert.equal(attById.get(`sha256:${sharedForkDigest}`).deletable, false)

      const deleted = await harness.call('delete', {
        ids: [parentId],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.sessions.removed, 1)
      assert.equal(deleted.value.subagents.removed, 2)
      assert.equal(deleted.value.attachments.removed, 2)
      assert.equal(deleted.value.attachments.skipped, 1)
      assert.equal(deleted.value.spills.removed, 1)

      await assert.rejects(access(harness.sessionDir), /ENOENT/)
      await assert.rejects(access(harness.sessionDirs.get(sub1Id)), /ENOENT/)
      await assert.rejects(access(harness.sessionDirs.get(sub2Id)), /ENOENT/)
      await assert.rejects(access(join(projDir, `${sub2Id}.json`)), /ENOENT/)
      await assert.rejects(access(treeOnlyObj), /ENOENT/)
      await assert.rejects(access(sub2OnlyObj), /ENOENT/)
      await assert.rejects(access(sub1Spill), /ENOENT/)

      // User fork and its shared attachment remain completely untouched
      await access(harness.sessionDirs.get(forkId))
      await access(sharedForkObj)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('running subagent blocks parent deletion, and parent log failure skips deleting subagents', async () => {
    const parentId = nextId()
    const subId = nextId()
    const runningHarness = await makeHarness({
      id: parentId,
      sessionIds: [parentId],
      archivedIds: [parentId],
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 2000 }, revision: 'r1' },
        { header: { id: subId, cwd: tmpdir(), createdAt: Date.now() - 1000, origin: 'subagent', parentSession: parentId }, revision: 'r2' },
      ],
      agentStatuses: new Map([[subId, 'running']]),
    })
    try {
      const prepared = await runningHarness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'session-live')
    } finally {
      await runningHarness.cleanup()
    }

    const failParentHarness = await makeHarness({
      id: parentId,
      sessionIds: [parentId],
      archivedIds: [parentId],
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 2000 }, revision: 'r1' },
        { header: { id: subId, cwd: tmpdir(), createdAt: Date.now() - 1000, origin: 'subagent', parentSession: parentId }, revision: 'r2' },
      ],
    })
    const subDir = join(failParentHarness.home, 'sessions', '--test--', subId)
    await mkdir(subDir, { recursive: true })
    await writeFile(join(subDir, 'session.v4.jsonl.zstd'), 'sub-log')
    try {
      const prepared = await failParentHarness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, true)
      await withTestHooks({
        fsError: fsErrorFor('rm', failParentHarness.sessionDir, 'EACCES'),
      }, async () => {
        const deleted = await failParentHarness.call('delete', {
          ids: [parentId],
          confirmToken: prepared.value.confirmToken,
          confirmed: true,
        })
        assert.equal(deleted.ok, true)
        assert.equal(deleted.value.sessions.removed, 0)
        assert.equal(deleted.value.subagents.removed, 0)
      })
      await access(failParentHarness.sessionDir)
      await access(subDir)
    } finally {
      await failParentHarness.cleanup()
    }
  })

  await t.test('rewind snapshots are deleted with Session/subagent and symlinked rewind dirs are skipped', async (t) => {
    const parentId = nextId()
    const subId = nextId()
    const harness = await makeHarness({
      id: parentId,
      sessionIds: [parentId],
      archivedIds: [parentId],
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 2000 }, revision: 'r1' },
        { header: { id: subId, cwd: tmpdir(), createdAt: Date.now() - 1000, origin: 'subagent', parentSession: parentId }, revision: 'r2' },
      ],
    })
    const subDir = join(harness.home, 'sessions', '--test--', subId)
    await mkdir(subDir, { recursive: true })
    await writeFile(join(subDir, 'session.v4.jsonl.zstd'), 'sub')
    const rewindRoot = join(harness.home, 'rewind-snapshots')
    const parentRewind = join(rewindRoot, parentId)
    const subRewind = join(rewindRoot, subId)
    await mkdir(join(parentRewind, 'versions'), { recursive: true })
    await mkdir(join(subRewind, 'versions'), { recursive: true })
    await writeFile(join(parentRewind, 'versions', 'snap1'), 'v1')
    await writeFile(join(subRewind, 'versions', 'snap2'), 'v2')
    try {
      const prepared = await harness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.rewindSnapshots.length, 2)
      assert.equal(prepared.value.totals.rewindBytes, 4)

      const deleted = await harness.call('delete', {
        ids: [parentId],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.rewind.removed, 2)
      assert.equal(deleted.value.rewind.bytes, 4)
      await assert.rejects(access(parentRewind), /ENOENT/)
      await assert.rejects(access(subRewind), /ENOENT/)
    } finally {
      await harness.cleanup()
    }

    const outside = await mkdtemp(join(tmpdir(), 'dsh-rewind-link-'))
    const linkHarness = await makeHarness()
    const linkRewindRoot = join(linkHarness.home, 'rewind-snapshots')
    await mkdir(linkRewindRoot, { recursive: true })
    await writeFile(join(outside, 'keep.txt'), 'secret')
    try {
      await symlink(outside, join(linkRewindRoot, linkHarness.id), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      await linkHarness.cleanup()
      await rm(outside, { recursive: true, force: true })
      t.skip('symlink/junction creation is unavailable')
      return
    }
    try {
      const prepared = await linkHarness.call('prepare', { ids: [linkHarness.id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.rewindSnapshots.length, 0)
      assert.equal(prepared.value.warnings.some((w) => /symlink or junction/.test(w)), true)
      await access(join(outside, 'keep.txt'))
    } finally {
      await linkHarness.cleanup()
      await rm(outside, { recursive: true, force: true })
    }
  })

  await t.test('clean Git worktree and temporary dsh-* branch are removed with empty pool cleanup while repo .git stays intact', async () => {
    const id = nextId()
    const harness = await makeHarness({ id })
    const repoPath = join(harness.root, 'project-repo')
    await mkdir(join(repoPath, 'src'), { recursive: true })
    await writeFile(join(repoPath, 'src', 'app.js'), 'export const ok = true\n')

    await gitCmd(repoPath, ['init'])
    await gitCmd(repoPath, ['add', '.'])
    await gitCmd(repoPath, ['commit', '-m', 'init'])
    const baseCommit = await gitCmd(repoPath, ['rev-parse', 'HEAD'])

    const poolDir = join(repoPath, '.agents', 'worktrees')
    const wtDir = join(poolDir, 'dsh-test-clean')
    await mkdir(poolDir, { recursive: true })
    await writeFile(join(poolDir, '.gitignore'), '*\n')
    await gitCmd(repoPath, ['worktree', 'add', '-b', 'dsh-test-clean', wtDir, 'HEAD'])

    const harness2 = await makeHarness({
      id,
      workspacePath: repoPath,
      eventsById: new Map([
        [id, [{
          type: 'plugin:record',
        }, {
          type: 'plugin:worktree/created',
          ignorable: true,
          seq: 1,
          time: Date.now(),
          data: {
            path: wtDir,
            branch: 'dsh-test-clean',
            baseCommit,
            repositoryRoot: repoPath,
          },
        }]],
      ]),
      snapshots: [{ header: { id, cwd: wtDir, createdAt: Date.now() - 5000 }, revision: 'r1', sizeBytes: 64 }],
    })
    try {
      const prepared = await harness2.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.worktrees.length, 1)
      assert.equal(prepared.value.worktrees[0].status, 'clean')
      assert.equal(prepared.value.worktrees[0].deletableByDefault, true)
      assert.equal(prepared.value.worktrees[0].branchDeletableByDefault, true)

      const deleted = await harness2.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.worktrees.removed, 1)
      assert.equal(deleted.value.worktrees.branchesRemoved, 1)
      assert.equal(deleted.value.worktrees.pruned, 1)

      await assert.rejects(access(wtDir), /ENOENT/)
      await assert.rejects(access(join(repoPath, '.agents')), /ENOENT/)
      const branchList = await gitCmd(repoPath, ['branch', '--list', 'dsh-test-clean'])
      assert.equal(branchList, '')
      const wtList = await gitCmd(repoPath, ['worktree', 'list', '--porcelain'])
      assert.equal(wtList.includes('dsh-test-clean'), false)

      // Primary repository .git and deliverables stay completely intact
      await access(join(repoPath, '.git'))
      assert.equal(await readFile(join(repoPath, 'src', 'app.js'), 'utf8'), 'export const ok = true\n')
    } finally {
      await harness2.cleanup()
      await harness.cleanup()
    }
  })

  await t.test('dirty worktree and unmerged branch require forceDirtyWorktrees; shared and inherited worktrees are protected', async () => {
    const id = nextId()
    const survivorId = nextId()
    const inheritedId = nextId()
    const harness = await makeHarness({ id })
    const repoPath = join(harness.root, 'dirty-repo')
    await mkdir(repoPath, { recursive: true })
    await writeFile(join(repoPath, 'README.md'), 'root\n')
    await gitCmd(repoPath, ['init'])
    await gitCmd(repoPath, ['add', '.'])
    await gitCmd(repoPath, ['commit', '-m', 'init'])
    const baseCommit = await gitCmd(repoPath, ['rev-parse', 'HEAD'])

    const dirtyWt = join(repoPath, '.agents', 'worktrees', 'dsh-dirty')
    const sharedWt = join(repoPath, '.agents', 'worktrees', 'dsh-shared')
    const inheritedWt = join(repoPath, '.agents', 'worktrees', 'dsh-inherited')
    await mkdir(dirname(dirtyWt), { recursive: true })
    await gitCmd(repoPath, ['worktree', 'add', '-b', 'dsh-dirty', dirtyWt, 'HEAD'])
    await gitCmd(repoPath, ['worktree', 'add', '-b', 'dsh-shared', sharedWt, 'HEAD'])
    await gitCmd(repoPath, ['worktree', 'add', '-b', 'dsh-inherited', inheritedWt, 'HEAD'])

    // Make unmerged commit + untracked file inside dsh-dirty
    await writeFile(join(dirtyWt, 'feature.txt'), 'committed change\n')
    await gitCmd(dirtyWt, ['add', 'feature.txt'])
    await gitCmd(dirtyWt, ['commit', '-m', 'unmerged work'])
    await writeFile(join(dirtyWt, 'draft.txt'), 'untracked work\n')

    const makeWtEvent = (seq, path, branch) => ({
      type: 'plugin:worktree/created',
      ignorable: true,
      seq,
      time: Date.now(),
      data: { path, branch, baseCommit, repositoryRoot: repoPath },
    })

    const h2 = await makeHarness({
      id,
      workspacePath: repoPath,
      sessionIds: [id, survivorId, inheritedId],
      archivedIds: [id, inheritedId],
      snapshots: [
        { header: { id, cwd: repoPath, createdAt: Date.now() - 3000 }, revision: 'r1' },
        { header: { id: survivorId, cwd: repoPath, createdAt: Date.now() - 2000 }, revision: 'r2' },
        { header: { id: inheritedId, cwd: repoPath, createdAt: Date.now() - 1000, origin: 'user', parentSession: id }, revision: 'r3' },
      ],
      inheritedCounts: new Map([[inheritedId, 2]]),
      eventsById: new Map([
        [id, [makeWtEvent(0, dirtyWt, 'dsh-dirty'), makeWtEvent(1, sharedWt, 'dsh-shared')]],
        [survivorId, [{ type: 'plugin:worktree/entered', ignorable: true, seq: 0, time: Date.now(), data: { path: sharedWt, repositoryRoot: repoPath } }]],
        [inheritedId, [makeWtEvent(0, inheritedWt, 'dsh-inherited')]],
      ]),
    })
    try {
      // 1. Default delete preserves dirty checkout, unmerged branch, and shared worktree
      const prepDefault = await h2.call('prepare', { ids: [id] })
      assert.equal(prepDefault.ok, true)
      const byPath = new Map(prepDefault.value.worktrees.map((w) => [w.branch, w]))
      assert.equal(byPath.get('dsh-dirty').status, 'dirty')
      assert.equal(byPath.get('dsh-dirty').deletableByDefault, false)
      assert.equal(byPath.get('dsh-dirty').requiresForce, true)
      assert.equal(byPath.get('dsh-dirty').branchRequiresForce, true)
      assert.equal(byPath.get('dsh-shared').status, 'shared')

      const delDefault = await h2.call('delete', {
        ids: [id],
        confirmToken: prepDefault.value.confirmToken,
        confirmed: true,
        forceDirtyWorktrees: false,
      })
      assert.equal(delDefault.ok, true)
      assert.equal(delDefault.value.worktrees.removed, 0)
      assert.equal(delDefault.value.worktrees.skipped, 2)
      await access(join(dirtyWt, 'draft.txt'))
      assert.notEqual(await gitCmd(repoPath, ['branch', '--list', 'dsh-dirty']), '')
      await access(sharedWt)

      // 2. Re-archive id & retry with forceDirtyWorktrees: true -> removes dirtyWt + branch, keeps sharedWt!
      h2.archived.add(id)
      const prepForce = await h2.call('prepare', { ids: [id] })
      const delForce = await h2.call('delete', {
        ids: [id],
        confirmToken: prepForce.value.confirmToken,
        confirmed: true,
        forceDirtyWorktrees: true,
      })
      assert.equal(delForce.ok, true)
      assert.equal(delForce.value.worktrees.removed, 1)
      assert.equal(delForce.value.worktrees.branchesRemoved, 1)
      assert.equal(delForce.value.worktrees.skipped, 1)
      await assert.rejects(access(dirtyWt), /ENOENT/)
      assert.equal(await gitCmd(repoPath, ['branch', '--list', 'dsh-dirty']), '')
      await access(sharedWt)

      // 3. Deleting inherited fork does NOT delete inheritedWt (seq 0 < inheritedEventCount 2)
      const prepInh = await h2.call('prepare', { ids: [inheritedId] })
      assert.equal(prepInh.ok, true)
      assert.equal(prepInh.value.worktrees.length, 0)
      const delInh = await h2.call('delete', {
        ids: [inheritedId],
        confirmToken: prepInh.value.confirmToken,
        confirmed: true,
        forceDirtyWorktrees: true,
      })
      assert.equal(delInh.ok, true)
      await access(inheritedWt)
    } finally {
      await h2.cleanup()
      await harness.cleanup()
    }
  })

  await t.test('scan-orphans and clean-orphans clean only orphaned residuals and rebuildable caches', async () => {
    const rootTemp = await mkdtemp(join(tmpdir(), 'dsh-cleaner-orphan-tmp-'))
    const liveParentId = nextId()
    const liveSubId = nextId()
    const deadSubId = nextId()
    const missingParentId = nextId()
    const goneId = nextId()
    const liveDigest = 'e'.repeat(64)
    const orphanDigest = 'f'.repeat(64)
    const deadSubDigest = '1'.repeat(64)
    const activeSpill = join(rootTemp, 'dsh-spill-active')

    const harness = await makeHarness({
      id: liveParentId,
      spillRootPath: activeSpill,
      sessionIds: [liveParentId],
      archivedIds: [liveParentId],
      snapshots: [
        { header: { id: liveParentId, cwd: tmpdir(), createdAt: Date.now() - 5000 }, revision: 'r1', sizeBytes: 50 },
        { header: { id: liveSubId, cwd: tmpdir(), createdAt: Date.now() - 4000, origin: 'subagent', parentSession: liveParentId }, revision: 'r2', sizeBytes: 30 },
        { header: { id: deadSubId, cwd: tmpdir(), createdAt: Date.now() - 3000, origin: 'subagent', parentSession: missingParentId }, revision: 'r3', sizeBytes: 40 },
      ],
      eventsById: new Map([
        [liveParentId, [attachmentEvent(`sha256:${liveDigest}`)]],
        [liveSubId, []],
        [deadSubId, [attachmentEvent(`sha256:${deadSubDigest}`)]],
      ]),
    })

    for (const sid of [liveSubId, deadSubId]) {
      const sdir = join(harness.home, 'sessions', '--test--', sid)
      await mkdir(sdir, { recursive: true })
      await writeFile(join(sdir, 'session.v4.jsonl.zstd'), 'payload')
      harness.sessionDirs.set(sid, sdir)
    }

    const projDir = join(harness.home, 'storages', 'session_projcache', 'sessions')
    await mkdir(projDir, { recursive: true })
    const orphanCp = join(projDir, `${goneId}.json`)
    const liveCp = join(projDir, `${liveParentId}.json`)
    await writeFile(orphanCp, 'stale-cp')
    await writeFile(liveCp, 'live-cp')

    const orphanRewind = join(harness.home, 'rewind-snapshots', goneId)
    const liveRewind = join(harness.home, 'rewind-snapshots', liveSubId)
    await mkdir(orphanRewind, { recursive: true })
    await mkdir(liveRewind, { recursive: true })
    await writeFile(join(orphanRewind, 'snap'), 'old-rewind')
    await writeFile(join(liveRewind, 'snap'), 'keep-rewind')

    const makeObj = async (digest) => {
      const dir = join(harness.home, 'attachments', 'v1', 'objects', digest.slice(0, 2))
      await mkdir(dir, { recursive: true })
      const p = join(dir, digest)
      await writeFile(p, 'att')
      return p
    }
    const liveObj = await makeObj(liveDigest)
    const orphanObj = await makeObj(orphanDigest)
    const deadSubObj = await makeObj(deadSubDigest)

    const reqImgFile = join(harness.home, 'cache', 'attachments', 'request-images', 'aa', 'variant.webp')
    await mkdir(dirname(reqImgFile), { recursive: true })
    await writeFile(reqImgFile, 'cached-img')

    const staleSpill = join(rootTemp, 'dsh-spill-stale1')
    const staleChanges = join(rootTemp, 'dsh-workspace-changes-stale1')
    const freshSubproc = join(rootTemp, 'dsh-subprocess-fresh1')
    await mkdir(staleSpill, { recursive: true })
    await mkdir(staleChanges, { recursive: true })
    await mkdir(freshSubproc, { recursive: true })
    await writeFile(join(staleSpill, 'a.log'), 'stale1')
    await writeFile(join(staleChanges, 'idx'), 'stale2')
    await writeFile(join(freshSubproc, 'out.log'), 'fresh')
    await writeFile(join(activeSpill, 'active.log'), 'active')
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000)
    await utimes(join(staleSpill, 'a.log'), oldTime, oldTime)
    await utimes(staleSpill, oldTime, oldTime)
    await utimes(join(staleChanges, 'idx'), oldTime, oldTime)
    await utimes(staleChanges, oldTime, oldTime)

    const legacyFile = join(harness.home, 'session-cleaner-journal.json')
    const legacyDir = join(harness.home, 'session-cleaner-journal-history')
    await writeFile(legacyFile, '{"v":1}')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'run.json'), '{}')

    try {
      await withTestHooks({
        tempRoot: () => rootTemp,
        staleTempAgeMs: () => 24 * 3600 * 1000,
      }, async () => {
        const scanned = await harness.call('scan-orphans')
        assert.equal(scanned.ok, true)
        const cats = scanned.value.categories
        assert.equal(cats.orphanSubagents.count, 1)
        assert.equal(cats.orphanCheckpoints.count, 1)
        assert.equal(cats.orphanRewindSnapshots.count, 1)
        assert.equal(cats.orphanAttachments.count, 1)
        assert.equal(cats.orphanAttachments.verified, true)
        assert.equal(cats.requestImageCache.count, 1)
        assert.equal(cats.staleTempDirs.count, 2)
        assert.equal(cats.legacyJournals.count, 2)

        const cleaned = await harness.call('clean-orphans', {
          categories: [
            'orphanSubagents',
            'orphanCheckpoints',
            'orphanRewindSnapshots',
            'orphanAttachments',
            'requestImageCache',
            'staleTempDirs',
            'legacyJournals',
          ],
          confirmToken: scanned.value.confirmToken,
          confirmed: true,
        })
        assert.equal(cleaned.ok, true)
        assert.equal(cleaned.value.errors.length, 0)
        assert.equal(cleaned.value.byCategory.orphanSubagents.removed, 1)
        assert.equal(cleaned.value.byCategory.staleTempDirs.removed, 2)

        // Reuse fails cleanly
        const reused = await harness.call('clean-orphans', {
          categories: ['legacyJournals'],
          confirmToken: scanned.value.confirmToken,
          confirmed: true,
        })
        assert.equal(reused.ok, false)
        assert.equal(reused.error.code, 'plan-consumed')
      })

      // Orphan items + dead subagent's exclusive attachment are gone
      await assert.rejects(access(harness.sessionDirs.get(deadSubId)), /ENOENT/)
      await assert.rejects(access(orphanCp), /ENOENT/)
      await assert.rejects(access(orphanRewind), /ENOENT/)
      await assert.rejects(access(orphanObj), /ENOENT/)
      await assert.rejects(access(deadSubObj), /ENOENT/)
      await assert.rejects(access(reqImgFile), /ENOENT/)
      await assert.rejects(access(staleSpill), /ENOENT/)
      await assert.rejects(access(staleChanges), /ENOENT/)
      await assert.rejects(access(legacyFile), /ENOENT/)
      await assert.rejects(access(legacyDir), /ENOENT/)

      // Active sessions, live subagent, live objects, fresh temp, active spillRoot remain untouched
      await access(harness.sessionDir)
      await access(harness.sessionDirs.get(liveSubId))
      await access(liveCp)
      await access(liveRewind)
      await access(liveObj)
      await access(join(freshSubproc, 'out.log'))
      await access(join(activeSpill, 'active.log'))
    } finally {
      await harness.cleanup()
      await rm(rootTemp, { recursive: true, force: true })
    }
  })

  await t.test('idle open Session with Cordis agentLoop.lifecycle disposer unloads immediately and beats projection cache detach flush race', async () => {
    const id = nextId()
    const liveById = new Map([[id, { snapshotEvents() { return [] } }]])
    const agentStatuses = new Map([[id, 'idle']])
    const projFileRef = { path: '' }
    let tableChain = Promise.resolve()
    const storageTable = {
      put(key) {
        const writeTask = tableChain.then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 30))
          await mkdir(dirname(projFileRef.path), { recursive: true })
          await writeFile(projFileRef.path, JSON.stringify({ id: key, flushedOnDetach: true }))
        })
        tableChain = writeTask.then(() => undefined, () => undefined)
        return writeTask
      },
      delete() {
        const deleteTask = tableChain.then(async () => {
          try {
            await unlink(projFileRef.path)
            return true
          } catch (error) {
            if (error?.code === 'ENOENT') return false
            throw error
          }
        })
        tableChain = deleteTask.then(() => undefined, () => undefined)
        return deleteTask
      },
    }
    let disposeCalls = 0
    const disposer = async () => {
      disposeCalls += 1
      liveById.delete(id)
      agentStatuses.delete(id)
      void storageTable.put(id)
    }
    disposer[Symbol.for('cordis.effect')] = { label: `agentLoop.lifecycle(${id})`, children: [] }

    const harness = await makeHarness({
      id,
      liveById,
      agentStatuses,
      storageTable,
      services: {
        sessionController: {
          ctx: { fiber: { _disposables: [disposer] } },
        },
      },
    })
    projFileRef.path = join(harness.home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    try {
      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].open, true)
      assert.equal(prepared.value.sessions[0].willDefer, false)

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(disposeCalls, 1)
      assert.deepEqual(deleted.value.pending, [])
      assert.equal(deleted.value.sessions.deferred, 0)
      assert.equal(deleted.value.logs.removed, 1)
      assert.equal(deleted.value.projection.removed, 1)
      assert.deepEqual(deleted.value.errors, [])
      assert.equal(harness.archived.has(id), false)
      assert.deepEqual(harness.workspace.detached, [id])
      assert.deepEqual(harness.unpinned, [id])

      await assert.rejects(access(harness.sessionDir), /ENOENT/)
      await assert.rejects(access(projFileRef.path), /ENOENT/)
      await assert.rejects(access(join(harness.home, 'session-cleaner-pending.json')), /ENOENT/)

      await new Promise((resolve) => setTimeout(resolve, 60))
      await assert.rejects(access(projFileRef.path), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('agentLoop.scope fallback and open idle cascaded subagent discovered via ctx.registry unload and clean immediately', async () => {
    const parentId = nextId()
    const subId = nextId()
    const liveById = new Map([
      [parentId, { snapshotEvents() { return [] } }],
      [subId, { snapshotEvents() { return [] } }],
    ])
    const agentStatuses = new Map([
      [parentId, 'idle'],
      [subId, 'idle'],
    ])
    let parentDisposeCalls = 0
    const parentDisposer = async () => {
      parentDisposeCalls += 1
      liveById.delete(parentId)
      agentStatuses.delete(parentId)
    }
    parentDisposer[Symbol.for('cordis.effect')] = { label: `agentLoop.scope(${parentId})`, children: [] }

    let subDisposeCalls = 0
    const subDisposer = async () => {
      subDisposeCalls += 1
      liveById.delete(subId)
      agentStatuses.delete(subId)
    }
    subDisposer[Symbol.for('cordis.effect')] = { label: `agentLoop.lifecycle(${subId})`, children: [] }

    const harness = await makeHarness({
      id: parentId,
      sessionIds: [parentId, subId],
      archivedIds: [parentId],
      projection: true,
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 5000 }, revision: 'r1', sizeBytes: 64 },
        { header: { id: subId, cwd: tmpdir(), createdAt: Date.now() - 4000, origin: 'subagent', parentSession: parentId }, revision: 'r2', sizeBytes: 32 },
      ],
      liveById,
      agentStatuses,
      services: {
        agentLoop: {
          ctx: { fiber: { _disposables: [parentDisposer] } },
        },
      },
      registry: {
        *values() {
          yield { fibers: [{ _disposables: [subDisposer] }] }
        },
      },
    })
    try {
      const subProj = join(harness.home, 'storages', 'session_projcache', 'sessions', `${subId}.json`)
      await writeFile(subProj, '{"checkpoint":"sub"}')

      const prepared = await harness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].open, true)
      assert.equal(prepared.value.sessions[0].willDefer, false)
      assert.equal(prepared.value.subagents.length, 1)
      assert.equal(prepared.value.subagents[0].open, true)
      assert.equal(prepared.value.subagents[0].willDefer, false)

      const deleted = await harness.call('delete', {
        ids: [parentId],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(parentDisposeCalls, 1)
      assert.equal(subDisposeCalls, 1)
      assert.deepEqual(deleted.value.pending, [])
      assert.equal(deleted.value.sessions.deferred, 0)
      assert.equal(deleted.value.logs.removed, 2)
      assert.equal(deleted.value.projection.removed, 2)
      assert.equal(deleted.value.subagents.removed, 1)
      assert.deepEqual(deleted.value.errors, [])
      assert.equal(harness.archived.has(parentId), false)
      assert.deepEqual(harness.workspace.detached, [parentId, subId])

      await assert.rejects(access(harness.sessionDirs.get(parentId)), /ENOENT/)
      await assert.rejects(access(harness.sessionDirs.get(subId)), /ENOENT/)
      await assert.rejects(access(join(harness.home, 'storages', 'session_projcache', 'sessions', `${parentId}.json`)), /ENOENT/)
      await assert.rejects(access(subProj), /ENOENT/)
      await assert.rejects(access(join(harness.home, 'session-cleaner-pending.json')), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('strict Cordis-like ctx proxy throwing on uninjected properties does not fail prepare or delete', async () => {
    const id = nextId()
    const liveById = new Map([[id, { snapshotEvents() { return [] } }]])
    const agentStatuses = new Map([[id, 'idle']])
    let disposeCalls = 0
    const disposer = async () => {
      disposeCalls += 1
      liveById.delete(id)
      agentStatuses.delete(id)
    }
    disposer[Symbol.for('cordis.effect')] = { label: `agentLoop.lifecycle(${id})`, children: [] }

    const allowed = new Set([
      'agents', 'connection', 'effect', 'fiber', 'get', 'logger',
      'parallel', 'reflect', 'registry', 'sessionPersistence', 'sessionQuery',
      'sessions', 'storageDomain', 'webServer', 'workspaceRegistry',
    ])
    const callerFiber = { _disposables: [] }
    const ownerFiber = { _disposables: [disposer] }

    const harness = await makeHarness({
      id,
      liveById,
      agentStatuses,
      wrapCtx(ctx) {
        const target = Object.assign(ctx, {
          fiber: callerFiber,
          [Symbol.for('cordis.root')]: { fiber: { _disposables: [] } },
          reflect: {
            _getImpl(name) {
              if (name === 'sessionController') return { ctx: { fiber: ownerFiber } }
              return undefined
            },
          },
          get(name) {
            if (name === 'sessionController') return { ctx: { fiber: callerFiber } }
            return undefined
          },
        })
        return new Proxy(target, {
          get(obj, prop, receiver) {
            if (typeof prop === 'string' && !allowed.has(prop)) {
              throw new Error(`cannot get property "${prop}" without inject`)
            }
            return Reflect.get(obj, prop, receiver)
          },
        })
      },
    })
    try {
      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].open, true)
      assert.equal(prepared.value.sessions[0].willDefer, false)

      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(disposeCalls, 1)
      assert.deepEqual(deleted.value.pending, [])
      assert.equal(deleted.value.logs.removed, 1)
      assert.deepEqual(deleted.value.errors, [])
      assert.equal(harness.archived.has(id), false)
      assert.deepEqual(harness.workspace.detached, [id])
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('running Agent with lifecycle disposer is still rejected and disposer is never invoked', async () => {
    const id = nextId()
    const liveById = new Map([[id, { snapshotEvents() { return [] } }]])
    const agentStatuses = new Map([[id, 'running']])
    let disposeCalls = 0
    const disposer = async () => {
      disposeCalls += 1
      liveById.delete(id)
      agentStatuses.delete(id)
    }
    disposer[Symbol.for('cordis.effect')] = { label: `agentLoop.lifecycle(${id})`, children: [] }

    const harness = await makeHarness({
      id,
      liveById,
      agentStatuses,
      services: {
        sessionController: {
          ctx: { fiber: { _disposables: [disposer] } },
        },
      },
    })
    try {
      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'session-live')
      assert.equal(disposeCalls, 0)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('stream: true on list and scan-orphans emits ordered NDJSON progress events ending at 100%', async () => {
    const id = nextId()
    const harness = await makeHarness({
      id,
      events: [attachmentEvent(`sha256:${'c'.repeat(64)}`)],
    })
    try {
      const listRes = await harness.rawCall({ body: JSON.stringify({ op: 'list', stream: true }) })
      assert.equal(listRes.statusCode, 200)
      assert.match(String(listRes.headers['content-type']), /application\/x-ndjson/)
      const listEvents = listRes.text.trim().split('\n').map((line) => JSON.parse(line))
      const listProgress = listEvents.filter((evt) => evt.type === 'progress')
      const listResult = listEvents.at(-1)
      assert.ok(listProgress.length >= 2)
      for (let i = 1; i < listProgress.length; i += 1) {
        assert.ok(listProgress[i].percent >= listProgress[i - 1].percent)
      }
      assert.equal(listProgress.at(-1).percent, 100)
      assert.equal(listProgress.at(-1).stage, 'done')
      assert.ok(listProgress.some((evt) => evt.stage === 'list-sessions'))
      assert.equal(listResult.type, 'result')
      assert.equal(listResult.ok, true)
      assert.equal(listResult.value.sessions.length, 1)

      const scanRes = await harness.rawCall({ body: JSON.stringify({ op: 'scan-orphans', stream: true }) })
      assert.equal(scanRes.statusCode, 200)
      assert.match(String(scanRes.headers['content-type']), /application\/x-ndjson/)
      const scanEvents = scanRes.text.trim().split('\n').map((line) => JSON.parse(line))
      const scanProgress = scanEvents.filter((evt) => evt.type === 'progress')
      const scanResult = scanEvents.at(-1)
      for (let i = 1; i < scanProgress.length; i += 1) {
        assert.ok(scanProgress[i].percent >= scanProgress[i - 1].percent)
      }
      const stages = new Set(scanProgress.map((evt) => evt.stage))
      for (const expected of ['init', 'subagents', 'checkpoints', 'rewinds', 'attachments', 'requestImages', 'tempDirs', 'legacyJournals', 'done']) {
        assert.equal(stages.has(expected), true, `missing stage: ${expected}`)
      }
      assert.equal(scanProgress.at(-1).percent, 100)
      assert.equal(scanResult.type, 'result')
      assert.equal(scanResult.ok, true)
      assert.equal(typeof scanResult.value.confirmToken, 'string')
      assert.equal(typeof scanResult.value.categories, 'object')
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('stream: true on scan-orphans with SQLite backend streams structured error result cleanly', async () => {
    const dbHarness = await makeHarness({ sqlitePersistence: true })
    try {
      const scanRes = await dbHarness.rawCall({ body: JSON.stringify({ op: 'scan-orphans', stream: true }) })
      assert.equal(scanRes.statusCode, 200)
      assert.match(String(scanRes.headers['content-type']), /application\/x-ndjson/)
      const lines = scanRes.text.trim().split('\n').map((line) => JSON.parse(line))
      const finalEvent = lines.at(-1)
      assert.equal(finalEvent.type, 'result')
      assert.equal(finalEvent.ok, false)
      assert.equal(finalEvent.error.code, 'sqlite-backend-unsupported')
    } finally {
      await dbHarness.cleanup()
    }
  })

  await t.test('0.4.0 native reserveDeletion, workspace/session-stop, and workspace/session-deleted work cleanly', async () => {
    const id = nextId()
    const digest = '9'.repeat(64)
    const lifecycleEvents = []
    let reservedId = null
    let deleteCalled = false
    let releaseCalled = false

    const harness = await makeHarness({
      id,
      projection: true,
      spillRoot: true,
      events: [attachmentEvent(`sha256:${digest}`)],
      wrapCtx(ctx) {
        const origPersistence = ctx.sessionPersistence
        ctx.sessionPersistence = {
          kind: 'jsonl',
          root: origPersistence.root,
          list: () => origPersistence.list(),
          open: (...args) => origPersistence.open(...args),
          capabilities() { return { delete: true } },
          async reserveDeletion(sessionId) {
            lifecycleEvents.push(`reserve:${sessionId}`)
            reservedId = sessionId
            return {
              async delete() {
                lifecycleEvents.push(`delete:${sessionId}`)
                deleteCalled = true
                await rm(harness.sessionDir, { recursive: true, force: true })
              },
              async release() {
                lifecycleEvents.push(`release:${sessionId}`)
                releaseCalled = true
              },
            }
          },
        }
        ctx.parallel = async (eventName, payload) => {
          lifecycleEvents.push(`event:${eventName}:${payload.sessionIds.join(',')}`)
        }
        return ctx
      },
    })
    try {
      const attPath = join(harness.home, 'attachments', 'v1', 'objects', '99', digest)
      await mkdir(join(harness.home, 'attachments', 'v1', 'objects', '99'), { recursive: true })
      await writeFile(attPath, 'att-bytes')

      const spillDir = join(harness.spillRoot, spillHashDir(id))
      await mkdir(spillDir, { recursive: true })
      await writeFile(join(spillDir, 'spill.txt'), 'spill-data')

      const rewindDir = join(harness.home, 'rewind-snapshots', id)
      await mkdir(rewindDir, { recursive: true })
      await writeFile(join(rewindDir, 'snap.json'), '{}')

      const prepared = await harness.call('prepare', { ids: [id] })
      assert.equal(prepared.ok, true)
      const deleted = await harness.call('delete', {
        ids: [id],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(reservedId, id)
      assert.equal(deleteCalled, true)
      assert.equal(releaseCalled, true)
      assert.equal(deleted.value.logs.removed, 1)
      assert.ok(deleted.value.logs.bytes > 0)
      assert.equal(deleted.value.projection.removed, 1)
      assert.equal(deleted.value.attachments.removed, 1)
      assert.equal(deleted.value.spills.removed, 1)
      assert.equal(deleted.value.rewind.removed, 1)

      const stopIdx = lifecycleEvents.indexOf(`event:workspace/session-stop:${id}`)
      const reserveIdx = lifecycleEvents.indexOf(`reserve:${id}`)
      const deleteIdx = lifecycleEvents.indexOf(`delete:${id}`)
      const releaseIdx = lifecycleEvents.indexOf(`release:${id}`)
      const deletedIdx = lifecycleEvents.indexOf(`event:workspace/session-deleted:${id}`)
      assert.ok(stopIdx >= 0 && stopIdx < reserveIdx)
      assert.ok(reserveIdx < deleteIdx && deleteIdx < releaseIdx)
      assert.ok(deletedIdx > releaseIdx)

      await assert.rejects(access(harness.sessionDir), /ENOENT/)
      await assert.rejects(access(attPath), /ENOENT/)
      await assert.rejects(access(spillDir), /ENOENT/)
      await assert.rejects(access(rewindDir), /ENOENT/)
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('cascades origin: side descendants alongside subagent while protecting user forks and scanning orphan side sessions', async () => {
    const parentId = nextId()
    const sideId = nextId()
    const forkId = nextId()
    const orphanSideId = nextId()
    const deletedParentId = nextId()

    const harness = await makeHarness({
      id: parentId,
      sessionIds: [parentId, forkId],
      archivedIds: [parentId],
      snapshots: [
        { header: { id: parentId, cwd: tmpdir(), createdAt: Date.now() - 5000 }, revision: 'r1', sizeBytes: 100 },
        { header: { id: sideId, cwd: tmpdir(), createdAt: Date.now() - 4000, origin: 'side', parentSession: parentId }, revision: 'r2', sizeBytes: 40 },
        { header: { id: forkId, cwd: tmpdir(), createdAt: Date.now() - 3000, origin: 'user', parentSession: parentId }, revision: 'r3', sizeBytes: 60 },
        { header: { id: orphanSideId, cwd: tmpdir(), createdAt: Date.now() - 2000, origin: 'side', parentSession: deletedParentId }, revision: 'r4', sizeBytes: 30 },
      ],
    })
    for (const sid of [sideId, forkId, orphanSideId]) {
      const dir = join(harness.home, 'sessions', '--test--', sid)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'payload')
      harness.sessionDirs.set(sid, dir)
    }
    try {
      const scanned = await harness.call('scan-orphans')
      assert.equal(scanned.ok, true)
      assert.equal(scanned.value.categories.orphanSubagents.count, 1)

      const prepared = await harness.call('prepare', { ids: [parentId] })
      assert.equal(prepared.ok, true)
      assert.deepEqual(prepared.value.subagents.map((s) => s.id), [sideId])

      const deleted = await harness.call('delete', {
        ids: [parentId],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deleted.value.subagents.removed, 1)
      await assert.rejects(access(harness.sessionDirs.get(parentId)), /ENOENT/)
      await assert.rejects(access(harness.sessionDirs.get(sideId)), /ENOENT/)
      await access(harness.sessionDirs.get(forkId))
      await access(harness.sessionDirs.get(orphanSideId))
    } finally {
      await harness.cleanup()
    }
  })

  await t.test('0.4.0 sqlite kind with delete:false rejects safely while native-delete sqlite deletes via reserveDeletion', async () => {
    const blockedHarness = await makeHarness({
      wrapCtx(ctx) {
        const orig = ctx.sessionPersistence
        ctx.sessionPersistence = {
          kind: 'sqlite',
          root: orig.root,
          list: () => orig.list(),
          open: (...args) => orig.open(...args),
          capabilities() { return { delete: false } },
          async reserveDeletion() { throw new Error('unsupported') },
        }
        return ctx
      },
    })
    try {
      const list = await blockedHarness.call('list')
      assert.equal(list.ok, true)
      assert.equal(list.value.unsupportedBackend, 'sqlite')
      const prepared = await blockedHarness.call('prepare', { ids: [blockedHarness.id] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'sqlite-backend-unsupported')
    } finally {
      await blockedHarness.cleanup()
    }

    const nativeSqlId = nextId()
    let deletedViaReservation = false
    const nativeSqlHarness = await makeHarness({
      id: nativeSqlId,
      skipSessionDirs: [nativeSqlId],
      snapshots: [{ header: { id: nativeSqlId, cwd: tmpdir(), createdAt: Date.now() - 1000 }, revision: 'r1', sizeBytes: 512 }],
      wrapCtx(ctx) {
        const orig = ctx.sessionPersistence
        ctx.sessionPersistence = {
          kind: 'sqlite',
          root: orig.root,
          list: () => orig.list(),
          open: (...args) => orig.open(...args),
          capabilities() { return { delete: true } },
          async reserveDeletion(sid) {
            return {
              async delete() {
                assert.equal(sid, nativeSqlId)
                deletedViaReservation = true
              },
              async release() {},
            }
          },
        }
        return ctx
      },
    })
    try {
      const list = await nativeSqlHarness.call('list')
      assert.equal(list.ok, true)
      assert.equal(list.value.sessions.length, 1)
      const prepared = await nativeSqlHarness.call('prepare', { ids: [nativeSqlId] })
      assert.equal(prepared.ok, true)
      assert.equal(prepared.value.sessions[0].logMissing, false)
      assert.equal(prepared.value.sessions[0].logBytes, 512)
      const deleted = await nativeSqlHarness.call('delete', {
        ids: [nativeSqlId],
        confirmToken: prepared.value.confirmToken,
        confirmed: true,
      })
      assert.equal(deleted.ok, true)
      assert.equal(deletedViaReservation, true)
      assert.equal(deleted.value.logs.removed, 1)
      assert.equal(deleted.value.logs.bytes, 512)
      assert.equal(nativeSqlHarness.archived.has(nativeSqlId), false)
    } finally {
      await nativeSqlHarness.cleanup()
    }
  })

  await t.test('client.js activates under Harness 0.4.0 strict contract (no remote.session) and opens folders via remote:desktopFiles', async () => {
    const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const folderPath = 'D:\\demo\\project-output'
    let loaded
    const sandbox = {
      window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
      console,
      AbortController,
      AbortSignal,
      URL,
      TextDecoder,
      setTimeout,
      clearTimeout,
      fetch: async () => ({
        status: 200,
        headers: { get() { return 'application/json' } },
        async json() {
          return {
            ok: true,
            value: {
              sessions: [{
                id: 'session-00000000-0000-4000-8000-000000000999',
                title: 'Demo',
                cwd: folderPath,
                createdAt: Date.now(),
                sizeBytes: 128,
                eventCount: 2,
                live: false,
                open: false,
                missing: false,
                workspace: { title: 'Demo WS', path: folderPath },
              }],
              pendingIds: [],
              totalBytes: 128,
            },
          }
        },
      }),
    }
    vm.runInNewContext(code, sandbox)

    const states = []
    const refs = []
    const effects = []
    let stateIdx = 0
    let refIdx = 0
    let effectIdx = 0
    const reactStub = {
      Fragment: Symbol.for('react.fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useRef: (v) => {
        const i = refIdx++
        if (!(i in refs)) refs[i] = { current: v }
        return refs[i]
      },
      useState: (v) => {
        const i = stateIdx++
        if (!(i in states)) states[i] = typeof v === 'function' ? v() : v
        return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
      },
      useEffect: (fn) => {
        const i = effectIdx++
        if (!(i in effects)) effects[i] = fn
      },
    }
    const mod = loaded.factory((specifier) => {
      if (specifier === 'react') return reactStub
      throw new Error(`module not found: ${specifier}`)
    })
    assert.equal(mod.inject.includes('remote.session'), false)
    assert.deepEqual([...mod.inject], ['slots', 'locale', 'sessions'])

    const openCalls = []
    const registeredSlots = []
    const allowed = new Set(['effect', 'locale', 'slots', 'sessions', 'inject', 'get'])
    const rawCtx = {
      effect(fn) { fn(); return () => {} },
      locale: {
        register() { return () => {} },
        bind() { return (key) => key },
        subscribe() { return () => {} },
      },
      slots: {
        inject(name, fn) { fn(); return () => {} },
        register(meta, component) { registeredSlots.push({ meta, component }); return () => {} },
      },
      sessions: {
        list: { getSnapshot() { return { byId: {} } }, subscribe() { return () => {} } },
      },
      get() { return undefined },
      inject(deps, fn) {
        const list = [...deps]
        if (list.includes('remote:desktopFiles')) {
          fn({
            remote: {
              desktopFiles: {
                async open(req, signal) {
                  openCalls.push({ req, hasSignal: signal instanceof AbortSignal })
                  return { ok: true, value: { opened: true } }
                },
              },
            },
            effect(e) { e(); return () => {} },
          })
        }
      },
    }
    const strictCtx = new Proxy(rawCtx, {
      get(obj, prop, receiver) {
        if (typeof prop === 'string' && !allowed.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return Reflect.get(obj, prop, receiver)
      },
    })

    mod.apply(strictCtx)
    const section = registeredSlots.find((s) => s.meta.name === 'settings.section')
    const icon = registeredSlots.find((s) => s.meta.name === 'settings.section.icon' && s.meta.id === 'session-cleaner')
    assert.ok(section)
    assert.ok(icon)

    const renderPage = () => {
      stateIdx = 0
      refIdx = 0
      effectIdx = 0
      return section.component()
    }
    renderPage()
    for (const fn of effects) {
      if (typeof fn === 'function') fn()
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    const tree = renderPage()

    let folderButton = null
    const findFolder = (node) => {
      if (!node || typeof node !== 'object' || folderButton) return
      if (Array.isArray(node)) { node.forEach(findFolder); return }
      if (typeof node.type === 'function' && node.type.name === 'FolderButton') {
        folderButton = node
        return
      }
      if (Array.isArray(node.children)) node.children.forEach(findFolder)
    }
    findFolder(tree)
    assert.ok(folderButton, 'expected FolderButton in rendered CleanupPage')
    await folderButton.props.onClick()
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0].req.path, folderPath)
    assert.equal(openCalls[0].hasSignal, true)
  })

  await t.test('SQLite persistence backend is rejected safely without mutating files', async () => {
    const dbHarness = await makeHarness()
    try {
      const segDir = join(dbHarness.home, 'sessions', '.segments')
      await mkdir(segDir, { recursive: true })
      await writeFile(join(segDir, 'sessions.sqlite'), 'sqlite-placeholder')

      const list = await dbHarness.call('list')
      assert.equal(list.ok, true)
      assert.equal(list.value.unsupportedBackend, 'sqlite')
      assert.deepEqual(list.value.sessions, [])

      const prepared = await dbHarness.call('prepare', { ids: [dbHarness.id] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'sqlite-backend-unsupported')

      const scanned = await dbHarness.call('scan-orphans')
      assert.equal(scanned.ok, false)
      assert.equal(scanned.error.code, 'sqlite-backend-unsupported')
    } finally {
      await dbHarness.cleanup()
    }

    const ctorHarness = await makeHarness({ sqlitePersistence: true })
    try {
      const list = await ctorHarness.call('list')
      assert.equal(list.ok, true)
      assert.equal(list.value.unsupportedBackend, 'sqlite')

      const prepared = await ctorHarness.call('prepare', { ids: [ctorHarness.id] })
      assert.equal(prepared.ok, false)
      assert.equal(prepared.error.code, 'sqlite-backend-unsupported')
    } finally {
      await ctorHarness.cleanup()
    }
  })
})
