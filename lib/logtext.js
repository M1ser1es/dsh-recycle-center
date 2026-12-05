/**
 * 读取 DSH 的会话日志（多帧 zstd），并从中取出**结构化**的附件引用。
 *
 * 会话日志不是单个 zstd 流，而是一帧一帧追加的。分段依据是 zstd 帧魔数
 * 0x28B52FFD；每段独立解压后拼起来。任何一帧解不开，返回的 complete 就是
 * false —— 调用方据此判断「这次扫描不可信」，从而放弃按引用计数做清理。
 *
 * ── 关于附件引用（2026-12 修正） ──────────────────────────────────────
 * 旧实现用正则在整个日志文本里找 `"attachmentId":"…"`。这是错的：
 * 任何把这段 JSON 打印出来的工具输出，在文本层面和真实引用完全一样，
 * 于是「提到过」被当成「引用着」，导致删除时把独占附件误判为共享。
 *
 * 现在只认**结构**：事件 `data` 里形如
 *     { type: 'image' | 'file', attachment: { attachmentId: '…' } }
 * 的对象才算引用；字符串（无论内容多像 JSON）一律不看。
 *
 * 不要按事件类型跳过 `tool/result`：DSH 允许工具结果携带图片内容块，
 * 跳过它会把「真共享」误判成「独占」，那是会删掉别人还在用的数据。
 */

import { readFile } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'

const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MAX_LOG_BYTES = 64 * 1024 * 1024

/** 单帧解压输出上限：一帧日志文本不该有 128 MB。 */
const MAX_FRAME_OUTPUT = 128 * 1024 * 1024

/** 一次扫描的累计解压上限，防压缩炸弹把内存打满。 */
const MAX_TOTAL_OUTPUT = 256 * 1024 * 1024

/** 承载附件的结构化内容块类型。 */
const ATTACHMENT_BLOCK_TYPES = new Set(['image', 'file'])

/** DSH 的附件摘要是 sha256，固定 64 位小写十六进制。 */
const ATTACHMENT_ID = /^[0-9a-f]{64}$/

/** 单个事件里最多走多少个对象节点，防病态结构拖死进程。 */
const MAX_NODES_PER_EVENT = 200_000

/**
 * 解压多帧 zstd 日志。
 *
 * 两道上限：单帧解压输出不超过 MAX_FRAME_OUTPUT，累计不超过 MAX_TOTAL_OUTPUT。
 * 目的不是性能，而是防止「压缩炸弹」——一段几十 KB 的 zstd 可以解出几个 GB，
 * 直接把宿主进程的内存打满。超限按「解不开」处理，调用方会因此拒绝删除。
 *
 * @param {Buffer} buffer 原始日志字节
 * @returns {{ text: string, frames: number, decoded: number, complete: boolean }}
 */
export function decodeLog(buffer) {
  const starts = []
  let cursor = 0
  for (;;) {
    const at = buffer.indexOf(FRAME_MAGIC, cursor)
    if (at < 0) break
    starts.push(at)
    cursor = at + FRAME_MAGIC.length
  }
  if (starts.length === 0) return { text: '', frames: 0, decoded: 0, complete: false }

  const parts = []
  let decoded = 0
  let total = 0
  for (let i = 0; i < starts.length; i += 1) {
    const begin = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : buffer.length
    try {
      const out = zstdDecompressSync(buffer.subarray(begin, end), { maxOutputLength: MAX_FRAME_OUTPUT })
      total += out.length
      if (total > MAX_TOTAL_OUTPUT) {
        return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length, decoded, complete: false }
      }
      parts.push(out)
      decoded += 1
    } catch {
      // 解不开就停在这里；complete=false 会让调用方放弃这次判断。
      return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length, decoded, complete: false }
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length, decoded, complete: true }
}

/**
 * 读一个会话目录里的日志文件。
 * @param {string} file 日志绝对路径
 * @returns {Promise<{ text: string, complete: boolean } | null>} 读不了返回 null
 */
export async function readLogFile(file) {
  let buffer
  try {
    buffer = await readFile(file)
  } catch {
    return null
  }
  if (!buffer || buffer.length === 0 || buffer.length > MAX_LOG_BYTES) return null
  const result = decodeLog(buffer)
  return { text: result.text, complete: result.complete }
}

/**
 * 把日志文本拆成事件对象。坏行跳过，不影响其余事件。
 * @param {string} text 解压后的日志全文
 * @returns {Array<Record<string, any>>}
 */
export function parseLogEvents(text) {
  if (typeof text !== 'string' || text === '') return []
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') events.push(parsed)
    } catch {
      // 半行 / 坏帧产出的残行：跳过
    }
  }
  return events
}

/**
 * 规范化一个附件 id：去掉 `sha256:` 之类前缀，校验必须是 64 位十六进制。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeAttachmentId(raw) {
  if (typeof raw !== 'string') return null
  const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw
  const id = tail.trim().toLowerCase()
  return ATTACHMENT_ID.test(id) ? id : null
}

/**
 * 从一个值里递归收集附件引用。
 *
 * 只认 `{ type: 'image' | 'file', attachment: { attachmentId } }` 这种结构；
 * 字符串不参与匹配，所以「把 JSON 打印出来」不会造成误判。
 *
 * @param {unknown} value 事件 data（或它的子结构）
 * @param {Set<string>} into 收集结果
 * @param {{ nodes: number }} budget 节点预算，防止病态结构
 * @returns {boolean} 是否因超预算而提前中止
 */
function collectFromValue(value, into, budget) {
  if (value === null || typeof value !== 'object') return false
  budget.nodes += 1
  if (budget.nodes > MAX_NODES_PER_EVENT) return true

  if (Array.isArray(value)) {
    for (const item of value) {
      if (collectFromValue(item, into, budget)) return true
    }
    return false
  }

  // 先判断这个对象本身是不是一个附件内容块。
  const type = value.type
  if (typeof type === 'string' && ATTACHMENT_BLOCK_TYPES.has(type)) {
    const attachment = value.attachment
    if (attachment !== null && typeof attachment === 'object') {
      const id = normalizeAttachmentId(attachment.attachmentId)
      if (id !== null) {
        into.add(id)
        // 内容块内部不再往下走：它的其余字段不承载引用
        return false
      }
    }
  }

  for (const child of Object.values(value)) {
    if (collectFromValue(child, into, budget)) return true
  }
  return false
}

/**
 * 一个事件里引用的附件 id。
 * @param {Record<string, any>} event
 * @returns {{ ids: Set<string>, truncated: boolean }}
 */
export function attachmentIdsOfEvent(event) {
  const ids = new Set()
  if (event === null || typeof event !== 'object') return { ids, truncated: false }
  const data = event.data
  if (data === null || typeof data !== 'object') return { ids, truncated: false }
  const truncated = collectFromValue(data, ids, { nodes: 0 })
  return { ids, truncated }
}

/**
 * 一组事件里引用的全部附件 id。
 *
 * 收集端（判断本会话引用了什么）和共享判定端（判断别的会话引用了什么）
 * **必须共用这一个函数**，否则两边的口径会再次分裂。
 *
 * @param {Array<Record<string, any>>} events
 * @returns {{ ids: Set<string>, truncated: boolean }}
 */
export function attachmentIdsOfEvents(events) {
  const ids = new Set()
  if (!Array.isArray(events)) return { ids, truncated: false }
  for (const event of events) {
    const result = attachmentIdsOfEvent(event)
    if (result.truncated) return { ids, truncated: true }
    for (const id of result.ids) ids.add(id)
  }
  return { ids, truncated: false }
}
