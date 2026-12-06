import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { apply } from '../index.js'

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
  const liveById = new Map(options.live ?? [])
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
  }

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
  const ctx = {
    effect(fn) { return fn() },
    get(serviceName) {
      if (serviceName === 'spillStore' && spillRoot !== undefined) return { root: spillRoot }
      return undefined
    },
    webServer: { register(value) { route = value; return () => {} } },
    connection: {
      requestRejection(req) {
        return typeof options.requestRejection === 'function' ? options.requestRejection(req) : undefined
      },
    },
    sessionPersistence: {
      root: join(home, 'sessions'),
      async list() { return snapshots },
      async open(sessionId) {
        if (openErrorIds.has(sessionId)) throw new Error('simulated unreadable log')
        return {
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
        return options.agentStatus === undefined ? undefined : { id: sessionId, status: options.agentStatus }
      },
    },
    storageDomain: {
      get() {
        return options.storageTable === undefined ? undefined : { table() { return options.storageTable } }
      },
    },
  }
  apply(ctx)
  assert.equal(route.path, '/dsh-session-cleaner/api')

  async function rawCall({ method = 'POST', contentType = 'application/json', body = '{}', headers = {} } = {}) {
    const req = Readable.from([Buffer.from(body)])
    req.method = method
    req.headers = contentType === null ? { ...headers } : { 'content-type': contentType, ...headers }
    let result = ''
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader() {},
      end(value) { result = value ?? ''; this.headersSent = true },
    }
    await route.handler(req, res)
    return { statusCode: res.statusCode, text: result, json: result ? JSON.parse(result) : null }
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
        assert.deepEqual([...deps], ['contextMenus', 'workspaces'])
        fn({
          ...baseCtx,
          contextMenus: {
            register(def) { registeredMenu = def; return () => {} },
            notify() {},
          },
          workspaces: { list: workspacesStore },
        })
      },
    }

    mod.apply(baseCtx)
    assert.ok(registeredMenu)
    assert.equal(registeredMenu.target, 'session')
    assert.equal(registeredMenu.order, 650)
    assert.ok(registeredSlots.some((entry) => entry.meta.name === 'settings.section'))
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
  })
})
