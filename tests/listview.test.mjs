/**
 * 回收站列表的排序 / 分组（浏览器半的纯函数）。
 *
 * 手工写的模块在 window.__ModuleLoader__.load 里登记工厂；这里用最小假环境
 * materialize 工厂，只取纯函数，不渲染任何 React 组件。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

let spec = null
globalThis.window = {
  __DSH_RECYCLECENTER_TEST__: true,
  __ModuleLoader__: { load(value) { spec = value } },
}
await import('../client.js')

assert.ok(spec, 'client.js 应注册一个模块')
const plugin = spec.factory((id) => {
  if (id === 'react') return { createElement: () => null }
  throw new Error('unexpected require: ' + id)
})
const helpers = plugin.__test
assert.ok(helpers, '测试开关打开时应暴露纯函数')

const { nameInitial, sortEntries, buildGroups, dateGroupLabel, sizeGroupLabel, matchesSearch, exclusiveAttachmentCount } = helpers

test('nameInitial：英文首字母、汉字拼音首字母、数字归 #', () => {
  assert.equal(nameInitial('Apple'), 'A')
  assert.equal(nameInitial('阿'), 'A')
  assert.equal(nameInitial('张'), 'Z')
  assert.equal(nameInitial('李'), 'L')
  assert.equal(nameInitial('123'), '#')
  assert.equal(nameInitial('（摘要）测试'), 'Z') // 跳过标点，取「摘」= zhai 的 Z
  assert.equal(nameInitial(''), '#')
})

test('按名称排序：先比首字母，再比完整名称', () => {
  const entries = [
    { sid: '1', title: '张三', deletedAt: 1, bytes: 10 },
    { sid: '2', title: '李四', deletedAt: 2, bytes: 20 },
    { sid: '3', title: 'Apple', deletedAt: 3, bytes: 30 },
    { sid: '4', title: '123', deletedAt: 4, bytes: 40 },
  ]
  assert.deepEqual(sortEntries(entries, 'name', 'asc').map((e) => e.sid), ['4', '3', '2', '1'])
  assert.deepEqual(sortEntries(entries, 'name', 'desc').map((e) => e.sid), ['1', '2', '3', '4'])
})

test('按删除日期排序', () => {
  const entries = [
    { sid: 'a', deletedAt: 3, bytes: 100 },
    { sid: 'b', deletedAt: 1, bytes: null },
    { sid: 'c', deletedAt: 2, bytes: 50 },
  ]
  assert.deepEqual(sortEntries(entries, 'deletedAt', 'asc').map((e) => e.sid), ['b', 'c', 'a'])
  assert.deepEqual(sortEntries(entries, 'deletedAt', 'desc').map((e) => e.sid), ['a', 'c', 'b'])
})

test('按大小排序：大小未知的条目始终在最后', () => {
  const entries = [
    { sid: 'a', deletedAt: 1, bytes: 100 },
    { sid: 'b', deletedAt: 2, bytes: null },
    { sid: 'c', deletedAt: 3, bytes: 50 },
  ]
  assert.deepEqual(sortEntries(entries, 'size', 'asc').map((e) => e.sid), ['c', 'a', 'b'])
  assert.deepEqual(sortEntries(entries, 'size', 'desc').map((e) => e.sid), ['a', 'c', 'b'])
})

test('日期分组：像资源管理器一样分今天 / 昨天 / 本周 / 上周 / 更早', () => {
  const now = new Date(2026, 11, 20, 12, 0, 0).getTime() // 2026-12-20 周日
  assert.equal(dateGroupLabel(new Date(2026, 11, 20, 8).getTime(), now), '今天')
  assert.equal(dateGroupLabel(new Date(2026, 11, 19, 8).getTime(), now), '昨天')
  assert.equal(dateGroupLabel(new Date(2026, 11, 16, 8).getTime(), now), '本周早些时候')
  assert.equal(dateGroupLabel(new Date(2026, 11, 10, 8).getTime(), now), '上周')
  assert.equal(dateGroupLabel(new Date(2026, 11, 2, 8).getTime(), now), '本月早些时候')
  assert.equal(dateGroupLabel(new Date(2026, 10, 15, 8).getTime(), now), '上月')
  assert.equal(dateGroupLabel(new Date(2026, 2, 1, 8).getTime(), now), '今年早些时候')
  assert.equal(dateGroupLabel(new Date(2025, 11, 31, 8).getTime(), now), '更早')
})

test('大小分组：按 Windows 风格的大小区间', () => {
  assert.equal(sizeGroupLabel(0), '0-10 MB')
  assert.equal(sizeGroupLabel(5 * 1024 * 1024), '0-10 MB')
  assert.equal(sizeGroupLabel(10 * 1024 * 1024), '10-100 MB')
  assert.equal(sizeGroupLabel(100 * 1024 * 1024), '100 MB-1 GB')
  assert.equal(sizeGroupLabel(1024 * 1024 * 1024), '1-16 GB')
  assert.equal(sizeGroupLabel(16 * 1024 * 1024 * 1024), '16 GB 以上')
  assert.equal(sizeGroupLabel(null), '未知')
})

test('分组：顺序固定（名称 A→Z、日期 新→旧、大小 小→大，未知在最后）', () => {
  const entries = [
    { sid: 'z', title: '张三', deletedAt: new Date(2026, 11, 20).getTime(), bytes: 20 * 1024 * 1024 },
    { sid: 'l', title: '李四', deletedAt: new Date(2026, 11, 19).getTime(), bytes: 50 * 1024 * 1024 },
    { sid: 'a', title: 'Apple', deletedAt: new Date(2026, 11, 20).getTime(), bytes: null },
  ]
  const byName = buildGroups(entries, 'name')
  assert.deepEqual(byName.map((g) => g.label), ['A', 'L', 'Z'])
  const byDate = buildGroups(entries, 'deletedAt', new Date(2026, 11, 20, 12).getTime())
  assert.deepEqual(byDate.map((g) => g.label), ['今天', '昨天'])
  const bySize = buildGroups(entries, 'size')
  assert.deepEqual(bySize.map((g) => g.label), ['10-100 MB', '未知'])
  const none = buildGroups(entries, 'none')
  assert.equal(none.length, 1)
  assert.equal(none[0].label, '')
  assert.equal(none[0].entries.length, 3)
})

test('搜索：支持标题原文、会话 id、拼音首字母与完整拼音', () => {
  const entry = { sid: 'session-search-a', title: '张三' }
  assert.equal(matchesSearch(entry, '张'), true)
  assert.equal(matchesSearch(entry, 'zs'), true)
  assert.equal(matchesSearch(entry, 'zhangsan'), true)
  assert.equal(matchesSearch(entry, 'zhang san'), true)
  assert.equal(matchesSearch(entry, 'ZHANG'), true)
  assert.equal(matchesSearch(entry, 'session-search-a'), true)
  assert.equal(matchesSearch(entry, '李'), false)
  assert.equal(matchesSearch({ sid: 'session-search-b', title: 'Hello' }, 'hel'), true)
  assert.equal(matchesSearch(entry, '   '), true)
})

test('删除确认框：公开响应只带 exclusiveCount 时也能正确显示独占附件数', () => {
  assert.equal(exclusiveAttachmentCount({ exclusiveCount: 1, exclusiveBytes: 100 }), 1)
  assert.equal(exclusiveAttachmentCount({ exclusiveCount: 0 }), 0)
  // 兼容旧响应/旧测试里手工构造的数组。
  assert.equal(exclusiveAttachmentCount({ exclusiveIds: ['a', 'b'] }), 2)
  assert.equal(exclusiveAttachmentCount({}), 0)
})
