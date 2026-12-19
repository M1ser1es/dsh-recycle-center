/**
 * 用“假回收站”验证恢复中断后只向前补完，不再把已恢复文件退回。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { testTempDir } from './temp.mjs'

const home = testTempDir('dsh-recycle-forward-')
const store = testTempDir('dsh-recycle-forward-store-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

let items = []
let serial = 0

function moveToFakeBin(path) {
  const stat = statSync(path)
  const physical = join(store, String(++serial))
  renameSync(path, physical)
  const item = {
    name: path.split(/[\\/]/).pop(),
    location: dirname(path),
    path,
    physical,
    isFolder: stat.isDirectory(),
    size: stat.size,
    hasRestore: true,
    deleted: '',
  }
  items.push(item)
  return item
}

internals.setBinGatewayForTests(async (op, payload) => {
  if (op === 'bin-list') return { ok: true, items: [...items] }
  if (op === 'restore') {
    let index = -1
    if (typeof payload.physical === 'string' && payload.physical !== '') {
      index = items.findIndex((item) => item.physical === payload.physical)
    } else {
      index = items.findIndex((item) => item.name === payload.name && item.location === payload.location)
    }
    if (index < 0) return { ok: false, code: 'NOT_IN_BIN', reason: '假回收站里找不到这个条目' }
    const item = items[index]
    items.splice(index, 1)
    mkdirSync(dirname(item.path), { recursive: true })
    renameSync(item.physical, item.path)
    return { ok: true }
  }
  if (op === 'recycle') {
    const results = []
    for (const path of payload.paths || []) {
      if (!existsSync(path)) {
        results.push({ path, ok: false, code: 'NOT_FOUND', error: '不存在' })
        continue
      }
      moveToFakeBin(path)
      results.push({ path, ok: true })
    }
    return { ok: true, results }
  }
  return { ok: false, code: 'UNEXPECTED_FAKE_OP', error: 'fake test did not expect ' + op }
})
after(() => internals.setBinGatewayForTests(null))

const ctx = { get: () => undefined, waterfall: async () => [] }

function makeRecord(sid, dir, movedFiles) {
  return {
    version: 1,
    sid,
    title: 'Forward ' + sid,
    dir,
    movedFiles,
    workspaceId: null,
    beforeSid: null,
    deletedAt: Date.now(),
    expiresAt: Date.now() + 86400000,
    bytes: 10,
    attempts: 0,
    restoreInProgress: true,
  }
}

test('恢复未完成：已恢复到原位的目录保留，缺失的附件从假回收站继续补回并清理记录', async () => {
  const sid = 'session-forward-a'
  const dir = join(home, 'sessions', '--fake--', sid)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.txt'), 'already restored', 'utf8')
  const attachment = join(home, 'attachments', 'v1', 'objects', 'ab', 'attachment-a')
  mkdirSync(dirname(attachment), { recursive: true })
  writeFileSync(attachment, 'attachment content', 'utf8')
  moveToFakeBin(attachment)
  await internals.writeRecord(makeRecord(sid, dir, [dir, attachment]))

  const result = await internals.recoverInterruptedRestores(ctx)
  assert.equal(result.count, 1)
  assert.equal(existsSync(dir), true)
  assert.equal(readFileSync(join(dir, 'session.txt'), 'utf8'), 'already restored')
  assert.equal(existsSync(attachment), true)
  assert.equal(readFileSync(attachment, 'utf8'), 'attachment content')
  assert.equal(await internals.readRecord(sid), null)
  assert.equal(internals.getRestoreBlocked().some((entry) => entry.sid === sid), false)
})

test('恢复未完成：两边都找不到的附件保留恢复标记，并列入弹窗条目和原因', async () => {
  const sid = 'session-forward-b'
  const dir = join(home, 'sessions', '--fake--', sid)
  mkdirSync(dir, { recursive: true })
  const missingAttachment = join(home, 'attachments', 'v1', 'objects', 'cd', 'missing-attachment')
  await internals.writeRecord(makeRecord(sid, dir, [dir, missingAttachment]))

  const result = await internals.recoverInterruptedRestores(ctx)
  assert.equal(result.count, 0)
  assert.equal((await internals.readRecord(sid)).restoreInProgress, true)
  const blocked = internals.getRestoreBlocked().find((entry) => entry.sid === sid)
  assert.ok(blocked)
  assert.equal(blocked.kind, 'restore')
  const file = blocked.files.find((entry) => entry.path === missingAttachment)
  assert.ok(file)
  assert.match(file.reason, /找不到|不存在|回收站/)
})
