/**
 * 纯函数：会话 id 的形状校验与路径围栏。
 *
 * 这里没有任何 I/O，方便单独用 node --test 验证。之所以单独放一个文件，
 * 是因为「请求里的字符串会不会被拼进路径」是这类插件唯一真正危险的地方，
 * 它应该能被一眼读完。
 */

import { isAbsolute, resolve, sep } from 'node:path'

/**
 * 会话 id 只允许单个路径段。
 * DSH 现在的 id 长这样：`session-<uuid>`；也见过裸 `<uuid>`。
 * 允许的字符集刻意收紧到字母数字和 `._-`，并且首字符必须是字母或数字，
 * 因此 `..`、`/`、`\`、`:` 都进不来。
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/

/**
 * 判断一个值能否安全地当作会话 id 使用。
 * @param {unknown} value 请求里取到的原始值
 * @returns {value is string}
 */
export function isSafeSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value) && value !== '.' && value !== '..'
}

/**
 * 路径比较前先归一化：Windows 的路径不区分大小写，直接按字符串比会把
 * `C:\Users\X\.dsh` 和 `C:\Users\x\.dsh` 当成两个地方。
 *
 * @param {string} value
 * @returns {string}
 */
function comparable(value) {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * target 是否落在 base 内部（含 base 自身）。
 * 先 resolve 再按分隔符比较，避免 `C:\a\bc` 被判定成 `C:\a\b` 的子路径。
 * @param {string} base 围栏根
 * @param {string} target 待检查的路径
 * @returns {boolean}
 */
export function isInside(base, target) {
  const b = comparable(base)
  const t = comparable(target)
  if (t === b) return true
  const normalized = b.endsWith(sep) ? b : b + sep
  return t.startsWith(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
}

/**
 * 把一个已经通过形状校验的会话 id 拼进根目录，并再次确认没有越界。
 * 两道检查里任何一道失败都返回 null，调用方必须把 null 当成「拒绝」。
 * @param {string} root 会话存储根（<DSH_HOME>/sessions）
 * @param {string} projectDir 一级项目目录名
 * @param {string} sid 会话 id
 * @returns {string | null}
 */
export function sessionDirUnder(root, projectDir, sid) {
  if (!isSafeSessionId(sid)) return null
  if (typeof projectDir !== 'string' || projectDir === '' || isAbsolute(projectDir)) return null
  if (projectDir.includes('/') || projectDir.includes('\\') || projectDir === '.' || projectDir === '..') return null
  const dir = resolve(root, projectDir, sid)
  return isInside(root, dir) ? dir : null
}
