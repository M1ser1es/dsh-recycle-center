/**
 * 路径与会话 id 的安全判定。
 *
 * 这些函数是所有文件操作的第一道闸：id 不合法、路径越界时，
 * 上层会直接拒绝，不会把外部字符串拼进真实路径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { isSafeSessionId, isInside } from '../lib/safety.js'

test('正常的会话 id 通过', () => {
  assert.equal(isSafeSessionId('session-9b131210-0c54-460b-b2b7-9391839cb68b'), true)
  assert.equal(isSafeSessionId('a'), true)
  assert.equal(isSafeSessionId('a.b_c-d'), true)
})

test('路径穿越、绝对路径、空串一律拒绝', () => {
  for (const bad of ['', '../x', '..\\x', '/etc/passwd', 'C:\\Windows', 'a/b', 'a\\b', ' session', '.hidden', '-lead']) {
    assert.equal(isSafeSessionId(bad), false, `应拒绝 ${JSON.stringify(bad)}`)
  }
})

test('超长 id 被拒绝', () => {
  assert.equal(isSafeSessionId('a'.repeat(200)), false)
})

test('isInside：子路径为真', () => {
  const root = join('C:', 'Users', 'x', '.dsh')
  assert.equal(isInside(root, join(root, 'sessions', 'a')), true)
})

test('isInside：根本身也算在内', () => {
  const root = join('C:', 'Users', 'x', '.dsh')
  assert.equal(isInside(root, root), true)
})

test('isInside：同前缀但不同目录不算', () => {
  const root = join('C:', 'Users', 'x', '.dsh')
  assert.equal(isInside(root, join('C:', 'Users', 'x', '.dsh-evil', 'a')), false)
})

test('isInside：向上越界不算', () => {
  const root = join('C:', 'Users', 'x', '.dsh')
  assert.equal(isInside(root, join(root, '..', 'other')), false)
})

test('isInside：完全不相关的路径不算', () => {
  const root = join('C:', 'Users', 'x', '.dsh')
  assert.equal(isInside(root, join('D:', 'DSH Assistant', 'output')), false)
})

test('Windows 下大小写不同也视为同一路径', { skip: process.platform !== 'win32' }, () => {
  const root = 'C:\\Users\\X\\.dsh'
  assert.equal(isInside(root, 'c:\\users\\x\\.dsh\\sessions\\a'), true)
  assert.equal(isInside('c:\\users\\x\\.dsh', 'C:\\Users\\X\\.dsh\\sessions\\a'), true)
})