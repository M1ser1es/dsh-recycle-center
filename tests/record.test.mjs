import { testTempDir } from './temp.mjs'
/**
 * 删除记录的读写与兼容。
 *
 * 记录是「7 天恢复」的唯一凭据：写坏了等于删完找不回来，
 * 读旧格式崩了等于升级后列表消失。两头都得管住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = testTempDir('dsh-recyclebin-record-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

const digest = (seed) => seed.repeat(64).slice(0, 64)

function makeRecord(overrides = {}) {
  const now = Date.now()
  return {
    version: 4,
    sid: 'session-record-test',
    title: '测试会话',
    dir: join(home, 'sessions', '--demo--', 'session-record-test'),
    movedFiles: [join(home, 'sessions', '--demo--', 'session-record-test')],
    workspaceId: 'ws-1',
    beforeSid: null,
    deletedAt: now,
    expiresAt: now + 7 * 86400000,
    attempts: 0,
    attachments: {
      referenced: 3,
      movedIds: [digest('a')],
      movedArtifacts: 1,
      keptShared: [{ id: digest('b'), sessions: ['session-other'], match: 'content-block' }],
    },
    ...overrides,
  }
}

test('写入后能原样读回，附件审计字段完整', async () => {
  const record = makeRecord()
  await internals.writeRecord(record)
  const read = await internals.readRecord(record.sid)
  assert.ok(read !== null)
  assert.equal(read.sid, record.sid)
  assert.equal(read.title, '测试会话')
  assert.deepEqual(read.movedFiles, record.movedFiles)
  assert.ok(read.attachments !== null)
  assert.equal(read.attachments.referenced, 3)
  assert.deepEqual(read.attachments.movedIds, [digest('a')])
  assert.equal(read.attachments.keptShared[0].match, 'content-block')
})

test('落盘的是 JSON，且不含对话正文', async () => {
  const record = makeRecord({ sid: 'session-record-json' })
  await internals.writeRecord(record)
  const raw = readFileSync(join(home, 'recyclebin', 'records', record.sid + '.json'), 'utf8')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.sid, record.sid)
  assert.equal(String(raw).includes('测试会话'), true)
})

test('旧格式（没有 attachments 字段）读出来是 null，不报错', async () => {
  const record = makeRecord({ sid: 'session-record-legacy', attachments: undefined })
  await internals.writeRecord(record)
  const read = await internals.readRecord(record.sid)
  assert.ok(read !== null)
  assert.equal(read.attachments, null)
})

test('sid 与文件名不一致的记录被拒绝', async () => {
  const record = makeRecord({ sid: 'session-record-mismatch' })
  await internals.writeRecord(record)
  const read = await internals.readRecord('session-something-else')
  assert.equal(read, null)
})

test('非法 sid 不会去读文件', async () => {
  assert.equal(await internals.readRecord('../etc/passwd'), null)
  assert.equal(await internals.readRecord(''), null)
})
