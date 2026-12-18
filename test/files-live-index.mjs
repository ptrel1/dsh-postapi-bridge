// v1.18.5：活跃会话 /files 走增量索引，避免每次轮询 listEvents 全量深拷贝。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { mkdtempSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'files-live-index-'))
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')
const { UsersStore, SessionsStore } = await import('../lib/users-store.js')

const SECRET = 'test-secret-live-index'
const SID = 'sess-live-' + Date.now()
const CWD = join(home, 'workspace')
mkdirSync(CWD, { recursive: true })
const F1 = join(CWD, 'one.txt')
const F2 = join(CWD, 'two.txt')
const F3 = join(CWD, 'three.txt')
writeFileSync(F1, '1')
writeFileSync(F2, '22')
writeFileSync(F3, '333')

const logDir = join(home, 'sessions', '--live-test--', SID)
mkdirSync(logDir, { recursive: true })
const logFile = join(logDir, 'session.v4.jsonl.zstd')
writeFileSync(logFile, 'x')
let clock = 1700000000000
function bumpMtime () { clock += 1000; utimesSync(logFile, new Date(clock), new Date(clock)) }

const presented = (seq, path, turn) => ({
  seq, type: 'deliverables/presented', time: 1000 + seq,
  data: { turn, callId: 'c' + seq, files: [{ path, description: 'd' + seq }] },
})
const events = [
  { seq: 0, type: 'turn/start', time: 1000, data: { turn: 1 } },
  presented(1, F1, 1),
  { seq: 2, type: 'turn/end', time: 1002, data: { turn: 1 } },
]
const calls = { listEvents: 0, readEvent: 0, readEvents: [] }
const session = {
  id: SID,
  seq: events.length,
  header: { id: SID, cwd: CWD },
  async readEvents (fromSeq = 0, toSeqExclusive = this.seq) {
    calls.readEvents.push(fromSeq)
    return Object.freeze(events.slice(fromSeq, toSeqExclusive))
  },
}
const sessionsService = { get: (id) => (id === SID ? session : undefined) }
const squery = {
  listEvents: async () => { calls.listEvents++; throw new Error('live path must not call listEvents') },
  readEvent: async () => { calls.readEvent++; throw new Error('live path must not call readEvent') },
}
const listeners = new Map()
const ctx = {
  logger: { info () {}, warn () {}, error () {} },
  settings: { get: () => undefined },
  effect (fn) { fn() },
  provide () {},
  on (name, fn) {
    const arr = listeners.get(name) || []
    arr.push(fn)
    listeners.set(name, arr)
    return () => {}
  },
  get (name) {
    if (name === 'sessions') return sessionsService
    if (name === 'sessionQuery') return squery
    return undefined
  },
  agents: {},
  webServer: { tapIndex: () => () => {}, register (r) { routes.push(r); return () => {} } },
}
const routes = []

