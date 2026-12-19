/**
 * 后台扫描线程。
 *
 * 只做一件事：读取一个会话日志文件，解析其中的结构化附件引用。
 * 由 index.js 的 attachmentsOf 通过 worker_threads 调用；主线程保留同样的回退实现，
 * 所以 worker 启动失败、崩溃或不可用时，扫描会退回主线程，功能不受影响。
 *
 * 工作线程不碰会话目录、不写文件，只读日志。
 */
import { parentPort } from 'node:worker_threads'
import { attachmentIdsOfEvents, parseLogEvents, readLogFile } from './logtext.js'

/**
 * @param {string} path 已由主线程定位好的会话日志路径
 * @returns {Promise<{ ok: boolean, ids?: string[], reason?: string }>}
 */
async function scanOne(path) {
  const log = await readLogFile(path)
  if (!log) return { ok: false, reason: '会话日志读不出来（可能过大或无法解析）' }
  if (!log.complete) return { ok: false, reason: '会话日志有帧解压失败，读不完整' }
  const scanned = attachmentIdsOfEvents(parseLogEvents(log.text))
  if (scanned.truncated) {
    return { ok: false, reason: '会话日志里存在异常巨大的事件，无法完整扫描附件引用' }
  }
  return { ok: true, ids: [...scanned.ids] }
}

if (parentPort !== null) {
  parentPort.on('message', async (message) => {
    const id = message && message.id
    try {
      const result = await scanOne(String((message && message.path) || ''))
      parentPort.postMessage({ id, result })
    } catch (error) {
      parentPort.postMessage({ id, error: String((error && error.message) || error) })
    }
  })
}
