import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 测试专用临时目录。
 * `npm test` 的包装脚本会设置 DSH_RECYCLE_TEST_ROOT，把所有测试临时内容收在
 * 同一个根目录里，测试结束后一次性移进 Windows 回收站。
 */
export function testTempDir(prefix) {
  const base = process.env.DSH_RECYCLE_TEST_ROOT || tmpdir()
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, prefix))
}
