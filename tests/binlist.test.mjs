/**
 * 回收站枚举结果的匹配规则（纯函数）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { binItemKey, isSessionBinItem, matchBinItem, restoreBlockReason } from '../lib/binlist.js'

const bin = (over = {}) => ({ name: 'x.bin', location: 'C:\\a', path: 'C:\\a\\x.bin', isFolder: false, size: 1, hasRestore: true, physical: 'C:\\$Recycle.Bin\\x', ...over })

test('matchBinItem：精确匹配优先，名称相同但位置不同不误配', () => {
  const exact = bin({ name: 'foo.bin', location: 'C:\\a', path: 'C:\\a\\foo.bin' })
  const elsewhere = bin({ name: 'foo.bin', location: 'C:\\b', path: 'C:\\b\\foo.bin', physical: 'C:\\$Recycle.Bin\\y' })
  const items = [elsewhere, exact]
  const result = matchBinItem(items, 'D:\\unrelated\\foo.bin', 'C:\\a')
  assert.equal(result.status, 'exact')
  assert.equal(result.item, exact)
  assert.equal(result.exactCount, 1)
  assert.equal(result.nameCount, 2)
})

test('matchBinItem：只有一条同名条目时允许名字兜底（和 restore 行为一致）', () => {
  const only = bin({ name: 'foo.bin', location: 'C:\\b', path: 'C:\\b\\foo.bin' })
  const result = matchBinItem([only], 'C:\\a\\foo.bin')
  assert.equal(result.status, 'name-only')
  assert.equal(result.item, only)
})

test('matchBinItem：多条同名但位置都不对时视为歧义', () => {
  const items = [
    bin({ name: 'foo.bin', location: 'C:\\b', path: 'C:\\b\\foo.bin', physical: 'C:\\$Recycle.Bin\\y' }),
    bin({ name: 'foo.bin', location: 'C:\\c', path: 'C:\\c\\foo.bin', physical: 'C:\\$Recycle.Bin\\z' }),
  ]
  assert.equal(matchBinItem(items, 'C:\\a\\foo.bin').status, 'ambiguous')
})

test('matchBinItem：路径比较不区分大小写', () => {
  const item = bin({ name: 'foo.bin', location: 'c:\\A', path: 'c:\\A\\foo.bin' })
  assert.equal(matchBinItem([item], 'C:\\a\\FOO.BIN').status, 'exact')
})

test('restoreBlockReason：缺失/歧义/无还原动作分别给出原因', () => {
  assert.match(restoreBlockReason({ status: 'none', item: null }) || '', /找不到/)
  assert.match(restoreBlockReason({ status: 'ambiguous', item: null }) || '', /多份同名/)
  assert.match(restoreBlockReason({ status: 'exact', item: bin({ hasRestore: false, physical: 'x' }) }) || '', /还原/)
  assert.equal(restoreBlockReason({ status: 'exact', item: bin() }), null)
})

test('isSessionBinItem：只认 sessionsRoot/<project>/<sid> 的会话目录', () => {
  const root = join(tmpdir(), 'fake-home', 'sessions')
  const project = join(root, '--demo--')
  const good = { name: 'session-a', location: project, path: join(project, 'session-a'), isFolder: true }
  assert.equal(isSessionBinItem(good, root), true)
  assert.equal(isSessionBinItem({ ...good, isFolder: false }, root), false)
  assert.equal(isSessionBinItem({ ...good, name: 'not a safe id' }, root), false)
  assert.equal(isSessionBinItem({ ...good, location: join(tmpdir(), 'elsewhere') }, root), false)
  assert.equal(isSessionBinItem({ ...good, name: 'x'.repeat(200) }, root), false)
})

test('binItemKey：由 physical 产生稳定的非明文标识', () => {
  const a = binItemKey({ physical: 'C:\\$Recycle.Bin\\a' })
  const b = binItemKey({ physical: 'C:\\$Recycle.Bin\\b' })
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.notEqual(a, b)
  assert.equal(a, binItemKey({ physical: 'C:\\$Recycle.Bin\\a' }))
  assert.equal(binItemKey({}), '')
})
