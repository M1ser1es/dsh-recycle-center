/**
 * 可选的 Windows 真机集成测试：只使用助手新创建的临时会话目录和文件。
 *
 * 运行：npm run test:integration
 *
 * 它会：
 *   1. 在临时 DSH_HOME 下创建一个假会话目录；
 *   2. 通过插件的回收站接口把它移进 Windows 回收站；
 *   3. 用 bin-list / verifyDeletedTargets 核对它确实在回收站里；
 *   4. 通过还原动作把它取回临时目录并核对内容。
 *
 * 不碰真实会话文件，不删除 Windows 回收站里的内容，也不清空回收站。
 * 测试结束（无论成功失败）都会把这个临时目录移进 Windows 回收站，不留在系统 Temp 下；
 * 也不使用永久删除。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

if (process.platform !== 'win32') {
  console.log('SKIP: Windows 回收站集成测试只在 Windows 上运行。')
  process.exit(0)
}

// os.tmpdir() 在部分 Windows 用户上会给 8.3 短路径（如 M1SER4~1）；
// Windows 回收站记录的是长路径，所以测试里先归一化，避免路径比较对不上。
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-recyclebin-it-')))
const home = join(root, 'home')
process.env.DSH_HOME = home
const sid = 'session-it-' + Date.now() + '-' + randomUUID().slice(0, 8)
const dir = join(home, 'sessions', '--integration--', sid)
mkdirSync(dir, { recursive: true })
const markerPath = join(dir, 'marker.txt')
const markerText = 'dsh-recyclebin integration test ' + Date.now()
writeFileSync(markerPath, markerText, 'utf8')

const { callBin } = await import('../lib/bin.js')
const { internals } = await import('../index.js')

async function waitFor(check, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    if (check()) return true
    if (Date.now() > end) return false
    await delay(100)
  }
}

let watcher = null
let item = null
try {
  const dirs = await callBin('bin-watch-dirs', { roots: [home] })
  assert.equal(dirs.ok, true, 'bin-watch-dirs 应成功')
  assert.ok(Array.isArray(dirs.dirs) && dirs.dirs.length > 0, '应能监听到测试目录所在卷的回收站')

  let watchEvents = 0
  watcher = watch(dirs.dirs[0], { persistent: false }, () => { watchEvents += 1 })

  console.log('1. 把临时测试目录移进 Windows 回收站：' + dir)
  const recycled = await callBin('recycle', { paths: [dir] })
  assert.equal(recycled.ok, true, 'recycle 应成功')
  assert.equal(existsSync(dir), false, '移入回收站后原位置应不存在')

  const gotEvent = await waitFor(() => watchEvents > 0, 3000)
  assert.equal(gotEvent, true, '监听目录应收到回收站变化事件')

  console.log('2. 通过 bin-list 核对回收站里的条目')
  const listed = await internals.listBinItems()
  assert.equal(listed.ok, true, 'bin-list 应成功')
  item = listed.items.find((entry) => entry.name === sid && entry.location.toLowerCase() === dirname(dir).toLowerCase())
  assert.ok(item, 'bin-list 应能按原名/原位置找到临时会话目录')

  console.log('3. 核对删除后的两端状态（原位置不存在 + 回收站能找到）')
  const verified = await internals.verifyDeletedTargets([dir])
  assert.equal(verified.ok, true, '双端核对应成功：' + JSON.stringify(verified.failures))

  console.log('4. 从 Windows 回收站还原临时测试目录')
  const restored = await callBin('restore', { name: item.name, location: item.location })
  assert.equal(restored.ok, true, 'restore 应成功')
  const back = await waitFor(() => existsSync(dir), 4000)
  assert.equal(back, true, '还原后原位置应重新出现目录')
  assert.equal(readFileSync(markerPath, 'utf8'), markerText, '还原后的内容应与原来一致')

  console.log('PASS: Windows 回收站真机集成测试通过')
  console.log('测试目录已还原在：' + dir)
} finally {
  if (watcher !== null) watcher.close()
  if (existsSync(root)) {
    const cleaned = await callBin('recycle', { paths: [root] })
    if (cleaned.ok) console.log('测试临时目录已移进 Windows 回收站：' + root)
    else console.log('临时目录没能移进回收站，保留在：' + root)
  }
}
