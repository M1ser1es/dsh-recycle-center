/**
 * npm test 的包装脚本：先建一个测试临时根目录，跑完 node --test 后把整个根目录
 * 通过 Windows 回收站 API 移进回收站（不留在 Temp，也不永久删除）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callBin } from '../lib/bin.js'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-recycle-test-run-')))
const child = spawn(process.execPath, ['--test'], {
  cwd: process.cwd(),
  env: { ...process.env, DSH_RECYCLE_TEST_ROOT: root },
  stdio: 'inherit',
})

const code = await new Promise((resolve) => {
  child.on('error', () => resolve(1))
  child.on('close', (exitCode) => resolve(exitCode ?? 1))
})

if (process.platform === 'win32') {
  const cleaned = await callBin('recycle', { paths: [root] })
  if (!cleaned.ok) {
    console.error('测试临时目录没能移进回收站，保留在：' + root)
  }
} else {
  console.error('非 Windows 环境：测试临时目录保留在：' + root)
}
process.exit(code)
