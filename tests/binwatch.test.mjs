import { testTempDir } from './temp.mjs'
/**
 * 回收站同步缓存与监听过滤辅助函数的纯逻辑测试。
 * 不触碰真实 Windows 回收站。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = testTempDir('dsh-recycle-binwatch-')
const { internals } = await import('../index.js')

const item = (physical) => ({ physical })
const result = (over = {}) => ({
  binOk: true,
  items: [],
  records: [],
  discoveries: [],
  manualRestored: [],
  binRemoved: [],
  ...over,
})

test('回收站监听基线同时记住 $R 和对应的 $I 物理文件名', () => {
  internals.rememberBinRelevantNames(result({
    items: [item('C:\\$Recycle.Bin\\S-1\\$RABC'), item('C:\\$Recycle.Bin\\S-1\\$I123.txt')],
  }))
  const names = internals.getBinSyncDebug().relevantNames
  assert.ok(names.includes('$rabc'))
  assert.ok(names.includes('$iabc'))
  assert.ok(names.includes('$r123.txt'))
  assert.ok(names.includes('$i123.txt'))
})

test('同步快照只在页面相关结果变化时通知刷新，并且不保留完整条目列表', () => {
  const base = result({ items: [item('C:\\$Recycle.Bin\\S-1\\$RABC')] })
  const before = internals.getBinSyncDebug().version

  internals.rememberBinSync(base, true)
  let state = internals.getBinSyncDebug()
  assert.equal(state.version, before + 1)
  assert.equal(state.snapshot.version, state.version)
  assert.equal('items' in state.snapshot.result, false)

  // 相同结果再次同步：不增加版本号。
  internals.rememberBinSync(result({ items: [item('C:\\$Recycle.Bin\\S-1\\$RABC')] }), true)
  assert.equal(internals.getBinSyncDebug().version, state.version)

  // 记录列表变化：版本号递增。
  const record = {
    sid: 'session-opt-a', title: 'A', dir: 'C:\\x', deletedAt: 1, expiresAt: 2,
    bytes: 3, movedFiles: ['C:\\x'], restoreInProgress: false,
  }
  internals.rememberBinSync(result({ records: [record] }), true)
  state = internals.getBinSyncDebug()
  assert.equal(state.version, before + 2)
  assert.equal(state.snapshot.version, state.version)
  assert.equal(state.snapshot.result.records.length, 1)

  // 发现项标题变化也要通知刷新。
  internals.rememberBinSync(result({ records: [record], discoveries: [{ sid: 'session-opt-b', title: 'B' }] }), true)
  assert.equal(internals.getBinSyncDebug().version, before + 3)
})
