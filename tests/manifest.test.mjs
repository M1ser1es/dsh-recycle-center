import { testTempDir } from './temp.mjs'
/**
 * 待办清单与启动补完。
 *
 * 清单是「我打算删这些」的凭据；启动扫描靠它把中断的删除补完。
 * 这里只验证纯逻辑与文件行为，不触发真实回收站操作。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = testTempDir('dsh-recyclebin-manifest-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

const pending = join(home, 'recyclebin', 'pending')
const roots = [
  join(home, 'sessions'),
  join(home, 'storages', 'session_projcache'),
  join(home, 'attachments', 'v1'),
]

test('filterManifestPaths：只保留允许根目录下的路径，越界与重复都丢弃', () => {
  const inSessions = join(home, 'sessions', '--p--', 'session-a')
  const inAttachments = join(home, 'attachments', 'v1', 'objects', 'ab', 'dead')
  const outside = join(home, '..', 'evil')
  const absolute = 'C:\\Windows\\System32\\drivers\\etc\\hosts'
  const kept = internals.filterManifestPaths([inSessions, inAttachments, outside, absolute, inSessions], roots)
  assert.deepEqual(kept, [inSessions, inAttachments])
})

test('filterManifestPaths：非数组返回空', () => {
  assert.deepEqual(internals.filterManifestPaths(null, roots), [])
  assert.deepEqual(internals.filterManifestPaths('x', roots), [])
})

test('writeManifest：原子落盘，不留 .tmp 残片', async () => {
  await internals.writeManifest({ sid: 'session-manifest-a', title: 't', paths: [] })
  const file = join(pending, 'session-manifest-a.json')
  assert.equal(existsSync(file), true)
  assert.equal(readdirSync(pending).some((name) => name.includes('.tmp-')), false)
})

test('disposeManifest：只删自己那一个文件', async () => {
  await internals.writeManifest({ sid: 'session-manifest-b', title: 't', paths: [] })
  const other = join(pending, 'session-other.json')
  writeFileSync(other, '{}')
  assert.equal(await internals.disposeManifest('session-manifest-b'), true)
  assert.equal(existsSync(join(pending, 'session-manifest-b.json')), false)
  assert.equal(existsSync(other), true)
})

test('recoverInterrupted：补写记录、过滤越界路径、清掉清单', async () => {
  // 清掉前面用例留下的清单，避免互相影响
  await internals.disposeManifest('session-manifest-a')

  const sid = 'session-manifest-c'
  const alreadyMoved = join(home, 'sessions', '--p--', sid)
  await internals.writeManifest({
    version: 4,
    state: 'pending',
    sid,
    title: '历史会话',
    dir: alreadyMoved,
    workspaceId: 'ws-1',
    beforeSid: 'session-next',
    deletedAt: 1700000000000,
    expiresAt: 1700000000000 + 7 * 86400000,
    paths: [alreadyMoved, 'C:\\Windows\\notepad.exe'],
    attachments: null,
  })

  const result = await internals.recoverInterrupted(null)
  assert.equal(result.count, 1)
  assert.equal(result.items[0].title, '历史会话')

  const record = await internals.readRecord(sid)
  assert.ok(record !== null)
  assert.deepEqual(record.movedFiles, [alreadyMoved])
  assert.equal(record.workspaceId, 'ws-1')
  assert.equal(record.beforeSid, 'session-next')
  assert.equal(existsSync(join(pending, sid + '.json')), false)
})

test('recoverInterrupted：没有清单时安静返回', async () => {
  const result = await internals.recoverInterrupted(null)
  assert.equal(result.count, 0)
})

test('损坏的清单被当作临时文件清掉，不按它执行任何路径', async () => {
  mkdirSync(pending, { recursive: true })
  const file = join(pending, 'session-manifest-broken.json')
  writeFileSync(file, 'not a json')
  const result = await internals.recoverInterrupted(null)
  assert.equal(result.count, 0)
  assert.equal(existsSync(file), false)
})
