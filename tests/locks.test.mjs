import { testTempDir } from './temp.mjs'
/**
 * 会话锁名单的持久化与切换。
 * 不涉及真实删除，只验证名单读写和安全 id 过滤。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = testTempDir('dsh-recyclebin-locks-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

test('会话锁：读取空名单、切换并持久化、解除锁定', async () => {
  assert.deepEqual(await internals.readLockedSessionIds(), [])

  const a = await internals.toggleSessionLock('session-lock-a')
  assert.equal(a.ok, true)
  assert.equal(a.locked, true)
  assert.deepEqual(a.lockedSessionIds, ['session-lock-a'])
  assert.deepEqual(await internals.readLockedSessionIds(), ['session-lock-a'])

  const b = await internals.toggleSessionLock('session-lock-b')
  assert.equal(b.locked, true)
  assert.deepEqual(b.lockedSessionIds, ['session-lock-a', 'session-lock-b'])

  const off = await internals.toggleSessionLock('session-lock-a')
  assert.equal(off.locked, false)
  assert.deepEqual(off.lockedSessionIds, ['session-lock-b'])

  const bad = await internals.toggleSessionLock('../bad')
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'BAD_ID')
})

test('写入锁名单会过滤非法 id 并去重', async () => {
  const ids = await internals.writeLockedSessionIds(['session-ok', '../bad', 'session-ok', 42, null])
  assert.deepEqual(ids, ['session-ok'])
  assert.deepEqual(await internals.readLockedSessionIds(), ['session-ok'])
})