new UsersStore().create({ username: 'alice', password: 'P' + Math.random().toString(36).slice(2) + '!', role: 'user' })
new SessionsStore().create(SID, 'alice', 'user', 3600_000, { ipPrefix: '127.0', uaClass: 'other', uaHash: 'x' })
apply(ctx, { sessionSecret: SECRET, apiToken: 'gw', accessLogDir: join(home, 'audit'), downloadMaxMB: 200 })
const server = http.createServer((req, res) => {
  const r = routes.find((x) => x.kind === 'prefix' && req.url.startsWith(x.path))
  if (!r) { res.writeHead(404); res.end('no route'); return }
  Promise.resolve(r.handler(req, res)).catch((e) => { res.writeHead(500); res.end(String(e && e.stack)) })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const cookieFor = (sid) => sid + '.' + createHmac('sha256', SECRET).update(sid).digest('hex')

function getFiles (sid = SID, cookie = cookieFor(sid)) {
  return new Promise((resolve, reject) => {
    const q = http.request({
      host: '127.0.0.1', port, path: '/api/dsh/v1/files?sessionId=' + encodeURIComponent(sid), method: 'GET',
      headers: { 'user-agent': 'node-test', cookie: 'dsh_postapi_session=' + cookie },
    }, (r) => {
      const cs = []
      r.on('data', (c) => cs.push(c))
      r.on('end', () => resolve({ status: r.statusCode, json: JSON.parse(Buffer.concat(cs).toString()) }))
    })
    q.on('error', reject)
    q.end()
  })
}

test('首次 /files：只经 session.readEvents(0)，不调用 listEvents / readEvent', async () => {
  bumpMtime()
  const r = await getFiles()
  assert.equal(r.status, 200)
  assert.equal(r.json.files.length, 1)
  assert.equal(r.json.files[0].name, 'one.txt')
  assert.deepEqual(calls.readEvents, [0])
  assert.equal(calls.listEvents, 0)
  assert.equal(calls.readEvent, 0)
})

test('会话追加事件：tail-read 从旧 cursor 继续，不重读全量', async () => {
  events.push(presented(3, F2, 2))
  events.push({ seq: 4, type: 'turn/end', time: 1004, data: { turn: 2 } })
  session.seq = events.length
  bumpMtime()
  const r = await getFiles()
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.files.map((f) => f.name).sort(), ['one.txt', 'two.txt'])
  assert.deepEqual(calls.readEvents, [0, 3])
  assert.equal(calls.listEvents, 0)
  assert.equal(calls.readEvent, 0)
})

test('session/event 事件驱动：索引更新后不再读日志也能返回新交付物', async () => {
  const event = presented(5, F3, 3)
  events.push(event)
  events.push({ seq: 6, type: 'turn/end', time: 1006, data: { turn: 3 } })
  // 按真实提交顺序先发 deliverable 再发 turn/end
  session.seq = 5
  for (const fn of listeners.get('session/event') || []) fn(session, event)
  session.seq = 6
  for (const fn of listeners.get('session/event') || []) fn(session, events[events.length - 1])
  bumpMtime()
  const before = calls.readEvents.length
  const r = await getFiles()
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.files.map((f) => f.name).sort(), ['one.txt', 'three.txt', 'two.txt'])
  assert.equal(calls.readEvents.length, before, '事件驱动更新后不应再调用 readEvents')
})


test('session/event 可在 sessions.get 查不到时建立索引（避免回落全量克隆）', async () => {
  const sid = 'sess-event-' + Date.now()
  const file = join(CWD, 'event.txt')
  writeFileSync(file, 'event')
  new SessionsStore().create(sid, 'alice', 'user', 3600_000, { ipPrefix: '127.0', uaClass: 'other', uaHash: 'x' })
  const evs = [presented(0, file, 1), { seq: 1, type: 'turn/end', time: 1001, data: { turn: 1 } }]
  const ses = {
    id: sid, seq: 2, header: { id: sid, cwd: CWD },
    async readEvents (from = 0, to = this.seq) { return Object.freeze(evs.slice(from, to)) },
  }
  // sessionsService.get 对该 id 返回 undefined；仅靠 session/event 建立缓存条目
  for (const fn of listeners.get('session/event') || []) fn(ses, evs[1])
  const before = calls.listEvents
  const r = await getFiles(sid)
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.files.map((f) => f.name), ['event.txt'])
  assert.equal(calls.listEvents, before, '不得回落到 listEvents 全量快照')
})

test('冷会话走 _corpus.projectMany clone-free 投影，不调用 listEvents/readEvent', async () => {
  const sid = 'sess-cold-' + Date.now()
  const file = join(CWD, 'cold.txt')
  writeFileSync(file, 'cold')
  new SessionsStore().create(sid, 'alice', 'user', 3600_000, { ipPrefix: '127.0', uaClass: 'other', uaHash: 'x' })
  let projections = 0
  squery._corpus = {
    async projectMany (ids, project) {
      projections++
      assert.equal(ids.length, 1)
      const source = {
        header: { id: ids[0], cwd: CWD },
        events: [presented(0, file, 1), { seq: 1, type: 'turn/end', time: 1001, data: { turn: 1 } }],
      }
      return [{ sessionId: ids[0], status: 'fulfilled', value: project(source) }]
    },
  }
  const beforeList = calls.listEvents
  const beforeEvent = calls.readEvent
  const r = await getFiles(sid)
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.files.map((f) => f.name), ['cold.txt'])
  assert.equal(projections, 1)
  assert.equal(calls.listEvents, beforeList, '不得调用 listEvents')
  assert.equal(calls.readEvent, beforeEvent, '不得调用 readEvent')
})
test('teardown', async () => { await new Promise((resolve) => server.close(resolve)) })
