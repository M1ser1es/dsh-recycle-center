import { testTempDir } from './temp.mjs'
/**
 * 恢复前预检与归档 / 置顶状态。
 *
 * 预检失败的用例都不会调用 PowerShell；只验证「任何文件都没被移动」的拒绝路径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const home = testTempDir('dsh-recyclebin-restore-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

const ctx = { get: () => undefined, waterfall: async () => [] }

function makeRecord(sid, dir, movedFiles) {
  return {
    version: 4,
    sid,
    title: '测试会话',
    dir,
    movedFiles,
    workspaceId: null,
    beforeSid: null,
    deletedAt: Date.now(),
    expiresAt: Date.now() + 86400000,
    attempts: 0,
    bytes: 100,
    wasArchived: false,
    wasPinned: false,
    attachments: null,
  }
}

test('restoreSession：原位置已有同名目录时拒绝，不移动任何文件', async () => {
  const sid = 'session-restore-a'
  const dir = join(home, 'sessions', '--p--', sid)
  mkdirSync(dir, { recursive: true })
  await internals.writeRecord(makeRecord(sid, dir, [dir]))
  const result = await internals.restoreSession(ctx, sid)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ALREADY_BACK')
})

test('restoreSession：附件原位置被占用时整条拒绝，不覆盖也不先还原目录', async () => {
  const sid = 'session-restore-b'
  const dir = join(home, 'sessions', '--p--', sid)
  const attachment = join(home, 'attachments', 'v1', 'objects', 'ab', 'deadbeef')
  mkdirSync(dirname(attachment), { recursive: true })
  writeFileSync(attachment, 'x')
  await internals.writeRecord(makeRecord(sid, dir, [dir, attachment]))
  const result = await internals.restoreSession(ctx, sid)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CONFLICT')
  assert.deepEqual(result.conflicts, [attachment])
  assert.equal(existsSync(attachment), true)
})

test('restoreSession：记录里出现越界路径时整条拒绝', async () => {
  const sid = 'session-restore-c'
  const dir = join(home, 'sessions', '--p--', sid)
  const outside = join(home, '..', 'outside.txt')
  await internals.writeRecord(makeRecord(sid, dir, [dir, outside]))
  const result = await internals.restoreSession(ctx, sid)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'OUT_OF_SCOPE')
  assert.deepEqual(result.conflicts, [outside])
})

test('restoreSession：同 id 仍有活会话时拒绝恢复', async () => {
  const sid = 'session-restore-d'
  const dir = join(home, 'sessions', '--p--', sid)
  await internals.writeRecord(makeRecord(sid, dir, [dir]))
  const sessions = { get: (id) => (id === sid ? {} : undefined) }
  const liveCtx = {
    get: (name) => (name === 'sessions' ? sessions : undefined),
    waterfall: async () => [],
  }
  const result = await internals.restoreSession(liveCtx, sid)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'LIVE_SESSION')
})

test('记录读写保留 bytes 与归档 / 置顶状态', async () => {
  const sid = 'session-restore-record'
  const dir = join(home, 'sessions', '--p--', sid)
  const record = makeRecord(sid, dir, [dir])
  record.bytes = 123
  record.wasArchived = true
  await internals.writeRecord(record)
  const read = await internals.readRecord(sid)
  assert.equal(read.bytes, 123)
  assert.equal(read.wasArchived, true)
  assert.equal(read.wasPinned, false)
})

test('workspaceFlagsOf / clear / restore：归档与置顶状态可读、可清、可放回', async () => {
  const state = { archived: ['session-flag-a'], pinned: ['session-flag-b'] }
  const registry = {
    get archivedSessionIds() { return state.archived },
    get pinnedSessionIds() { return state.pinned },
    async unarchiveSession(id) {
      state.archived = state.archived.filter((x) => x !== id)
    },
    async unpinSession(id) {
      state.pinned = state.pinned.filter((x) => x !== id)
    },
    async archiveSession(id) {
      state.archived = [...state.archived, id]
      state.pinned = state.pinned.filter((x) => x !== id)
    },
    async pinSession(id) {
      state.pinned = [id, ...state.pinned]
    },
  }
  const fake = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }

  assert.deepEqual(internals.workspaceFlagsOf(fake, 'session-flag-a'), { archived: true, pinned: false })
  assert.deepEqual(internals.workspaceFlagsOf(fake, 'session-flag-b'), { archived: false, pinned: true })

  const clearedArchive = await internals.clearWorkspaceFlags(fake, 'session-flag-a', { archived: true, pinned: false })
  assert.equal(clearedArchive.changed.archived, true)
  assert.deepEqual(clearedArchive.errors, [])
  assert.deepEqual(state.archived, [])

  const restoredArchive = await internals.restoreWorkspaceFlags(fake, 'session-flag-a', { archived: true, pinned: false })
  assert.equal(restoredArchive.restored.archived, true)
  assert.deepEqual(restoredArchive.errors, [])
  assert.ok(state.archived.includes('session-flag-a'))

  const clearedPin = await internals.clearWorkspaceFlags(fake, 'session-flag-b', { archived: false, pinned: true })
  assert.equal(clearedPin.changed.pinned, true)
  assert.deepEqual(state.pinned, [])

  const restoredPin = await internals.restoreWorkspaceFlags(fake, 'session-flag-b', { archived: false, pinned: true })
  assert.equal(restoredPin.restored.pinned, true)
  assert.deepEqual(restoredPin.errors, [])
  assert.ok(state.pinned.includes('session-flag-b'))
})

test('恢复中的记录会继续补完；缺文件时保留标记并给出弹窗条目', async () => {
  const sid = 'session-restore-journal'
  const dir = join(home, 'sessions', '--p--', sid)
  const record = makeRecord(sid, dir, [dir])
  record.restoreInProgress = true
  await internals.writeRecord(record)

  const refused = await internals.restoreSession(ctx, sid)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'RESTORE_INCOMPLETE')
  assert.equal((await internals.readRecord(sid)).restoreInProgress, true)
  assert.ok(internals.getRestoreBlocked().some((entry) => entry.sid === sid))

  const recovered = await internals.recoverInterruptedRestores(null)
  assert.equal(recovered.count, 0)
  const read = await internals.readRecord(sid)
  assert.equal(read.restoreInProgress, true)
  assert.ok(recovered.blocked.some((entry) => entry.sid === sid))
})
