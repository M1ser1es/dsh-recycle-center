import { testTempDir } from './temp.mjs'
/**
 * 会话附件归属：从日志里读「引用了谁」，再从其它会话判断「谁还在引用」。
 *
 * 这里刻意不调用 removeSession —— 那会真的把文件送进 Windows 回收站，
 * 测试只验证判定结果，不碰真实文件。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

// DSH_HOME 必须在 import 宿主半之前定下来，否则会读到真实数据目录。
const home = testTempDir('dsh-recyclebin-test-')
process.env.DSH_HOME = home
const { internals } = await import('../index.js')

// 扫描会在后台 worker 线程里跑；测试结束主动关掉，避免测试进程等待线程退出。
after(() => { internals.stopScanWorker() })

const digest = (seed) => seed.repeat(64).slice(0, 64)
const imageBlock = (id) => ({ type: 'image', attachment: { attachmentId: 'sha256:' + id } })

const sessionsRoot = join(home, 'sessions')
const project = join(sessionsRoot, '--demo--')
mkdirSync(project, { recursive: true })

/** 造一个会话目录：日志是「多帧 zstd 拼起来的 JSONL」。 */
function makeSession(sid, events) {
  const dir = join(project, sid)
  mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 4, id: sid, createdAt: Date.now() }
  const body = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))].join('\n') + '\n'
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(body, 'utf8')))
  return dir
}

test('attachmentsOf：读得出会话引用的摘要', async () => {
  const id = digest('a')
  const dir = makeSession('session-read-1', [
    { type: 'user/message', seq: 1, data: { content: [imageBlock(id)] } },
  ])
  const scan = await internals.attachmentsOf(dir)
  assert.equal(scan.ok, true)
  assert.deepEqual(scan.ids, [id])
})

test('attachmentsOf：日志里只是打印过 JSON 的会话，引用数为 0', async () => {
  const id = digest('b')
  const dir = makeSession('session-read-2', [
    {
      type: 'tool/result',
      seq: 2,
      data: { message: { content: [{ type: 'text', text: '{"attachmentId":"sha256:' + id + '"}' }] } },
    },
  ])
  const scan = await internals.attachmentsOf(dir)
  assert.equal(scan.ok, true)
  assert.deepEqual(scan.ids, [])
})

test('attachmentsOf：没有日志文件的会话返回空，不算扫描失败', async () => {
  const dir = join(project, 'session-no-log')
  mkdirSync(dir, { recursive: true })
  const scan = await internals.attachmentsOf(dir)
  assert.equal(scan.ok, true)
  assert.deepEqual(scan.ids, [])
})

test('sharedAttachmentIds：真实 image 块算共享', async () => {
  const id = digest('c')
  const a = makeSession('session-share-a', [{ type: 'user/message', seq: 1, data: { content: [imageBlock(id)] } }])
  makeSession('session-share-b', [{ type: 'tool/result', seq: 2, data: { message: { content: [imageBlock(id)] } } }])

  const shared = await internals.sharedAttachmentIds('session-share-a', [id])
  assert.ok(shared !== null)
  assert.deepEqual(shared.get(id), ['session-share-b'])
})

test('sharedAttachmentIds：别的会话只是打印过摘要，不算共享', async () => {
  const id = digest('d')
  makeSession('session-text-a', [{ type: 'user/message', seq: 1, data: { content: [imageBlock(id)] } }])
  makeSession('session-text-b', [
    {
      type: 'tool/result',
      seq: 2,
      data: { message: { content: [{ type: 'text', text: 'C:\\Users\\x\\.dsh\\attachments\\v1\\objects\\dd\\' + id }] } },
    },
  ])

  const shared = await internals.sharedAttachmentIds('session-text-a', [id])
  assert.ok(shared !== null)
  assert.equal(shared.size, 0)
})

test('sharedAttachmentIds：空候选直接返回空映射', async () => {
  const shared = await internals.sharedAttachmentIds('session-whatever', [])
  assert.ok(shared !== null)
  assert.equal(shared.size, 0)
})
