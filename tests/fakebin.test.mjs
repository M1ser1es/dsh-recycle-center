import { testTempDir } from './temp.mjs'
/**
 * 用“假回收站”测试不需要碰真实 Windows 回收站的逻辑。
 * 只替换插件调用回收站的那一层；记录文件仍在临时 DSH_HOME 里真实读写。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = testTempDir('dsh-recycle-fakebin-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

const calls = []
let binItems = []

/** 一个只回答枚举的最小假回收站；不移动真实文件。 */
internals.setBinGatewayForTests(async (op, payload) => {
  calls.push({ op, payload })
  if (op === 'bin-list') return { ok: true, items: binItems }
  return { ok: false, code: 'UNEXPECTED_FAKE_OP', error: 'fake test did not expect ' + op }
})
after(() => internals.setBinGatewayForTests(null))

const sessionItem = (sid) => {
  const project = join(home, 'sessions', '--fake--')
  return {
    name: sid,
    location: project,
    path: join(project, sid),
    physical: 'C:\\$Recycle.Bin\\FAKE\\$R' + sid,
    isFolder: true,
    size: 0,
    hasRestore: true,
    deleted: '2026/12/20 03:00',
  }
}

const cacheItem = (sid, physical) => {
  const location = join(home, 'storages', 'session_projcache', 'sessions')
  return {
    name: sid + '.json',
    location,
    path: join(location, sid + '.json'),
    physical,
    isFolder: false,
    size: 1,
    hasRestore: true,
    deleted: '2026/12/20 03:00',
  }
}

test('假回收站：条目还在时保留记录，条目被移走后归档记录', async () => {
  const sid = 'session-fakebin-a'
  const dir = join(home, 'sessions', '--fake--', sid)
  await internals.writeRecord({
    version: 1,
    sid,
    title: 'Fake A',
    dir,
    movedFiles: [dir],
    workspaceId: null,
    beforeSid: null,
    deletedAt: Date.now(),
    expiresAt: Date.now() + 86400000,
    bytes: 10,
    attempts: 0,
  })
  binItems = [sessionItem(sid)]

  const before = await internals.syncRecordsWithWindows({})
  assert.equal(before.binOk, true)
  assert.equal(before.records.some((record) => record.sid === sid), true)
  assert.equal(before.binRemoved.length, 0)

  // 模拟用户把 Windows 回收站里的条目删掉：下一次同步应清理本地记录。
  binItems = []
  const afterRemoved = await internals.syncRecordsWithWindows({})
  assert.equal(afterRemoved.records.some((record) => record.sid === sid), false)
  assert.deepEqual(afterRemoved.binRemoved.map((entry) => entry.sid), [sid])
  assert.equal(await internals.readRecord(sid), null)
  assert.ok(calls.some((call) => call.op === 'bin-list'))
})

test('假回收站：没有记录的会话目录会出现在发现列表，标题从回收站缓存读取', async () => {
  const sid = 'session-fakebin-b'
  const cacheDir = testTempDir('dsh-recycle-fakebin-cache-')
  const physical = join(cacheDir, 'projection.json')
  writeFileSync(physical, JSON.stringify({
    version: 1,
    record: { rows: { title: { val: '假回收站里的标题' } } },
  }))
  binItems = [sessionItem(sid), cacheItem(sid, physical)]

  const result = await internals.syncRecordsWithWindows({})
  const found = result.discoveries.find((entry) => entry.sid === sid)
  assert.ok(found)
  assert.equal(found.title, '假回收站里的标题')
  assert.equal(found.hasRestore, true)
})
