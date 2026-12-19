import { testTempDir } from './temp.mjs'
/**
 * probe：删除前的回收站体检。
 *
 * 这里测真实 PowerShell 探针的两件事：
 *   1. 找不到路径时如实返回 NOT_FOUND；
 *   2. 真实目录能读出大小、卷、文件系统与磁盘类型。
 *
 * 这些字段直接决定 analyze 的结论，所以值得用真实调用覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { callBin } from '../lib/bin.js'
import { internals } from '../index.js'

test('probe：不存在的路径返回 NOT_FOUND', async () => {
  const missing = join(tmpdir(), 'dsh-probe-missing-' + Date.now() + '-' + Math.random().toString(16).slice(2))
  const result = await callBin('probe', { path: missing })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_FOUND')
})

test('probe：真实目录读出大小、卷、文件系统与磁盘类型', { skip: process.platform !== 'win32' }, async () => {
  const dir = testTempDir('dsh-probe-')
  writeFileSync(join(dir, 'a.txt'), 'hello')

  const result = await callBin('probe', { path: dir })
  assert.equal(result.ok, true)
  assert.equal(result.isDir, true)
  assert.equal(result.bytes, 5)
  assert.equal(result.volume, dirname(dir).slice(0, 1).toUpperCase())
  assert.equal(String(result.fs).toUpperCase(), 'NTFS')
  assert.equal(result.driveType, 'Fixed')
})

test('volumeProblem：只接受本地 NTFS 固定磁盘', () => {
  const { volumeProblem } = internals
  assert.equal(volumeProblem({ fs: 'NTFS', driveType: 'Fixed' }), null)
  assert.match(volumeProblem({ fs: 'exFAT', driveType: 'Fixed' }) || '', /NTFS/)
  assert.match(volumeProblem({ fs: 'NTFS', driveType: 'Removable' }) || '', /固定磁盘/)
  assert.match(volumeProblem({ fs: '', driveType: '' }) || '', /NTFS/)
})
