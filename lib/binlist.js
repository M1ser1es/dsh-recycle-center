/**
 * Windows 回收站枚举结果的纯函数匹配器。
 *
 * PowerShell 的 `bin-list` 返回 { name, location, path, isFolder, size, hasRestore, deleted, physical }。
 * 这里只做字符串/路径比较，不碰文件；index.js 用它在恢复前和删除后统一核对。
 */
import { basename, dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { isSafeSessionId } from './safety.js'

function comparable(value) {
  const text = String(value === undefined || value === null ? '' : value)
  if (text === '') return ''
  const resolved = resolve(text)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * 按当前 restore op 的规则找一条回收站条目：
 *   1. 名称相同且原位置相同（精确匹配）；
 *   2. 没有精确匹配时，如果同名条目只有一条，就接受它（和 PowerShell restore 的 fallback 一致）。
 *
 * 注意：精确匹配存在多条时返回第一条（与现有 restore 的“命中就 break”一致），但会带上 exactCount，
 * 调用方可以决定是否视为歧义。
 *
 * @param {Array<Record<string, any>>} items bin-list 返回的条目
 * @param {string} targetPath 期望恢复/核对的原路径
 * @param {string} [expectedLocation] 父目录的长路径（可选，默认取 dirname(targetPath)）
 * @returns {{ status: 'exact' | 'name-only' | 'ambiguous' | 'none', item: Record<string, any> | null, exactCount: number, nameCount: number }}
 */
export function matchBinItem(items, targetPath, expectedLocation) {
  const target = String(targetPath || '')
  if (target === '') {
    return { status: 'none', item: null, exactCount: 0, nameCount: 0 }
  }
  const name = basename(target).toLowerCase()
  const location = comparable(expectedLocation === undefined ? dirname(target) : expectedLocation)
  const list = Array.isArray(items) ? items : []

  let exact = null
  let exactCount = 0
  let nameCount = 0
  let single = null
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    if (String(item.name || '').toLowerCase() !== name) continue
    nameCount += 1
    single = item
    if (comparable(item.location) === location) {
      exactCount += 1
      if (exact === null) exact = item
    }
  }

  if (exact !== null) return { status: 'exact', item: exact, exactCount, nameCount }
  if (nameCount === 1) return { status: 'name-only', item: single, exactCount: 0, nameCount: 1 }
  if (nameCount > 1) return { status: 'ambiguous', item: null, exactCount: 0, nameCount }
  return { status: 'none', item: null, exactCount: 0, nameCount: 0 }
}

/**
 * 恢复前检查一条回收站条目：是否存在、是否找到、是否有“还原”动作。
 * @param {{ item: Record<string, any> | null, status: string }} match
 * @returns {string | null} 不满足时返回原因
 */
export function restoreBlockReason(match) {
  if (match === null || match === undefined || match.status === 'none') return '回收站里找不到这个条目（可能已被清空或手动还原）'
  if (match.status === 'ambiguous') return '回收站里有多份同名条目，无法确定是哪一份'
  if (!match.item || match.item.hasRestore !== true) return '回收站条目上没有找到「还原」动作，请手动在资源管理器里还原'
  return null
}

/**
 * 判断一个 bin-list 条目是不是某个 DSH 项目下的会话目录。
 * 会话目录在回收站里的原位置是 <sessionsRoot>/<project>，名称是会话 id。
 * @param {Record<string, any>} item
 * @param {string} sessionsRoot
 * @returns {boolean}
 */
export function isSessionBinItem(item, sessionsRoot) {
  if (item === null || typeof item !== 'object') return false
  if (item.isFolder !== true) return false
  const name = String(item.name || '')
  if (!isSafeSessionId(name)) return false
  const location = comparable(item.location)
  const parent = comparable(dirname(String(item.location || '')))
  if (location === '' || parent !== comparable(sessionsRoot)) return false
  const full = String(item.path || '')
  return full !== '' && comparable(dirname(full)) === location
}

/**
 * 回收站条目的不透明标识（客户端只拿到这个哈希，服务端重新枚举时用 physical 校验）。
 * @param {Record<string, any>} item
 * @returns {string}
 */
export function binItemKey(item) {
  const physical = String((item && item.physical) || '')
  if (physical === '') return ''
  return createHash('sha256').update(physical, 'utf8').digest('hex')
}
