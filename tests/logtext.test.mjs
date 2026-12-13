/**
 * 附件引用解析：只认结构化内容块，不认文本。
 *
 * 这组用例覆盖了 2026-12 那次误判事故的四种情形：
 * 文本里印刷的 JSON、文本里印刷的裸路径、真实的 image 块、
 * 以及「工具结果里合法携带图片块」——最后一条是修复时最容易改坏的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  attachmentIdsOfEvent,
  attachmentIdsOfEvents,
  normalizeAttachmentId,
  parseLogEvents,
} from '../lib/logtext.js'

const digest = (seed) => seed.repeat(64).slice(0, 64)
const imageBlock = (id) => ({ type: 'image', attachment: { attachmentId: 'sha256:' + id } })
const fileBlock = (id) => ({ type: 'file', attachment: { attachmentId: id, name: 'a.txt' } })

test('normalizeAttachmentId：接受 sha256 前缀，去掉后必须是 64 位小写十六进制', () => {
  const id = digest('a')
  assert.equal(normalizeAttachmentId('sha256:' + id), id)
  assert.equal(normalizeAttachmentId(id.toUpperCase()), id)
  assert.equal(normalizeAttachmentId('sha256:zz'), null)
  assert.equal(normalizeAttachmentId(''), null)
  assert.equal(normalizeAttachmentId(null), null)
})

test('normalizeAttachmentId：32 位短摘要不再被接受（旧实现允许 32–128 位）', () => {
  assert.equal(normalizeAttachmentId('a'.repeat(32)), null)
})

test('image 内容块算引用', () => {
  const id = digest('b')
  const { ids } = attachmentIdsOfEvent({ type: 'user/message', data: { content: [imageBlock(id)] } })
  assert.deepEqual([...ids], [id])
})

test('file 内容块也算引用', () => {
  const id = digest('c')
  const { ids } = attachmentIdsOfEvent({ type: 'user/message', data: { content: [fileBlock(id)] } })
  assert.deepEqual([...ids], [id])
})

test('工具输出里的 JSON 文本不算引用', () => {
  const id = digest('d')
  const event = {
    type: 'tool/result',
    data: {
      message: {
        content: [{ type: 'text', text: '调试输出：{"attachmentId":"sha256:' + id + '"}' }],
      },
    },
  }
  assert.equal(attachmentIdsOfEvent(event).ids.size, 0)
})

test('工具输出里的裸路径不算引用', () => {
  const id = digest('e')
  const event = {
    type: 'tool/result',
    data: { message: { content: [{ type: 'text', text: 'C:\\Users\\x\\.dsh\\attachments\\v1\\objects\\' + id.slice(0, 2) + '\\' + id }] } },
  }
  assert.equal(attachmentIdsOfEvent(event).ids.size, 0)
})

test('工具结果里的结构化 image 块算引用（修复时最容易改坏的一条）', () => {
  const id = digest('f')
  const event = {
    type: 'tool/result',
    data: { message: { content: [imageBlock(id)] } },
  }
  assert.deepEqual([...attachmentIdsOfEvent(event).ids], [id])
})

test('嵌套结构里的内容块也能找到', () => {
  const id = digest('1')
  const event = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'hi' }, { nested: [{ inner: imageBlock(id) }] }] } },
  }
  assert.deepEqual([...attachmentIdsOfEvent(event).ids], [id])
})

test('没有 data 或 data 不是对象时安全返回空集合', () => {
  assert.equal(attachmentIdsOfEvent({ type: 'x' }).ids.size, 0)
  assert.equal(attachmentIdsOfEvent({ type: 'x', data: null }).ids.size, 0)
  assert.equal(attachmentIdsOfEvent(null).ids.size, 0)
})

test('attachmentIdsOfEvents 合并多个事件并去重', () => {
  const a = digest('2')
  const b = digest('3')
  const { ids } = attachmentIdsOfEvents([
    { type: 'user/message', data: { content: [imageBlock(a)] } },
    { type: 'user/message', data: { content: [imageBlock(a), imageBlock(b)] } },
  ])
  assert.deepEqual([...ids].sort(), [a, b].sort())
})

test('parseLogEvents 跳过坏行，不影响其余事件', () => {
  const text = ['{"type":"a"}', 'not json', '', '{"type":"b"}'].join('\n')
  assert.deepEqual(parseLogEvents(text).map((e) => e.type), ['a', 'b'])
})

test('parseLogEvents 对空输入返回空数组', () => {
  assert.deepEqual(parseLogEvents(''), [])
  assert.deepEqual(parseLogEvents(null), [])
})
