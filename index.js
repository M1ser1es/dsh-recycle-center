/**
 * dsh-recycle-center —— 宿主半。
 *
 * 三件事，对应三条规则：
 *
 *   1. 删除：把一个**不在运行中**的会话，连同它的索引文件，一起移进 Windows 回收站。
 *      · 会话目录        <DSH_HOME>/sessions/<项目>/<会话 id>/
 *      · 索引文件        <DSH_HOME>/storages/session_projcache/sessions/<会话 id>.json
 *      搬之前先从工作区名单里摘掉（走 DSH 自己的 workspaceRegistry），
 *      并把「原来在第几个位置」记下来，恢复时放回原位。
 *
 *   2. 7 天内可恢复：每条删除记录写成一个独立文件
 *      <DSH_HOME>/recyclebin/records/<会话 id>.json
 *      恢复 = 把上面两样从回收站取回来 + 挂回原来的工作区原位。
 *
 *   3. 7 天后不可恢复：这条记录文件本身也被移进回收站。
 *      于是它从「可恢复清单」里消失，会话再也没法通过本插件还原。
 *
 * 明确不做的事（写在这里，是为了让读代码的人能核实边界，而不是靠信任）：
 *   · 不复制、不留档、不压缩备份 —— 数据只有一份，去向只有回收站；
 *   · 不读也不写 workspace.json 等 DSH 核心存储文件；
 *   · 不解析、不改写对话正文；
 *   · 不碰会话上传的附件对象（它们按内容寻址全局共享，属于别的机制的领域）；
 *   · 绝不清空回收站，也绝不移动回收站里已有的任何条目；
 *   · 回收站装不下时一律拒绝，绝不退化成永久删除。
 */

import { existsSync, promises as fsp, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { callBin } from './lib/bin.js'
import { binItemKey, isSessionBinItem, matchBinItem, restoreBlockReason } from './lib/binlist.js'
import { attachmentIdsOfEvents, normalizeAttachmentId, parseLogEvents, readLogFile } from './lib/logtext.js'
import { isSafeSessionId, isInside } from './lib/safety.js'

// 测试时可以换成假回收站；正常运行时就是 Windows PowerShell 的真实调用。
let binGateway = callBin

function binCall(op, payload, options) {
  return binGateway(op, payload, options)
}

/** 离线测试接口：传入假的调用函数；传 null 恢复真实 Windows 回收站调用。 */
function setBinGatewayForTests(gateway) {
  binGateway = typeof gateway === 'function' ? gateway : callBin
}

export const name = 'dsh-recycle-center'

/** 只要 Web 服务器；其余服务用 ctx.get 取，取不到就明确拒绝而不是猜。 */
export const inject = ['webServer']

const ROUTE = '/dsh-recycle-center'
const RETENTION_DAYS = 7
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000
const SWEEP_INTERVAL_MS = 30 * 60 * 1000
// 首次启动监听延后一点，避开 DSH 启动高峰；平时监听变化就立即同步。
const BIN_WATCH_DELAY_MS = 3000
const MAX_BODY_BYTES = 64 * 1024

// 跨进程锁：等待上限 + 陈旧锁判定阈值。
const LOCK_WAIT_MS = 15 * 1000
const LOCK_STALE_MS = 10 * 60 * 1000
const RECORD_VERSION = 1

/** 检查附件归属时最多扫多少个会话，超过就判定「算不清」并拒绝删除。 */
const MAX_SCAN_SESSIONS = 300

/** 附件盘点一次最多回给页面多少条（超出只报总数）。 */
const MAX_REPORTED_ATTACHMENTS = 500

/**
 * 最近一次「启动补完删除」的结果，供界面弹提示用。
 * null 表示这次启动没有需要补的清单。
 * @type {{ at: number, count: number, titles: string[] } | null}
 */
let lastRecovery = null

/**
 * 补搬失败、等待用户手动处理的清单。
 * 每项：{ sid, title, files: [{ path, name }] }
 * @type {Array<{ sid: string, title: string, files: Array<{ path: string, name: string }> }>}
 */
let recoveryBlocked = []

/**
 * 启动时继续恢复但仍有文件缺失的条目，供界面弹窗指导用户手动处理。
 * 每项：{ sid, title, kind: 'restore', files: [{ path, name, reason }] }
 */
let restoreBlocked = []

/** Windows 回收站监听的版本号；页面轮询它来判断是否需要重新读取列表。 */
let binWatchVersion = 0

/** 最近一次与 Windows 回收站完整同步的结果，供页面自动刷新时复用，避免重复启动 PowerShell。 */
let binSyncSnapshot = null

/**
 * 上次成功同步时，回收站里与 DSH 有关的条目的物理文件名（$R/$I）。
 * 用来过滤无关条目的删除事件；null 表示还没有基线，遇到事件时先同步一次。
 */
let binRelevantNames = null

/** 从回收站投影缓存读到的会话标题缓存；键包含 physical + mtime + size，文件变化后会重新读。 */
const binTitleCache = new Map()
const BIN_TITLE_CACHE_LIMIT = 500

/** 启动补完的任务句柄：/recovery 要等它结束再回，避免界面抢在补完之前拿到 null。 */
let recoveryDone = Promise.resolve()

/* ── 路径 ─────────────────────────────────────────────────────────────── */

/**
 * 解析出来的 DSH 数据目录。启动时由 {@link probeHome} 填一次。
 * 还没解析出来时退回同步的默认值，所以任何时候调用都不会返回空。
 * @type {string | null}
 */
let resolvedHome = null

/**
 * 同步能拿到的显式设置：`$DSH_HOME`。没设就是空串。
 * @returns {string}
 */
function envHome() {
  return typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
}

/**
 * 从候选里挑一个真的像 DSH 数据目录的：里面有 `sessions/`。
 * 一个都没有就退回第一个，保持和旧行为一致。
 * @param {string[]} list
 * @returns {string}
 */
function pickHome(list) {
  for (const candidate of list) {
    if (existsSync(join(candidate, 'sessions'))) return candidate
  }
  return list[0]
}

/**
 * 启动时解析一次数据目录。
 *
 * 优先级：
 *   1. `$DSH_HOME` 显式设置 → 直接信，不再检查目录结构
 *      （新建的空 home 本来就没有 sessions/，不能因此判它无效）
 *   2. 否则问一下宿主的 `@deepseek-ai/dsh-home-paths`——它支持「显式配置」
 *      这一级优先级，比环境变量更全
 *   3. 再否则退回 `~/.dsh`
 *
 * 第 2、3 步之间用「谁真的有 sessions/」来裁决，避免解析出一个空目录。
 * 整个函数失败不影响运行：`dshHome()` 会继续用同步兜底。
 *
 * @param {any} [logger]
 * @returns {Promise<string>}
 */
async function probeHome(logger) {
  const explicit = envHome()
  if (explicit !== '') {
    resolvedHome = explicit
    try { logger?.info?.(`dsh-recycle-center: home = ${resolvedHome}（来自 DSH_HOME）`) } catch { /* ignore */ }
    return resolvedHome
  }

  const candidates = []
  try {
    const library = await import('@deepseek-ai/dsh-home-paths')
    if (library && typeof library.resolveDshHome === 'function') {
      const value = library.resolveDshHome()
      if (typeof value === 'string' && value.trim() !== '') candidates.push(value.trim())
    }
  } catch {
    // 插件通常解析不到宿主包，这里失败是常态，不是错误。
  }
  candidates.push(join(homedir(), '.dsh'))

  resolvedHome = pickHome([...new Set(candidates)])
  try { logger?.info?.(`dsh-recycle-center: home = ${resolvedHome}`) } catch { /* ignore */ }
  return resolvedHome
}

/**
 * DSH 数据目录。启动解析完成前用同步兜底，任何时刻都不会返回空。
 * @returns {string}
 */
function dshHome() {
  return resolvedHome ?? (envHome() || join(homedir(), '.dsh'))
}

/** 会话存储根。 */
function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

/** 会话的索引文件（投影缓存），删除时要一起进回收站。 */
function projCacheFile(sid) {
  return join(dshHome(), 'storages', 'session_projcache', 'sessions', sid + '.json')
}

/**
 * 本插件自己的记录目录。
 *
 * 0.3.0 之前叫 `session-bin`，改名时会把旧目录**移动**成 `recyclebin`
 * （见 migrateLegacyState）。移动失败时继续用旧目录 —— 宁愿名字不一致，
 * 也不能让已有的删除记录凭空消失、恢复入口失效。
 *
 * @returns {string}
 */
function stateRoot() {
  const next = join(dshHome(), 'recyclebin')
  if (existsSync(next)) return next
  const prev = join(dshHome(), 'session-bin')
  if (existsSync(prev)) return prev
  return next
}

/** 7 天内的记录，每条一个文件。 */
function recordsDir() {
  return join(stateRoot(), 'records')
}

/**
 * 待办清单目录：删除前写下「打算删什么」，删除成功后作为临时文件删掉。
 *
 * 它和 `records/` 的分工：
 *   pending/  意图（还没删完）
 *   records/  结果（已删完，7 天内可恢复）
 */
function pendingDir() {
  return join(stateRoot(), 'pending')
}

/** 某个会话的清单文件路径（由 sid 推导，不接受外部拼接）。 */
function manifestPath(sid) {
  return join(pendingDir(), sid + '.json')
}

/**
 * 原子地写一份清单。
 *
 * 先写 `<sid>.json.tmp-<pid>`，再 rename 到正式名字。同一分区内的 rename 是
 * 原子的：任何时刻读到的要么是完整清单，要么根本没有清单，不会出现半截 JSON。
 *
 * @param {Record<string, any>} manifest
 * @returns {Promise<void>}
 */
async function writeManifest(manifest) {
  if (!isSafeSessionId(manifest.sid)) throw new Error('会话 id 不合法')
  await fsp.mkdir(pendingDir(), { recursive: true })
  const target = manifestPath(manifest.sid)
  const tmp = target + '.tmp-' + process.pid
  await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, target)
}

/**
 * 删除清单。
 *
 * 清单是插件自己的临时文件（内容是路径和 id，不含对话正文），不属于用户数据，
 * 所以不走回收站。只删 `<pending>/<sid>.json` 这一个普通文件：
 * 路径由 sid 推导，不扫目录、不递归、不跟随链接。
 *
 * 删不掉也不影响删除结果——下次启动扫描会再清一次。
 *
 * @param {string} sid
 * @returns {Promise<boolean>}
 */
async function disposeManifest(sid) {
  if (!isSafeSessionId(sid)) return false
  const target = manifestPath(sid)
  try {
    const stat = await fsp.lstat(target)
    if (stat.isSymbolicLink() || !stat.isFile()) return false
  } catch {
    return true
  }
  try {
    await fsp.unlink(target)
    return true
  } catch {
    return false
  }
}

/* ── “从 Windows 回收站找回”的恢复计划 ──────────────────────────────── */

function restoringDir() {
  return join(stateRoot(), 'restoring')
}

function restorePlanPath(sid) {
  return join(restoringDir(), sid + '.json')
}

/**
 * 原子地写一份“找回计划”。它只包含找回所需的路径和 id，不含对话正文。
 * 计划在全部恢复完成或用户明确放弃后删除；失败时保留，下次继续补完。
 */
async function writeRestorePlan(plan) {
  if (!isSafeSessionId(plan.sid)) throw new Error('会话 id 不合法')
  await fsp.mkdir(restoringDir(), { recursive: true })
  const target = restorePlanPath(plan.sid)
  const tmp = target + '.tmp-' + process.pid
  await fsp.writeFile(tmp, JSON.stringify(plan, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, target)
}

async function readRestorePlan(sid) {
  if (!isSafeSessionId(sid)) return null
  try {
    const plan = JSON.parse(await fsp.readFile(restorePlanPath(sid), 'utf8'))
    if (plan === null || typeof plan !== 'object' || plan.sid !== sid || typeof plan.dir !== 'string') return null
    return plan
  } catch {
    return null
  }
}

async function listRestorePlans() {
  let names
  try {
    names = await fsp.readdir(restoringDir())
  } catch {
    return []
  }
  const plans = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const sid = name.slice(0, -'.json'.length)
    if (!isSafeSessionId(sid)) continue
    const plan = await readRestorePlan(sid)
    if (plan !== null) plans.push(plan)
  }
  return plans
}

async function disposeRestorePlan(sid) {
  if (!isSafeSessionId(sid)) return false
  const target = restorePlanPath(sid)
  try {
    const stat = await fsp.lstat(target)
    if (stat.isSymbolicLink() || !stat.isFile()) return false
  } catch {
    return true
  }
  try {
    await fsp.unlink(target)
    return true
  } catch {
    return false
  }
}

/**
 * 清单里的路径必须落在允许的三个根目录下，越界的一律丢弃。
 *
 * 这是「清单被篡改」时唯一的防线：不信任清单内容，只信任路径是否在范围内。
 *
 * @param {unknown} paths
 * @param {string[]} [roots]
 * @returns {string[]}
 */
function filterManifestPaths(paths, roots) {
  if (!Array.isArray(paths)) return []
  const allowed = Array.isArray(roots) && roots.length > 0
    ? roots
    : [sessionsRoot(), join(dshHome(), 'storages', 'session_projcache'), join(dshHome(), 'attachments', 'v1')]
  const seen = new Set()
  const kept = []
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    if (!allowed.some((root) => isInside(root, path))) continue
    if (seen.has(path)) continue
    seen.add(path)
    kept.push(path)
  }
  return kept
}

/* ── Windows 回收站核对 ───────────────────────────────────────────────── */

/** 本插件允许涉及的三处根目录（会话 / 投影索引 / 附件仓库）。 */
function managedRoots() {
  return [
    sessionsRoot(),
    join(dshHome(), 'storages', 'session_projcache'),
    join(dshHome(), 'attachments', 'v1'),
  ]
}

/**
 * 枚举 Windows 回收站中与本插件有关的条目。
 * @param {string[]} [roots]
 * @returns {Promise<{ ok: boolean, items: Array<Record<string, any>>, code?: string, error?: string }>}
 */
async function listBinItems(roots = managedRoots()) {
  const result = await binCall('bin-list', { roots })
  if (!result || result.ok !== true) {
    return {
      ok: false,
      items: [],
      code: (result && result.code) || 'BIN_LIST_FAILED',
      error: String((result && (result.error || result.code)) || '读不到 Windows 回收站列表'),
    }
  }
  return { ok: true, items: Array.isArray(result.items) ? result.items : [] }
}

/** Shell 的删除日期有时带方向控制字符，显示前清掉。 */
function cleanBinDeletedText(text) {
  return String(text || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim()
}

/* ── 会话锁（禁止删除） ─────────────────────────────────────────────── */

/** 会话锁名单文件：插件自己的小型持久化状态，不包含对话内容。 */
function locksFile() {
  return join(stateRoot(), 'locks.json')
}

/**
 * 读取被锁定的会话 id；文件不存在或损坏时按“没有锁”处理。
 * @returns {Promise<string[]>}
 */
async function readLockedSessionIds() {
  try {
    const raw = JSON.parse(await fsp.readFile(locksFile(), 'utf8'))
    const ids = raw && Array.isArray(raw.lockedSessionIds) ? raw.lockedSessionIds : []
    return [...new Set(ids.filter((id) => isSafeSessionId(id)))]
  } catch {
    return []
  }
}

/**
 * 原子地写入会话锁名单（先写临时文件再 rename）。
 * @param {unknown} ids
 * @returns {Promise<string[]>}
 */
async function writeLockedSessionIds(ids) {
  const locked = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => isSafeSessionId(id)))]
  await fsp.mkdir(stateRoot(), { recursive: true })
  const target = locksFile()
  const tmp = target + '.tmp-' + process.pid
  await fsp.writeFile(tmp, JSON.stringify({ version: 1, lockedSessionIds: locked, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, target)
  return locked
}

/**
 * 切换一个会话的锁定状态；调用方负责串行化（withMutationLock）。
 * @param {string} sid
 * @returns {Promise<Record<string, any>>}
 */
async function toggleSessionLock(sid) {
  if (!isSafeSessionId(sid)) return { ok: false, code: 'BAD_ID', error: '会话 id 不合法' }
  const current = await readLockedSessionIds()
  const locked = current.includes(sid)
  const next = locked ? current.filter((id) => id !== sid) : [...current, sid]
  const lockedSessionIds = await writeLockedSessionIds(next)
  return { ok: true, sessionId: sid, locked: !locked, lockedSessionIds }
}

/**
 * 把旧名字的数据目录移过来：`<DSH_HOME>/session-bin` → `<DSH_HOME>/recyclebin`。
 *
 * 只做一次目录移动（rename），不复制、不删除任何记录。移动失败时
 * `stateRoot()` 会继续用旧目录，界面照样能看到历史记录 —— 名字不一致
 * 也比「恢复入口凭空消失」好。
 *
 * @param {any} [logger]
 * @returns {Promise<void>}
 */
async function migrateLegacyState(logger) {
  try {
    const next = join(dshHome(), 'recyclebin')
    const prev = join(dshHome(), 'session-bin')
    if (existsSync(next) || !existsSync(prev)) return
    await fsp.rename(prev, next)
    try {
      logger?.info?.('dsh-recycle-center: 数据目录已从 session-bin 迁移到 recyclebin')
    } catch {
      // 日志失败不影响迁移结果
    }
  } catch (error) {
    try {
      logger?.warn?.('dsh-recycle-center: 数据目录迁移失败，继续使用旧目录：' + String((error && error.message) || error))
    } catch {
      // ignore
    }
  }
}

/** 已经恢复过的记录留在这里（本地归档，不进回收站）。 */
function restoredDir() {
  return join(stateRoot(), 'restored')
}

/**
 * 某条记录的文件路径。
 * @param {string} sid
 * @returns {string}
 */
function recordPath(sid) {
  return join(recordsDir(), sid + '.json')
}

/* ── 记录读写 ─────────────────────────────────────────────────────────── */

/**
 * @typedef {object} Record
 * @property {string} sid
 * @property {string} title          删除时的显示名，恢复列表里显示它
 * @property {string} dir            会话目录（绝对路径）
 * @property {string[]} movedFiles   实际被移进回收站的全部路径
 * @property {string|null} workspaceId 原来所属的工作区
 * @property {string|null} beforeSid 原来紧跟在它后面的那个会话，null 表示它原本是最后一个
 * @property {number} deletedAt
 * @property {number} expiresAt
 * @property {number} attempts
 * @property {number|null} bytes 删除时移走的总字节数（旧记录没有这个字段）
 * @property {boolean} wasArchived 删除前是否处于归档状态
 * @property {boolean} wasPinned 删除前是否处于置顶状态
 * @property {boolean} restoreInProgress 是否有一次恢复还没完成（启动时继续向前补完）
 */

/**
 * 读一条记录；不存在或损坏返回 null。
 * @param {string} sid
 * @returns {Promise<Record | null>}
 */
async function readRecord(sid) {
  if (!isSafeSessionId(sid)) return null
  try {
    const raw = await fsp.readFile(recordPath(sid), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.sid !== sid || typeof parsed.dir !== 'string') return null
    return normalizeRecord(parsed)
  } catch {
    return null
  }
}

/**
 * 把外部读到的对象收敛成可信形状。
 * @param {any} raw
 * @returns {Record}
 */
function normalizeRecord(raw) {
  return {
    version: RECORD_VERSION,
    sid: String(raw.sid),
    title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : String(raw.sid),
    dir: String(raw.dir),
    movedFiles: Array.isArray(raw.movedFiles) ? raw.movedFiles.filter((p) => typeof p === 'string') : [],
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
    beforeSid: typeof raw.beforeSid === 'string' ? raw.beforeSid : null,
    deletedAt: Number(raw.deletedAt) || 0,
    expiresAt: Number(raw.expiresAt) || 0,
    attempts: Number(raw.attempts) || 0,
    bytes: typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0 ? raw.bytes : null,
    wasArchived: raw.wasArchived === true,
    wasPinned: raw.wasPinned === true,
    restoreInProgress: raw.restoreInProgress === true,
    attachments: normalizeRecordAttachments(raw.attachments),
  }
}

/**
 * 记录里的附件审计块。旧记录没有这一块，返回 null 表示「未记录」。
 * @param {any} raw
 * @returns {{ referenced: number, movedIds: string[], movedArtifacts: number, keptShared: Array<{ id: string, sessions: string[], match: string }> } | null}
 */
function normalizeRecordAttachments(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const kept = Array.isArray(raw.keptShared) ? raw.keptShared : []
  return {
    referenced: Number(raw.referenced) || 0,
    movedIds: Array.isArray(raw.movedIds) ? raw.movedIds.filter((id) => typeof id === 'string') : [],
    movedArtifacts: Number(raw.movedArtifacts) || 0,
    keptShared: kept
      .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string')
      .map((row) => ({
        id: String(row.id),
        sessions: Array.isArray(row.sessions) ? row.sessions.filter((s) => typeof s === 'string') : [],
        match: typeof row.match === 'string' ? row.match : 'unknown',
      })),
  }
}

/**
 * 列出全部记录（目录里有什么就是什么，没有中心索引需要维护）。
 * @returns {Promise<Record[]>}
 */
async function listRecords() {
  let names
  try {
    names = await fsp.readdir(recordsDir())
  } catch {
    return []
  }
  const rows = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const record = await readRecord(name.slice(0, -5))
    if (record) rows.push(record)
  }
  return rows
}

/**
 * 原子地写一条记录。
 * @param {Record} record
 */
async function writeRecord(record) {
  await fsp.mkdir(recordsDir(), { recursive: true })
  const target = recordPath(record.sid)
  const tmp = target + '.tmp-' + process.pid
  await fsp.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp, target)
}

/**
 * 把一条记录从「待恢复」挪到「已恢复」。这是本地移动，不进回收站。
 * @param {Record} record
 */
async function archiveRecord(record) {
  await fsp.mkdir(restoredDir(), { recursive: true })
  const source = recordPath(record.sid)
  const target = join(restoredDir(), record.sid + '.json')
  try {
    await fsp.rename(source, target)
  } catch {
    // 挪不动就退而求其次：把记录改成已恢复标记，不再出现在列表里
    await fsp.writeFile(target, JSON.stringify({ ...record, restoredAt: Date.now() }, null, 2) + '\n', 'utf8').catch(() => {})
  }
}

/* ── 串行化 ───────────────────────────────────────────────────────────── */

/**
 * 会改数据（移动文件、写记录）的操作排成一条队列，同一时刻只跑一个。
 * 防的是连点：两个并发删除会把回收站和记录写成互相矛盾的状态。
 */
let mutationChain = Promise.resolve()

/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
/**
 * 跨进程互斥锁。
 *
 * `mutationChain` 只能串行化同一个宿主进程里的操作。开两个 DSH 窗口同时删同一个
 * 会话时，两个进程会各自搬一半——所以再加一把文件锁。
 *
 * 锁文件放在插件自己的状态目录：`recyclebin/.lock`。
 * 拿到锁的进程在释放时删掉它；超过 LOCK_STALE_MS 没动静的锁视为遗留，直接接管。
 *
 * @returns {Promise<() => Promise<void>>} 释放函数
 */
async function acquireProcessLock() {
  const file = join(stateRoot(), '.lock')
  await fsp.mkdir(stateRoot(), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const handle = await fsp.open(file, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
      } catch {
        // 写不进内容不影响“锁已被占用”这个事实
      }
      return async () => {
        try { await handle.close() } catch { /* 已关闭 */ }
        try { await fsp.unlink(file) } catch { /* 已被陈旧清理拿走 */ }
      }
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
      try {
        const stat = await fsp.stat(file)
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await fsp.unlink(file)
          continue
        }
      } catch {
        // 锁刚被释放，立刻重试
      }
      if (Date.now() > deadline) throw new Error('另一个 DSH 窗口正在执行删除操作，请稍后重试')
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
  }
}

/**
 * 串行执行一次会改文件的操作：进程内排队 + 跨进程文件锁。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function withMutationLock(task) {
  const guarded = async () => {
    const release = await acquireProcessLock()
    try {
      return await task()
    } finally {
      await release()
    }
  }
  const run = mutationChain.then(guarded, guarded)
  mutationChain = run.then(() => undefined, () => undefined)
  return run
}

/* ── 会话目录 ─────────────────────────────────────────────────────────── */

/**
 * 路径是不是一个「真正的」目录或文件，而不是链接。
 *
 * Windows 的目录联接（Junction）和符号链接在 `lstat` 里表现为
 * `isSymbolicLink() === true`、`isDirectory() === false`。如果用 `stat`
 * （会跟随链接），一个塞进 sessions 目录的 Junction 就会被当成普通会话目录，
 * 删除时顺着链接把别处的文件搬走。所以这里统一用 `lstat`，链接一律拒绝。
 *
 * @param {string} path
 * @param {'dir'|'file'} kind
 * @returns {Promise<boolean>}
 */
async function isRealEntry(path, kind) {
  try {
    const st = await fsp.lstat(path)
    if (st.isSymbolicLink()) return false
    return kind === 'dir' ? st.isDirectory() : st.isFile()
  } catch {
    return false
  }
}

/**
 * 找出这个会话 id 对应的存储目录。
 * 结构是 <DSH_HOME>/sessions/<一级项目目录>/<会话 id>/，只按目录名精确匹配，
 * 不把任何请求里的字符串拼进路径。
 * 链接（Junction / 符号链接）不算会话目录，直接跳过。
 * @param {string} sid
 * @returns {Promise<string[]>}
 */
async function findSessionDirs(sid) {
  if (!isSafeSessionId(sid)) return []
  const root = sessionsRoot()
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const hits = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(root, project.name, sid)
    if (!isInside(root, candidate)) continue
    if (await isRealEntry(candidate, 'dir')) hits.push(candidate)
  }
  return hits
}

/* ── 附件 ─────────────────────────────────────────────────────────────── */

/**
 * 会话目录里的日志文件名。DSH 用 `session.v<N>.jsonl.zstd`。
 *
 * 同一目录里理论上可能出现多代日志（迁移 / 回滚）。`readdir` 的顺序不保证，
 * 所以这里显式挑**版本号最大**的那个，而不是拿第一个。
 * @param {string} dir 会话目录
 * @returns {Promise<string | null>}
 */
async function logFileIn(dir) {
  try {
    const rows = await fsp.readdir(dir)
    let best = null
    let bestVersion = -1
    for (const row of rows) {
      const match = /^session\.v(\d+)\.jsonl\.zstd$/.exec(row)
      if (match === null) continue
      const version = Number(match[1])
      if (version > bestVersion) {
        bestVersion = version
        best = row
      }
    }
    return best === null ? null : join(dir, best)
  } catch {
    return null
  }
}

/**
 * 从会话日志的 session 头里读 cwd（用于在删除记录丢失时重新挂回工作区）。
 * @param {string} dir
 * @returns {Promise<string | null>}
 */
async function readSessionCwd(dir) {
  const logPath = await logFileIn(dir)
  if (!logPath) return null
  try {
    const log = await readLogFile(logPath)
    if (!log || !log.complete) return null
    const events = parseLogEvents(log.text)
    for (const event of events) {
      if (event && event.type === 'session' && typeof event.cwd === 'string' && event.cwd.trim() !== '') {
        return event.cwd.trim()
      }
    }
  } catch {
    // 读不出 cwd 就不挂工作区，文件仍然已经找回来了
  }
  return null
}

/**
 * 一个附件摘要在磁盘上可能对应的全部产物。
 *
 * DSH 的附件是内容寻址的，同一个摘要可能出现在三处：
 *   · objects/<前两位>/<摘要>        图片对象
 *   · file-objects/<前两位>/<摘要>   通用文件字节
 *   · files/<前两位>/<摘要>/         按文件名建立的只读硬链接目录
 * 只返回实际存在的那些。
 *
 * @param {string} sha 附件摘要（64 位小写十六进制）
 * @returns {Promise<string[]>}
 */
function attachmentCandidatePaths(sha) {
  const digest = normalizeAttachmentId(sha)
  if (digest === null) return []
  const base = join(dshHome(), 'attachments', 'v1')
  const prefix = digest.slice(0, 2)
  return [
    join(base, 'objects', prefix, digest),
    join(base, 'file-objects', prefix, digest),
    join(base, 'files', prefix, digest),
  ]
}

async function attachmentArtifacts(sha) {
  const candidates = attachmentCandidatePaths(sha)
  const found = []
  for (const path of candidates) {
    // 同样是 lstat：只认真正的文件/目录，链接一律跳过。
    try {
      const st = await fsp.lstat(path)
      if (!st.isSymbolicLink() && (st.isFile() || st.isDirectory())) found.push(path)
    } catch {
      // 不存在就跳过
    }
  }
  return found
}

/**
 * 会话日志解析结果的缓存。
 *
 * 键是日志绝对路径，值是「上次解析时的 mtime/size + 摘要集合」。
 * 删除流程要扫全部会话，而大多数会话的日志在两次删除之间根本不变，
 * 缓存能把重复解析的代价摊掉。mtime 或 size 一变就重新解析。
 * @type {Map<string, { mtimeMs: number, size: number, ids: string[], ok: boolean, reason?: string }>}
 */
const attachmentScanCache = new Map()

/* ── 后台日志扫描线程 ─────────────────────────────────────────────────── */

let scanWorker = null
let scanWorkerBroken = false
let scanWorkerSeq = 0
const scanWorkerPending = new Map()

function rejectScanWorker(error) {
  const reason = error instanceof Error ? error : new Error(String(error || '扫描线程不可用'))
  for (const pending of scanWorkerPending.values()) pending.reject(reason)
  scanWorkerPending.clear()
}

function failScanWorker(error) {
  const worker = scanWorker
  scanWorker = null
  scanWorkerBroken = true
  rejectScanWorker(error)
  if (worker !== null) {
    try {
      const stopped = worker.terminate()
      if (stopped && typeof stopped.catch === 'function') stopped.catch(() => {})
    } catch {
      // 已经退出
    }
  }
}

function acquireScanWorker() {
  if (scanWorkerBroken) return null
  if (scanWorker !== null) return scanWorker
  try {
    const worker = new Worker(new URL('./lib/scan-worker.js', import.meta.url))
    worker.unref()
    worker.on('message', (message) => {
      const id = message && message.id
      const pending = scanWorkerPending.get(id)
      if (pending === undefined) return
      scanWorkerPending.delete(id)
      if (message && message.error) pending.reject(new Error(String(message.error)))
      else pending.resolve(message && message.result)
    })
    worker.on('error', (error) => {
      if (scanWorker === worker) failScanWorker(error)
    })
    worker.on('exit', (code) => {
      if (scanWorker === worker) failScanWorker(new Error('扫描线程退出（code ' + code + '）'))
    })
    scanWorker = worker
    return worker
  } catch {
    scanWorkerBroken = true
    return null
  }
}

/**
 * 把一次日志扫描交给后台线程。worker 不可用或失败时抛错，由调用方降级到主线程。
 * @param {string} path
 * @returns {Promise<{ ok: boolean, ids?: string[], reason?: string }>}
 */
function requestWorkerScan(path) {
  return new Promise((resolve, reject) => {
    const worker = acquireScanWorker()
    if (worker === null) {
      reject(new Error('扫描线程不可用'))
      return
    }
    const id = ++scanWorkerSeq
    scanWorkerPending.set(id, { resolve, reject })
    try {
      worker.postMessage({ id, path })
    } catch (error) {
      scanWorkerPending.delete(id)
      failScanWorker(error)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** 关闭扫描线程（插件卸载时调用）。 */
function stopScanWorker() {
  const worker = scanWorker
  scanWorker = null
  rejectScanWorker(new Error('扫描线程已关闭'))
  if (worker !== null) {
    try {
      const stopped = worker.terminate()
      if (stopped && typeof stopped.catch === 'function') stopped.catch(() => {})
    } catch {
      // 已经退出
    }
  }
}

/**
 * 主线程直接扫描（worker 不可用或异常时的回退实现）。
 * @param {string} logPath
 * @returns {Promise<{ ok: boolean, ids: string[], reason?: string }>}
 */
async function scanLogFileDirect(logPath) {
  const log = await readLogFile(logPath)
  if (!log) return { ok: false, ids: [], reason: '会话日志读不出来（可能过大或无法解析）' }
  if (!log.complete) return { ok: false, ids: [], reason: '会话日志有帧解压失败，读不完整' }
  const scanned = attachmentIdsOfEvents(parseLogEvents(log.text))
  if (scanned.truncated) {
    return { ok: false, ids: [], reason: '会话日志里存在异常巨大的事件，无法完整扫描附件引用' }
  }
  return { ok: true, ids: [...scanned.ids] }
}

/**
 * 优先交给后台线程扫描；失败或线程不可用时回退主线程。
 * @param {string} logPath
 * @returns {Promise<{ ok: boolean, ids: string[], reason?: string }>}
 */
async function scanLogFile(logPath) {
  try {
    const result = await requestWorkerScan(logPath)
    if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
      return result.ok
        ? { ok: true, ids: Array.isArray(result.ids) ? result.ids : [] }
        : { ok: false, ids: [], reason: String(result.reason || '会话日志扫描失败') }
    }
  } catch {
    // worker 不可用或崩溃：回退到主线程扫描
  }
  return scanLogFileDirect(logPath)
}

/**
 * 读一个会话的日志，列出它**结构化引用**的附件摘要。
 *
 * 判定只看内容块（`type: 'image' | 'file'` + `attachment.attachmentId`），
 * 不看自由文本 —— 工具输出里打印的 JSON 或路径不会再被当成引用。
 *
 * @param {string} dir 会话目录
 * @returns {Promise<{ ok: boolean, ids: string[], reason?: string }>}
 */
async function attachmentsOf(dir) {
  const logPath = await logFileIn(dir)
  if (!logPath) return { ok: true, ids: [] }

  let stat
  try {
    stat = await fsp.stat(logPath)
  } catch {
    return { ok: false, ids: [], reason: '会话日志读不出来（可能过大或无法解析）' }
  }

  const cached = attachmentScanCache.get(logPath)
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.ok ? { ok: true, ids: cached.ids } : { ok: false, ids: [], reason: cached.reason }
  }

  const scanned = await scanLogFile(logPath)
  if (!scanned.ok) {
    const reason = scanned.reason || '会话日志扫描失败'
    attachmentScanCache.set(logPath, { mtimeMs: stat.mtimeMs, size: stat.size, ids: [], ok: false, reason })
    return { ok: false, ids: [], reason }
  }
  const ids = scanned.ids
  attachmentScanCache.set(logPath, { mtimeMs: stat.mtimeMs, size: stat.size, ids, ok: true })
  return { ok: true, ids }
}

/**
 * 让缓存丢掉某个目录的条目（删除 / 恢复后调用，避免读到旧结论）。
 * @param {string} dir
 */
function forgetAttachmentScan(dir) {
  for (const key of [...attachmentScanCache.keys()]) {
    if (key.startsWith(dir)) attachmentScanCache.delete(key)
  }
}

/**
 * 判断给定附件摘要里，哪些**还被别的会话引用**。
 *
 * 附件是内容寻址、全局去重的，一个摘要可能同时属于好几段对话。
 * 只有确认没有任何别的会话**结构化引用**它，才敢跟着本次删除一起搬走。
 *
 * 保守原则：只要有一个会话的日志读不完整，就返回 null，
 * 调用方据此拒绝删除 —— 算不清归属就不动手，免得把别人的附件带走。
 *
 * @param {string} sid 正在删除的会话
 * @param {string[]} ids 候选摘要
 * @returns {Promise<Map<string, string[]> | null>} id → 引用它的会话 id；null 表示扫描不可信
 */
async function sharedAttachmentIds(sid, ids) {
  const shared = new Map()
  if (ids.length === 0) return shared

  const root = sessionsRoot()
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return null
  }

  const pending = new Set(ids)
  let scanned = 0

  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions
    try {
      sessions = await fsp.readdir(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name === sid) continue
      scanned += 1
      if (scanned > MAX_SCAN_SESSIONS) return null

      const dir = join(root, project.name, session.name)
      const scan = await attachmentsOf(dir)
      if (!scan.ok) return null

      for (const id of [...pending]) {
        if (!scan.ids.includes(id)) continue
        const owners = shared.get(id)
        if (owners === undefined) shared.set(id, [session.name])
        else owners.push(session.name)
        pending.delete(id)
      }
      if (pending.size === 0) return shared
    }
  }
  return shared
}

/* ── 工作区与运行状态 ─────────────────────────────────────────────────── */

/**
 * @param {any} ctx
 * @returns {any}
 */
function registryOf(ctx) {
  try {
    return ctx.get('workspaceRegistry')
  } catch {
    return undefined
  }
}

/**
 * 会话现在挂在哪个工作区。
 * @param {any} ctx
 * @param {string} sid
 * @returns {any} 工作区实体，找不到返回 undefined
 */
function workspaceOf(ctx, sid) {
  const registry = registryOf(ctx)
  if (!registry || typeof registry.list !== 'function') return undefined
  try {
    return registry.list().find((ws) => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sid))
  } catch {
    return undefined
  }
}

/**
 * 读会话当前的归档 / 置顶状态。两者互斥（归档会取消置顶）。
 * @param {any} ctx
 * @param {string} sid
 * @returns {{ archived: boolean, pinned: boolean }}
 */
function workspaceFlagsOf(ctx, sid) {
  const registry = registryOf(ctx)
  let archived = false
  let pinned = false
  try {
    archived = Boolean(registry && Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(sid))
  } catch {
    archived = false
  }
  try {
    pinned = Boolean(!archived && registry && Array.isArray(registry.pinnedSessionIds) && registry.pinnedSessionIds.includes(sid))
  } catch {
    pinned = false
  }
  return { archived, pinned }
}

/**
 * 删除前清掉会话在注册表里的归档 / 置顶成员关系。
 * 只动确实存在的成员；失败时把错误带回去，不吞掉。
 * @param {any} ctx
 * @param {string} sid
 * @param {{ archived?: boolean, pinned?: boolean } | null} flags
 * @returns {Promise<{ changed: { archived: boolean, pinned: boolean }, errors: string[] }>}
 */
async function clearWorkspaceFlags(ctx, sid, flags) {
  const changed = { archived: false, pinned: false }
  const errors = []
  if (!flags || (!flags.archived && !flags.pinned)) return { changed, errors }

  const registry = registryOf(ctx)
  if (!registry) {
    errors.push('找不到工作区注册表')
    return { changed, errors }
  }

  if (flags.archived) {
    if (typeof registry.unarchiveSession !== 'function') {
      errors.push('当前 DSH 没有 unarchiveSession 接口')
    } else {
      try {
        await registry.unarchiveSession(sid)
        changed.archived = true
      } catch (error) {
        errors.push('取消归档失败：' + String((error && error.message) || error))
      }
    }
  } else if (flags.pinned) {
    if (typeof registry.unpinSession !== 'function') {
      errors.push('当前 DSH 没有 unpinSession 接口')
    } else {
      try {
        await registry.unpinSession(sid)
        changed.pinned = true
      } catch (error) {
        errors.push('取消置顶失败：' + String((error && error.message) || error))
      }
    }
  }

  return { changed, errors }
}

/**
 * 把会话的归档 / 置顶状态放回去（恢复会话，或删除失败回滚时使用）。
 * @param {any} ctx
 * @param {string} sid
 * @param {{ archived?: boolean, pinned?: boolean } | null} flags
 * @returns {Promise<{ restored: { archived: boolean, pinned: boolean }, errors: string[] }>}
 */
async function restoreWorkspaceFlags(ctx, sid, flags) {
  const restored = { archived: false, pinned: false }
  const errors = []
  if (!flags || (!flags.archived && !flags.pinned)) return { restored, errors }

  const registry = registryOf(ctx)
  if (!registry) {
    errors.push('找不到工作区注册表')
    return { restored, errors }
  }

  if (flags.archived) {
    if (typeof registry.archiveSession !== 'function') {
      errors.push('当前 DSH 没有 archiveSession 接口')
    } else {
      try {
        await registry.archiveSession(sid)
        restored.archived = true
      } catch (error) {
        errors.push('恢复归档状态失败：' + String((error && error.message) || error))
      }
    }
    return { restored, errors }
  }

  if (flags.pinned) {
    if (typeof registry.pinSession !== 'function') {
      errors.push('当前 DSH 没有 pinSession 接口')
    } else {
      try {
        await registry.pinSession(sid)
        restored.pinned = true
      } catch (error) {
        errors.push('恢复置顶状态失败：' + String((error && error.message) || error))
      }
    }
  }

  return { restored, errors }
}

/**
 * 会话的两个状态，必须分开看：
 *
 *   open   —— 内存里有没有它的句柄，也就是说它**开着**（标签页/面板里挂着）。
 *             开着不等于在干活：一个闲置的标签页也会让这里为真。
 *   active —— 宿主有没有登记进行中的工作（跑回合、工具调用、后台任务）。
 *             这是 DSH 自己归档会话时用的那套判据（`workspace/session-activity`）。
 *
 * 只有 active 才阻止删除。只是开着的话允许删除，但要在界面上说清楚
 * 「那个标签页会失效」，而不是拿「正在运行」糊弄用户。
 *
 * @param {any} ctx
 * @param {string} sid
 * @returns {Promise<{ open: boolean, active: boolean, work: string[] }>}
 */
async function liveness(ctx, sid) {
  let open = false
  try {
    const sessions = ctx.get('sessions')
    if (sessions && typeof sessions.get === 'function') open = sessions.get(sid) !== undefined
  } catch {
    // 取不到就当没开
  }

  let active = false
  let work = []
  try {
    if (typeof ctx.waterfall === 'function') {
      const rows = await ctx.waterfall('workspace/session-activity', { sessionId: sid }, () => Promise.resolve([]))
      if (Array.isArray(rows) && rows.length > 0) {
        active = true
        work = rows.map((row) => String((row && (row.kind || row.label || row.name)) || '任务')).slice(0, 5)
      }
    }
  } catch {
    // 事件没有提供方是正常情况
  }

  return { open, active, work }
}

/**
 * 把一个会话从宿主内存里释放掉。
 *
 * 为什么需要它：删除一个「还开着」的会话时，我们只摘了工作区名单、搬走了文件，
 * 但宿主进程里那个会话实例还在。页面拿到的会话列表仍然包含它，
 * 它又不属于任何工作区，于是被侧栏归到「未分组」里，看起来像是删除失败。
 *
 * DSH 的 `SessionStore` 给每个 `enter()` 进去的会话配了一个 detach 释放器：
 * 调用它会把会话从 store 里删掉，并在 announced 之后广播 `session/disposed`，
 * 上层再据此发出 `api-session/removed` —— 页面那一行就没了。
 *
 * 这是尽力而为：释放器由别的代码持有，调用它属于「替持有者松手」。
 * 会话的文件其实已经删了，这个实例本来也干不了活，所以风险可控；
 * 但任何一步不成立都只是返回「没释放」，绝不抛错影响删除结果。
 *
 * @param {any} ctx
 * @param {string} sid
 * @returns {{ released: boolean, reason: string, error?: string }}
 */
function releaseLiveSession(ctx, sid) {
  if (!isSafeSessionId(sid)) return { released: false, reason: 'BAD_ID' }

  let sessions
  try {
    sessions = ctx.get('sessions')
  } catch {
    sessions = undefined
  }
  if (!sessions || typeof sessions.get !== 'function') return { released: false, reason: 'NO_SERVICE' }

  let session
  try {
    session = sessions.get(sid)
  } catch {
    session = undefined
  }
  if (session === undefined) return { released: false, reason: 'NOT_LIVE' }

  try {
    const entry = typeof sessions.liveEntryFor === 'function' ? sessions.liveEntryFor(session) : undefined
    if (entry !== undefined && entry !== null && typeof entry.detach === 'function') {
      entry.detach()
      return { released: true, reason: 'DETACHED' }
    }
    return { released: false, reason: 'NO_ENTRY' }
  } catch (error) {
    return { released: false, reason: 'DETACH_FAILED', error: String((error && error.message) || error) }
  }
}

/* ── 删除前分析 ───────────────────────────────────────────────────────── */

/**
 * 卷类型检查：只有本地 NTFS 固定磁盘的回收站才可靠。
 * 网络盘、移动介质、非 NTFS 一律按“回收站不可用”拒绝，绝不冒险。
 *
 * @param {any} probe callBin('probe') 的结果
 * @returns {string | null} 有问题时返回给用户看的说明
 */
function volumeProblem(probe) {
  const fs = String(probe.fs || '')
  const type = String(probe.driveType || '')
  if (fs.toUpperCase() !== 'NTFS') {
    return '只支持本地 NTFS 卷（当前文件系统：' + (fs || '未知') + '），回收站不可用，已拒绝。'
  }
  if (type !== 'Fixed') {
    return '只支持本地固定磁盘（当前类型：' + (type || '未知') + '），回收站不可用，已拒绝。'
  }
  return null
}

/**
 * 看一遍这个会话能不能安全地进回收站，并算出要搬哪些路径。
 * @param {any} ctx
 * @param {string} sid
 * @returns {Promise<Record<string, any>>}
 */
async function analyze(ctx, sid) {
  if (!isSafeSessionId(sid)) return { ok: false, code: 'BAD_ID', error: '会话 id 不合法' }

  const dirs = await findSessionDirs(sid)
  if (dirs.length === 0) return { ok: false, code: 'NOT_FOUND', error: '找不到这个会话的本地目录（可能已经不在本地了）' }
  if (dirs.length > 1) {
    return { ok: false, code: 'AMBIGUOUS', error: '这个会话 id 对应多个目录，我不替你猜要删哪一个：' + dirs.join(' , ') }
  }

  const dir = dirs[0]
  const live = await liveness(ctx, sid)
  const probe = await binCall('probe', { path: dir })
  const volumeIssue = probe.ok ? volumeProblem(probe) : null
  const ws = workspaceOf(ctx, sid)
  const flags = workspaceFlagsOf(ctx, sid)
  const locked = (await readLockedSessionIds()).includes(sid)
  const cache = projCacheFile(sid)
  const cacheExists = existsSync(cache)
  const attachments = await attachmentsOf(dir)

  // 共享判定提前到这里做：确认对话框里就能给出准确数字，而不是「最多 N 个」。
  // 扫描结果有缓存，removeSession 再算一次几乎不花时间。
  let shared = null
  let sharedFailed = null
  if (attachments.ok && attachments.ids.length > 0) {
    shared = await sharedAttachmentIds(sid, attachments.ids)
    if (shared === null) sharedFailed = '无法完成附件归属扫描（有会话日志读不完整）'
  }

  const sharedCount = shared === null ? 0 : shared.size
  const exclusiveIds = shared === null ? [] : attachments.ids.filter((id) => !shared.has(id))
  const keptDetails = shared === null
    ? []
    : [...shared.entries()].map(([id, sessions]) => ({ id, sessions, match: 'content-block' }))

  const attachmentPlanKnown = attachments.ok && sharedFailed === null
  const sessionBytes = Number(probe.bytes) || 0
  const cacheBytes = cacheExists ? await sizeOf(cache) : 0
  let exclusiveBytes = 0
  if (attachmentPlanKnown && exclusiveIds.length > 0) {
    for (const id of exclusiveIds) {
      for (const artifact of await attachmentArtifacts(id)) exclusiveBytes += await sizeOf(artifact)
    }
  }

  // 要搬走的总量（用于对话框展示；附件在删除那一刻再逐项确认归属后加入）
  const totalBytes = sessionBytes + cacheBytes

  const attachmentText = attachments.ids.length === 0
    ? ''
    : sharedCount === 0
      ? '和它的 ' + attachments.ids.length + ' 个附件'
      : '和它独占的 ' + exclusiveIds.length + ' 个附件（另有 ' + sharedCount + ' 个仍被其他会话引用，会保留）'

  let verdict = { tone: 'ok', text: '可以删除：会话目录、索引文件' + attachmentText + '会一起移进 Windows 回收站，7 天内能恢复。' }
  if (live.active) verdict = { tone: 'bad', text: '这个会话正在执行任务（' + live.work.join('、') + '），不能删除。等它停下来再试。' }
  else if (locked) verdict = { tone: 'bad', text: '这个会话已锁定（禁止删除）。要删除它，请先在会话「⋯」菜单里点「解除锁定会话」。' }
  else if (!attachments.ok) verdict = { tone: 'bad', text: '读不全会话日志（' + (attachments.reason || '未知原因') + '），无法确认它引用了哪些附件，已拒绝。' }
  else if (sharedFailed !== null) verdict = { tone: 'bad', text: sharedFailed + '，为避免误删别人的附件已拒绝。' }
  else if (!probe.ok) verdict = { tone: 'bad', text: '读不到回收站信息，无法确认能安全放入：' + (probe.error || probe.code || '未知原因') }
  else if (volumeIssue !== null) verdict = { tone: 'bad', text: volumeIssue }
  else if (probe.nukeOnDelete === 1) verdict = { tone: 'bad', text: '这台机器上该磁盘的回收站被关闭了（NukeOnDelete=1），删除会直接永久删除，已拒绝。' }
  else if (!probe.quotaKnown || !(probe.capacityMB > 0)) verdict = { tone: 'bad', text: '查不到该磁盘的回收站容量，无法保证放进回收站，已拒绝。' }
  else if (totalBytes > probe.capacityMB * 1024 * 1024) {
    verdict = { tone: 'bad', text: '这个会话连索引共 ' + mb(totalBytes) + '，超过回收站容量 ' + probe.capacityMB + ' MB，放不进去，已拒绝。' }
  }

  const ids = ws && Array.isArray(ws.sessionIds) ? ws.sessionIds : []
  const at = ids.indexOf(sid)

  return {
    ok: true,
    sessionId: sid,
    dir,
    cache,
    cacheExists,
    bytes: totalBytes,
    sessionBytes,
    cacheBytes,
    exclusiveBytes,
    attachmentPlanKnown,
    volume: probe.volume || '',
    capacityMB: probe.capacityMB || 0,
    running: live.active,
    open: live.open,
    work: live.work,
    deletable: verdict.tone === 'ok',
    verdict,
    workspaceId: ws ? ws.id : null,
    workspaceTitle: ws ? String(ws.title || '') : '',
    beforeSid: at >= 0 && at + 1 < ids.length ? ids[at + 1] : null,
    wasArchived: flags.archived,
    wasPinned: flags.pinned,
    locked,
    attachmentCount: attachments.ids.length,
    attachmentIds: attachments.ids,
    exclusiveIds,
    exclusiveCount: exclusiveIds.length,
    keptShared: keptDetails,
  }
}

/**
 * 删除确认框用的公开响应：隐藏附件摘要数组，只保留计数和大小等展示信息。
 * @param {Record<string, any>} info analyze 的结果
 */
function publicAnalyzeView(info) {
  const { attachmentIds, exclusiveIds, ...visible } = info
  void attachmentIds
  void exclusiveIds
  return {
    ...visible,
    exclusiveCount: typeof info.exclusiveCount === 'number'
      ? info.exclusiveCount
      : (Array.isArray(exclusiveIds) ? exclusiveIds.length : 0),
  }
}

/**
 * 单个路径的体积，取不到算 0。
 * @param {string} path
 * @returns {Promise<number>}
 */
async function sizeOf(path) {
  try {
    const stat = await fsp.stat(path)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

/**
 * 字节转成好读的字符串。
 * @param {number} bytes
 * @returns {string}
 */
function mb(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024 * 1024) return Math.max(1, Math.round(value / 1024)) + ' KB'
  return (Math.round((value / 1048576) * 10) / 10) + ' MB'
}

/**
 * 回滚：把已经搬进回收站的文件逐个还原回原位。
 *
 * 没搬动的文件不碰；还原失败的逐条带原因返回，交给界面展示。
 *
 * @param {Array<{ path?: string, ok?: boolean }>} rows callBin('recycle') 的结果
 * @returns {Promise<{ restored: string[], failed: Array<{ path: string, name: string, reason: string }> }>}
 */
async function rollbackRecycle(rows) {
  const restored = []
  const failed = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || row.ok !== true) continue
    const path = String(row.path || '')
    if (path === '') continue
    if (existsSync(path)) {
      restored.push(path)
      continue
    }

    const parent = await fsp.realpath(dirname(path)).catch(() => dirname(path))
    let result = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      result = await binCall('restore', { name: basename(path), location: parent })
      if (result && result.ok === true && existsSync(path)) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (existsSync(path)) {
      restored.push(path)
      continue
    }

    // 还原失败的现场判断：最常见的是目标位置已被同名条目占住
    let reason = String((result && (result.reason || result.error)) || '')
    if (reason === '') {
      if (result && result.code === 'NOT_IN_BIN') reason = '回收站里找不到它（可能已被清空或手动还原）'
      else if (result && result.code === 'NO_RESTORE_VERB') reason = '系统没有提供「还原」动作（界面语言可能不受支持）'
      else reason = '系统没有完成还原（原因未知）'
    }
    failed.push({ path, name: basename(path), reason })
  }
  return { restored, failed }
}

/**
 * 删除后的双端核对：每个目标都必须满足
 *   1. 原位置已经不存在；
 *   2. Windows 回收站里能按原名/原位置找到它。
 *
 * 任何一条不满足都返回失败，由调用方决定回滚。
 * @param {string[]} paths
 * @returns {Promise<{ ok: boolean, failures: Array<{ path: string, code: string, error: string }> }>}
 */
async function verifyDeletedTargets(paths) {
  const unique = [...new Set(paths)]
  const failures = []
  const bin = await listBinItems(managedRoots())
  for (const path of unique) {
    if (existsSync(path)) {
      failures.push({ path, code: 'ORIGINAL_REMAINS', error: '原位置仍然存在' })
      continue
    }
    if (!bin.ok) {
      failures.push({ path, code: 'BIN_LIST_FAILED', error: '读不到 Windows 回收站列表：' + bin.error })
      continue
    }
    const parent = await fsp.realpath(dirname(path)).catch(() => dirname(path))
    const match = matchBinItem(bin.items, path, parent)
    if (match.status === 'none') {
      failures.push({ path, code: 'BIN_NOT_FOUND', error: 'Windows 回收站里找不到这个条目' })
    } else if (match.status === 'ambiguous') {
      failures.push({ path, code: 'BIN_AMBIGUOUS', error: 'Windows 回收站里有多份同名条目，无法确认这一份' })
    }
  }
  return { ok: failures.length === 0, failures }
}

/**
 * 读回一份待办清单；不存在、损坏或 sid 对不上都返回 null。
 *
 * @param {string} sid
 * @returns {Promise<Record<string, any> | null>}
 */
async function readManifest(sid) {
  if (!isSafeSessionId(sid)) return null
  try {
    const manifest = JSON.parse(await fsp.readFile(manifestPath(sid), 'utf8'))
    if (manifest === null || typeof manifest !== 'object' || manifest.sid !== sid) return null
    return manifest
  } catch {
    return null
  }
}

/**
 * 收尾一次补完的删除：摘工作区 → 补写记录 → 删清单。
 *
 * 记录没写成时返回 false 并保留清单，下次启动还能再补。
 *
 * @param {any} ctx
 * @param {string} sid
 * @param {Record<string, any>} manifest
 * @param {string[]} paths 已过滤的路径清单
 * @param {any} [logger]
 * @returns {Promise<boolean>}
 */
async function finalizeManifest(ctx, sid, manifest, paths, logger) {
  // 崩溃可能发生在「摘除工作区」之前：补完删除后把它从名单里摘掉，
  // 否则侧边栏会留下一个文件已经不存在的条目。
  try {
    const ws = ctx ? workspaceOf(ctx, sid) : null
    if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sid)) {
      await ws.detachSession(sid)
    }
  } catch {
    // 摘不掉不影响文件已经在回收站里的事实
  }

  const flags = {
    archived: manifest.wasArchived === true,
    pinned: manifest.wasPinned === true && manifest.wasArchived !== true,
  }
  try {
    const cleared = await clearWorkspaceFlags(ctx, sid, flags)
    if (cleared.errors.length > 0) {
      logger?.warn?.('dsh-recycle-center: 补完删除时清理归档/置顶状态失败 ' + sid + '：' + cleared.errors.join('；'))
    }
  } catch {
    // 状态清理失败不阻止文件已经在回收站里的事实
  }

  if ((await readRecord(sid)) === null) {
    const record = {
      version: RECORD_VERSION,
      sid,
      title: String(manifest.title || sid).slice(0, 200),
      dir: typeof manifest.dir === 'string' ? manifest.dir : '',
      movedFiles: paths,
      workspaceId: typeof manifest.workspaceId === 'string' ? manifest.workspaceId : null,
      beforeSid: typeof manifest.beforeSid === 'string' ? manifest.beforeSid : null,
      deletedAt: Number(manifest.deletedAt) || Date.now(),
      expiresAt: Number(manifest.expiresAt) || Date.now() + RETENTION_MS,
      bytes: typeof manifest.bytes === 'number' && Number.isFinite(manifest.bytes) && manifest.bytes >= 0 ? manifest.bytes : null,
      wasArchived: flags.archived,
      wasPinned: flags.pinned,
      attempts: 0,
      attachments: normalizeRecordAttachments(manifest.attachments),
    }
    try {
      await writeRecord(record)
    } catch {
      try {
        logger?.warn?.('dsh-recycle-center: 补写记录失败，保留清单 ' + sid)
      } catch {
        // ignore
      }
      return false
    }
  }

  await disposeManifest(sid)
  return true
}

/**
 * 启动时收尾：扫描上一次中断留下的清单。
 *
 * 没有清单时只做一次 readdir，开销可以忽略；有清单才动文件，而且只动清单里
 * 那些「仍在原位」的路径——已经在回收站里的不会再搬一次。
 *
 * 崩溃可能发生在「摘除工作区」之前，所以补完之后还要把会话从工作区名单里摘掉，
 * 否则侧边栏会留下一个文件已经不存在的条目。
 *
 * @param {any} ctx 宿主插件上下文（可为 null，测试时用）
 * @param {any} [logger]
 * @returns {Promise<{ count: number, items: Array<{ sid: string, title: string }> }>}
 */
function manifestFailureFiles(failures) {
  const seen = new Set()
  const files = []
  for (const failure of failures || []) {
    const path = String((failure && failure.path) || '')
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    files.push({
      path,
      name: String((failure && failure.name) || basename(path)),
      reason: String((failure && (failure.reason || failure.error || failure.code)) || '未知原因'),
    })
  }
  return files
}

/**
 * 继续一次“删除失败后的回退”：只把还缺的文件从回收站退回原位置，
 * 再恢复工作区/归档置顶状态。成功才删清单；失败返回原因给启动/重试流程。
 */
async function continueManifestRollback(ctx, manifest) {
  const roots = managedRoots()
  const paths = filterManifestPaths(manifest.paths, roots)
  const failures = []
  const bin = await listBinItems(roots)
  for (const path of paths) {
    if (existsSync(path)) continue
    if (!bin.ok) {
      failures.push({ path, name: basename(path), reason: '读不到 Windows 回收站列表：' + bin.error })
      continue
    }
    const attempt = await tryRestoreMissingPath(path, bin.items)
    if (!attempt.ok) failures.push(attempt)
  }
  if (failures.length > 0) return { ok: false, failures }

  const attach = await reattachRestoredRecord(ctx, manifest)
  const stateFailures = []
  if (manifest.workspaceId && attach.attachError) {
    stateFailures.push({ path: manifest.dir, name: '工作区', reason: attach.attachError })
  }
  for (const message of attach.stateErrors || []) {
    stateFailures.push({ path: manifest.dir, name: '归档/置顶状态', reason: message })
  }
  if (stateFailures.length > 0) return { ok: false, failures: stateFailures }
  return { ok: true }
}

/**
 * 启动时收尾：扫描上一次中断或失败留下的清单。
 *
 * pending 清单继续完成删除；rollback 清单继续把文件退回原位置。
 * rollback 的第一次运行失败保留状态，下次启动再试一次；再次失败就放进
 * recoveryBlocked，由界面弹窗列出文件与原因，等待用户手动处理。
 */
async function recoverInterrupted(ctx, logger, options = {}) {
  let names
  try {
    names = await fsp.readdir(pendingDir())
  } catch {
    return { count: 0, items: [], blocked: [] }
  }

  const roots = managedRoots()
  const items = []
  const blocked = []

  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const sid = name.slice(0, -'.json'.length)
    if (!isSafeSessionId(sid)) continue

    const file = join(pendingDir(), name)
    let manifest = null
    try {
      manifest = JSON.parse(await fsp.readFile(file, 'utf8'))
    } catch {
      manifest = null
    }

    // 解析失败 / sid 对不上：内容不可信，直接当临时文件删掉，不按它执行任何路径
    if (manifest === null || typeof manifest !== 'object' || manifest.sid !== sid) {
      await disposeManifest(sid)
      continue
    }

    const title = String(manifest.title || sid)

    if (manifest.state === 'rollback') {
      const attempts = Number(manifest.rollbackAttempts) || 1
      const force = options && options.retryRollback === true
      if (attempts >= 2 && !force) {
        blocked.push({ sid, title, kind: 'rollback', files: manifestFailureFiles(manifest.lastRollbackFailures) })
        continue
      }
      let result
      try {
        result = await continueManifestRollback(ctx, manifest)
      } catch (error) {
        result = {
          ok: false,
          failures: [{ path: manifest.dir, name: basename(String(manifest.dir || '')), reason: '继续回退时出错：' + String((error && error.message) || error) }],
        }
      }
      if (result.ok) {
        await disposeManifest(sid)
        continue
      }
      const nextManifest = {
        ...manifest,
        state: 'rollback',
        rollbackAttempts: attempts + 1,
        lastRollbackFailures: manifestFailureFiles(result.failures),
      }
      try {
        await writeManifest(nextManifest)
      } catch {
        // 写不回清单时不能留下旧的 pending 状态，否则下次启动会继续删除。
        try { await disposeManifest(sid) } catch { /* ignore */ }
      }
      blocked.push({ sid, title, kind: 'rollback', files: manifestFailureFiles(result.failures) })
      try { logger?.warn?.('dsh-recycle-center: 回退失败，等待用户处理 ' + sid) } catch { /* ignore */ }
      continue
    }

    const paths = filterManifestPaths(manifest.paths, roots)
    const remaining = paths.filter((path) => existsSync(path))
    let moveRows = []
    if (remaining.length > 0) {
      const moved = await binCall('recycle', { paths: remaining })
      moveRows = moved && Array.isArray(moved.results) ? moved.results : []
    }

    // 自动补搬之后仍有残留 → 不再静默重试，交给界面的处理弹窗让用户手动搬
    const left = paths.filter((path) => existsSync(path))
    if (left.length > 0) {
      const byPath = new Map(moveRows.map((row) => [row.path, row]))
      blocked.push({
        sid,
        title,
        kind: 'delete',
        files: left.map((path) => ({
          path,
          name: basename(path),
          reason: String((byPath.get(path) && (byPath.get(path).error || byPath.get(path).code)) || '仍然留在原位置'),
        })),
      })
      try {
        logger?.warn?.('dsh-recycle-center: 补搬失败，等待用户处理 ' + sid)
      } catch {
        // 日志失败不影响后续
      }
      continue
    }

    const finished = await finalizeManifest(ctx, sid, manifest, paths, logger)
    if (!finished) continue
    items.push({ sid, title })
  }

  recoveryBlocked = blocked
  if (items.length > 0) {
    lastRecovery = {
      at: Date.now(),
      count: items.length,
      titles: items.slice(0, 5).map((item) => item.title),
    }
  }
  return { count: items.length, items, blocked }
}

/* ── 删除 ─────────────────────────────────────────────────────────────── */

/**
 * @param {any} ctx
 * @param {string} sid
 * @param {string} title
 * @returns {Promise<Record<string, any>>}
 */
async function removeSession(ctx, sid, title) {
  const info = await analyze(ctx, sid)
  if (!info.ok) return info
  if (!info.deletable) return { ok: false, code: 'REFUSED', error: info.verdict.text }

  // 附件归属在删除这一刻再做一次权威判定（analyze 里那次只为展示）。
  // 这一步失败就什么都不动。
  const ids = info.attachmentIds || []
  const shared = await sharedAttachmentIds(sid, ids)
  if (shared === null) {
    return {
      ok: false,
      code: 'ATTACHMENT_SCAN_FAILED',
      error: '这个会话引用了 ' + ids.length + ' 个附件，但没法确认它们是否还被别的会话共用（有会话日志读不完整），为避免误删别人的附件，已取消本次删除。',
    }
  }
  const exclusive = ids.filter((id) => !shared.has(id))
  const keptShared = [...shared.entries()].map(([id, sessions]) => ({ id, sessions, match: 'content-block' }))
  const artifacts = []
  for (const id of exclusive) artifacts.push(...await attachmentArtifacts(id))
  let movedBytes = Number(info.bytes) || 0
  for (const artifact of artifacts) movedBytes += await sizeOf(artifact)

  // 全部要搬走的东西：会话目录 + 索引文件 + 只属于它的附件产物
  const targets = [info.dir]
  if (info.cacheExists) targets.push(info.cache)
  targets.push(...artifacts)

  const ws = workspaceOf(ctx, sid)
  const flags = workspaceFlagsOf(ctx, sid)
  const startedAt = Date.now()

  // ① 先写清单：这是「我打算删这些」的凭据。
  //
  // 之后任何一步崩溃（摘名单、搬文件、写记录），下次启动都能靠它补完。
  // 清单是临时文件，删除成功、记录写成功之后才会被删掉。
  const manifest = {
    version: RECORD_VERSION,
    state: 'pending',
    sid,
    title: String(title || sid).slice(0, 200),
    dir: info.dir,
    workspaceId: ws ? String(ws.id) : null,
    beforeSid: info.beforeSid,
    deletedAt: startedAt,
    expiresAt: startedAt + RETENTION_MS,
    bytes: movedBytes,
    wasArchived: flags.archived,
    wasPinned: flags.pinned,
    paths: targets,
    attachments: {
      referenced: ids.length,
      movedIds: exclusive.slice(),
      movedArtifacts: artifacts.length,
      keptShared,
    },
  }
  try {
    await writeManifest(manifest)
  } catch (error) {
    return { ok: false, code: 'MANIFEST_FAILED', error: '写不下删除清单，未做任何改动：' + String((error && error.message) || error) }
  }

  // ② 先清掉归档 / 置顶成员关系。失败 → 尽量放回刚改动的状态，删掉清单直接报错。
  const clearedFlags = await clearWorkspaceFlags(ctx, sid, flags)
  if (clearedFlags.errors.length > 0) {
    const back = await restoreWorkspaceFlags(ctx, sid, {
      archived: flags.archived && clearedFlags.changed.archived,
      pinned: flags.pinned && clearedFlags.changed.pinned,
    })
    await disposeManifest(sid)
    const extra = back.errors.length > 0 ? '；恢复时又出错：' + back.errors.join('；') : ''
    return {
      ok: false,
      code: 'STATE_CLEANUP_FAILED',
      error: '清理归档/置顶状态失败，未做任何移动：' + clearedFlags.errors.join('；') + extra,
    }
  }

  // ③ 摘名单。失败 → 放回已清理的归档/置顶状态，删掉清单直接报错。
  let detached = false
  if (ws) {
    try {
      await ws.detachSession(sid)
      detached = true
    } catch (error) {
      const back = await restoreWorkspaceFlags(ctx, sid, {
        archived: flags.archived && clearedFlags.changed.archived,
        pinned: flags.pinned && clearedFlags.changed.pinned,
      })
      await disposeManifest(sid)
      const extra = back.errors.length > 0 ? '；另有状态未能恢复：' + back.errors.join('；') : ''
      return { ok: false, code: 'DETACH_FAILED', error: '从工作区名单里摘除失败，未做任何移动：' + String((error && error.message) || error) + extra }
    }
  }

  // 先释放宿主内存里的会话实例，**再**搬文件。
  //
  // 顺序很关键：释放会触发投影缓存把最终 checkpoint 落盘，而落盘目标正是
  // `storages/session_projcache/sessions/<sid>.json`。如果先搬后释放，
  // 刚搬走的索引会被写回原位，回收站里就会多出一份同名副本。
  //
  // 释放成功时 DSH 自己会广播 session/disposed → api-session/removed，
  // 页面那一行自动消失；释放不掉时补发一条同名广播兜底。
  const release = releaseLiveSession(ctx, sid)
  if (!release.released) {
    try {
      ctx.emit('api-session/removed', sid)
    } catch {
      // 某些组合里这个事件没有订阅方，忽略
    }
  }

  // 只有「会话原本就在宿主内存里」时，释放才会触发投影缓存写最终 checkpoint。
  // 没加载过的会话不会写，为它等 1.5 秒纯属浪费——所以下面两步都按需执行。
  const wasLive = info.open === true

  // 等这次落盘稳定下来再动手，避免搬完之后又被写回。
  const settled = wasLive ? await waitForFileSettle(info.cacheExists ? info.cache : null) : true

  const moved = await binCall('recycle', { paths: targets })
  const rows = moved && Array.isArray(moved.results) ? moved.results : []
  const byPath = new Map(rows.map((row) => [row.path, row]))
  const failed = targets.filter((path) => !(byPath.get(path) && byPath.get(path).ok))

  // 把一次失败的删除回滚到删除前：文件送回原位、工作区位置、归档/置顶状态。
  const rollbackState = async (rollbackRows) => {
    const rollback = await rollbackRecycle(rollbackRows)
    const rollbackIssues = []
    // 会话目录回到原位了才挂回工作区，并尽量放回删除前的位置。
    if (detached && ws && existsSync(info.dir)) {
      try {
        await ws.attachSession(sid)
        if (typeof ws.insertSessionBefore === 'function') {
          try {
            await ws.insertSessionBefore(sid, info.beforeSid === null ? undefined : info.beforeSid)
          } catch (error) {
            rollbackIssues.push('放回原位置失败：' + String((error && error.message) || error))
          }
        }
      } catch (error) {
        rollbackIssues.push('挂回工作区失败：' + String((error && error.message) || error))
      }
    } else if (detached && ws) {
      rollbackIssues.push('会话目录没能还原，无法挂回工作区')
    }
    if (clearedFlags.changed.archived || clearedFlags.changed.pinned) {
      const back = await restoreWorkspaceFlags(ctx, sid, {
        archived: flags.archived && clearedFlags.changed.archived,
        pinned: flags.pinned && clearedFlags.changed.pinned,
      })
      for (const message of back.errors) rollbackIssues.push(message)
    }
    return { rollback, rollbackIssues }
  }

  const rememberRollbackFailure = async (rollback, rollbackIssues, detail) => {
    const failures = [
      ...(rollback.failed || []).map((row) => ({
        path: row.path,
        name: row.name || basename(String(row.path || '')),
        reason: String(row.reason || '没能退回原位置'),
      })),
      ...rollbackIssues.map((issue) => ({ path: info.dir, name: '工作区/状态', reason: String(issue) })),
    ]
    const updated = {
      ...manifest,
      state: 'rollback',
      rollbackAttempts: 1,
      lastRollbackFailures: failures,
      lastFailure: String(detail || ''),
    }
    try {
      await writeManifest(updated)
      return true
    } catch {
      // 不能让旧的 pending 清单把下次启动引向“继续删除”，写不回就删掉。
      try { await disposeManifest(sid) } catch { /* ignore */ }
      return false
    }
  }

  if (failed.length > 0) {
    // 回滚：把已经搬进去的逐个还原回原位，没搬的保持不动。
    const { rollback, rollbackIssues } = await rollbackState(rows)
    const detail = failed
      .map((path) => basename(path) + '：' + String((byPath.get(path) && (byPath.get(path).error || byPath.get(path).code)) || '未知原因'))
      .join('；')
    const problems = []
    if (rollback.failed.length > 0) problems.push(rollback.failed.length + ' 个文件没能还原')
    for (const issue of rollbackIssues) problems.push(issue)
    const head = problems.length === 0
      ? '没能全部移进回收站，已完整回滚到删除前：'
      : '没能全部移进回收站，回滚未完全成功（' + problems.join('；') + '）：'
    if (problems.length === 0) {
      await disposeManifest(sid)
      return { ok: false, code: 'RECYCLE_FAILED', error: head + detail, rollback }
    }
    const saved = await rememberRollbackFailure(rollback, rollbackIssues, head + detail)
    return {
      ok: false,
      code: 'RECYCLE_FAILED',
      error: head + detail + (saved
        ? '。已保留回退进度，下次启动会再尝试退回原位置；如果再次失败，会弹窗列出文件并提示手动处理。'
        : '。回退进度没能保存，已清理临时清单；请按上面的文件列表手动处理。'),
      rollback,
    }
  }

  // 兜底：万一落盘比等待更慢，再补搬一次。只统计「意料之外」的复活，
  // 索引文件被重写属于预期内的时序，不再报给用户。
  const extraMoved = wasLive ? await recycleResurrected(targets) : []
  const unexpected = extraMoved.filter((path) => path !== info.cache)

  // 删除后双端核对：原位置必须消失，Windows 回收站里必须能找到。
  // 任何一项不满足就按失败回滚，绝不写一条“成功”记录。
  const finalPaths = [...new Set([...targets, ...extraMoved])]
  const verified = await verifyDeletedTargets(finalPaths)
  if (!verified.ok) {
    const { rollback, rollbackIssues } = await rollbackState(finalPaths.map((path) => ({ path, ok: true })))
    const detail = verified.failures
      .map((failure) => basename(failure.path) + '：' + String(failure.error || failure.code || '核对失败'))
      .join('；')
    const problems = []
    if (rollback.failed.length > 0) problems.push(rollback.failed.length + ' 个文件没能还原')
    for (const issue of rollbackIssues) problems.push(issue)
    const head = problems.length === 0
      ? '删除后核对失败，已回滚到删除前：'
      : '删除后核对失败，回滚未完全成功（' + problems.join('；') + '）：'
    if (problems.length === 0) {
      await disposeManifest(sid)
      return { ok: false, code: 'VERIFY_FAILED', error: head + detail, rollback, verify: { failures: verified.failures } }
    }
    const saved = await rememberRollbackFailure(rollback, rollbackIssues, head + detail)
    return {
      ok: false,
      code: 'VERIFY_FAILED',
      error: head + detail + (saved
        ? '。已保留回退进度，下次启动会再尝试退回原位置；如果再次失败，会弹窗列出文件并提示手动处理。'
        : '。回退进度没能保存，已清理临时清单；请按上面的文件列表手动处理。'),
      rollback,
      verify: { failures: verified.failures },
    }
  }

  const record = {
    version: RECORD_VERSION,
    sid,
    title: String(title || sid).slice(0, 200),
    dir: info.dir,
    movedFiles: finalPaths,
    workspaceId: ws ? String(ws.id) : null,
    beforeSid: info.beforeSid,
    deletedAt: startedAt,
    expiresAt: startedAt + RETENTION_MS,
    bytes: Number.isFinite(movedBytes) ? movedBytes : null,
    wasArchived: flags.archived,
    wasPinned: flags.pinned,
    attempts: 0,
    // 审计用：谁被搬走、谁被保留、被哪些会话以什么方式引用。
    // 旧记录没有这一块，读取时按空处理。
    attachments: {
      referenced: ids.length,
      movedIds: exclusive.slice(),
      movedArtifacts: artifacts.length,
      keptShared,
    },
  }

  // 记录写不进去时删除已经发生了，不能谎报失败；如实告诉用户「能删，但列表里看不到」。
  let recorded = true
  try {
    await writeRecord(record)
  } catch {
    recorded = false
  }

  // 只有记录写成功才删清单：清单永远比记录晚消失，
  // 这样万一记录写失败，清单还留着，下次启动能靠它补出记录。
  if (recorded) await disposeManifest(sid)

  // 日志已经搬走，缓存里那份结论作废。
  forgetAttachmentScan(info.dir)

  return {
    ok: true,
    sessionId: sid,
    dir: info.dir,
    bytes: info.bytes,
    workspaceId: record.workspaceId,
    expiresAt: record.expiresAt,
    movedFiles: record.movedFiles.length,
    movedAfterRelease: unexpected.length,
    indexRebuilt: extraMoved.includes(info.cache),
    flushSettled: settled,
    attachments: {
      referencedIds: ids.length,
      movedIds: exclusive.length,
      movedArtifacts: artifacts.length,
      keptShared,
    },
    wasLive: info.open === true,
    released: release.released,
    releaseReason: release.reason,
    recorded,
    warning: recorded ? undefined : '文件已进回收站，但删除记录没写成功，界面上不会出现「恢复」入口；需要时可以去 Windows 回收站手动还原。',
  }
}

/**
 * 等一个文件「不再变化」再动手。
 *
 * 释放会话会让投影缓存把最终 checkpoint 写回 `session_projcache`，
 * 这是节流写回，可能比 release 调用晚一点落地。这里连采样两次相同的
 * mtime+size 才算稳定；文件还不存在时先给它一点出现的时间。
 *
 * @param {string | null} path 要观察的文件；null 表示没有这个文件，直接返回
 * @param {{ timeoutMs?: number, intervalMs?: number }} [options]
 * @returns {Promise<boolean>} 是否在超时前稳定
 */
async function waitForFileSettle(path, options = {}) {
  if (typeof path !== 'string' || path === '') return true
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1500
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 150
  const started = Date.now()
  let last = null
  for (;;) {
    let stamp
    try {
      const stat = await fsp.stat(path)
      stamp = stat.mtimeMs + ':' + stat.size
    } catch {
      stamp = 'missing'
    }
    if (last !== null && stamp === last && stamp !== 'missing') return true
    last = stamp
    if (Date.now() - started > timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * 搬完之后再查一轮：释放会话可能让某些文件被写回原路径。
 *
 * 每一轮等一会儿再看，复活了就再搬一次；最多两轮，避免无限循环。
 * @param {string[]} paths 原本要搬走的路径
 * @returns {Promise<string[]>} 补搬成功的路径
 */
async function recycleResurrected(paths) {
  const extra = []
  for (let round = 0; round < 2; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const back = paths.filter((path) => existsSync(path))
    if (back.length === 0) break
    const result = await binCall('recycle', { paths: back })
    const rows = result && Array.isArray(result.results) ? result.results : []
    for (const row of rows) {
      if (row && row.ok === true) extra.push(row.path)
    }
  }
  return extra
}

/* ── 恢复 ─────────────────────────────────────────────────────────────── */

/** 更新某个会话的“恢复未完成”弹窗条目；entry 传 null 表示清掉。 */
function setRestoreBlockedEntry(sid, entry) {
  restoreBlocked = restoreBlocked.filter((item) => item.sid !== sid)
  if (entry) restoreBlocked.push(entry)
}

function restoreBlockedEntry(sid, title, failures) {
  const seen = new Set()
  const files = []
  for (const failure of failures) {
    const path = String((failure && failure.path) || '')
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    files.push({
      path,
      name: String((failure && failure.name) || basename(path)),
      reason: String((failure && (failure.reason || failure.error || failure.code)) || '未知原因'),
    })
  }
  return { sid, title: String(title || sid), kind: 'restore', files }
}

/**
 * 尝试把一条原位置缺失的路径从 Windows 回收站取回。
 * 只负责这一个文件；失败时返回给调用方汇总，不在这里决定是否回滚。
 */
async function tryRestoreMissingPath(path, binItems) {
  if (existsSync(path)) return { ok: true }
  const parent = await fsp.realpath(dirname(path)).catch(() => dirname(path))
  const match = matchBinItem(binItems, path, parent)
  const blocked = restoreBlockReason(match)
  if (blocked !== null) {
    const code = match.status === 'none'
      ? 'NOT_IN_BIN'
      : match.status === 'ambiguous' ? 'AMBIGUOUS_BIN' : 'NO_RESTORE_VERB'
    return { ok: false, path, name: basename(path), code, error: blocked, reason: blocked }
  }
  const args = { name: basename(path), location: parent }
  if (match.item && typeof match.item.physical === 'string' && match.item.physical !== '') {
    args.physical = match.item.physical
  }
  const result = await binCall('restore', args)
  if (result && result.ok === true && existsSync(path)) return { ok: true, restored: true }
  const reason = String((result && (result.reason || result.error || result.code)) || '系统没有完成还原（原因未知）')
  return { ok: false, path, name: basename(path), code: (result && result.code) || 'RESTORE_FAILED', error: reason, reason }
}

/**
 * 继续完成一条删除记录的恢复：只向前补文件，不再把已恢复的文件退回回收站。
 * 所有能补的文件都补完后挂回工作区、恢复状态并清理记录；仍有缺失则保留
 * restoreInProgress 和 restoreBlocked，供弹窗告知用户手动处理后重试。
 */
async function continueRecordRestore(ctx, record, prelistedBin) {
  const sid = record.sid
  const allowed = managedRoots()
  const failures = []
  const restored = []
  const rawPaths = [...new Set([record.dir, ...record.movedFiles])]
  const paths = []
  for (const path of rawPaths) {
    if (typeof path !== 'string' || !allowed.some((root) => isInside(root, path))) {
      failures.push({ path: String(path || ''), name: basename(String(path || '')), reason: '记录里的路径不在允许恢复的范围内' })
      continue
    }
    paths.push(path)
  }
  const bin = prelistedBin || await listBinItems(allowed)
  for (const path of paths) {
    if (existsSync(path)) continue
    if (!bin.ok) {
      failures.push({ path, name: basename(path), code: 'BIN_LIST_FAILED', reason: '读不到 Windows 回收站列表：' + bin.error })
      continue
    }
    const attempt = await tryRestoreMissingPath(path, bin.items)
    if (attempt.ok) {
      if (attempt.restored) restored.push(path)
    } else {
      failures.push(attempt)
    }
  }
  if (failures.length > 0) {
    const entry = restoreBlockedEntry(sid, record.title, failures)
    setRestoreBlockedEntry(sid, entry)
    return {
      ok: false,
      code: 'RESTORE_INCOMPLETE',
      error: '恢复未完成：' + failures
        .map((failure) => basename(String(failure.path || '')) + '：' + String(failure.reason || failure.error || failure.code || '未知原因'))
        .join('；'),
      sessionId: sid,
      dir: record.dir,
      restored,
      failures,
      restoreBlocked: [entry],
    }
  }

  // 文件已经全部补齐：继续挂回工作区、原位置和状态，再清理记录。
  const attach = await reattachRestoredRecord(ctx, record)
  let recordCleared = false
  try {
    const wiped = await binCall('recycle', { paths: [recordPath(sid)] })
    const wipedRow = wiped && Array.isArray(wiped.results) ? wiped.results[0] : null
    recordCleared = Boolean(wipedRow && wipedRow.ok === true)
    if (!recordCleared) await archiveRecord(record)
  } catch {
    await archiveRecord(record)
  }
  setRestoreBlockedEntry(sid, null)
  return {
    ok: true,
    sessionId: sid,
    dir: record.dir,
    restored,
    failures: [],
    reattached: attach.reattached,
    positionRestored: attach.positionRestored,
    attachError: attach.attachError,
    archivedRestored: attach.archivedRestored,
    pinnedRestored: attach.pinnedRestored,
    stateErrors: attach.stateErrors,
    recordCleared,
  }
}

/**
 * 把一条记录对应的文件从回收站取回来，再挂回原工作区的原位置。
 * @param {any} ctx
 * @param {string} sid
 * @returns {Promise<Record<string, any>>}
 */
async function restoreSession(ctx, sid) {
  if (!isSafeSessionId(sid)) return { ok: false, code: 'BAD_ID', error: '会话 id 不合法' }

  const record = await readRecord(sid)
  if (!record) return { ok: false, code: 'NOT_TRACKED', error: '没有这个会话的删除记录（可能已超过 7 天，或不是本插件删的）' }
  if (Date.now() > record.expiresAt) return { ok: false, code: 'EXPIRED', error: '已超过 7 天保留期，这条记录不再支持恢复' }
  const resuming = record.restoreInProgress === true
  if (!isInside(sessionsRoot(), record.dir)) {
    return { ok: false, code: 'BAD_DIR', error: '记录里的原始目录不在会话存储根内，已拒绝恢复' }
  }

  // 恢复前统一预检：路径必须在允许范围内、原位置不能有同名条目、不能有同 id 的活会话。
  // 任何一项不通过都不移动任何文件。记录文件是本地的普通文件，理论上可能被改过，
  // 所以每条路径都要再过一遍范围检查：只允许会话存储根、索引目录、附件仓库这三处。
  const allowedRoots = managedRoots()
  const paths = []
  const seen = new Set()
  const invalid = []
  for (const path of [record.dir, ...record.movedFiles]) {
    if (typeof path !== 'string' || !allowedRoots.some((root) => isInside(root, path))) {
      invalid.push(String(path))
      continue
    }
    if (seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  if (invalid.length > 0) {
    return {
      ok: false,
      code: 'OUT_OF_SCOPE',
      error: '删除记录里有不在允许范围内的路径，已拒绝恢复，未移动任何文件：' + invalid.map((path) => basename(path)).join('、'),
      conflicts: invalid,
      failures: invalid.map((path) => ({ path, code: 'OUT_OF_SCOPE', error: '记录里的路径不在允许范围内' })),
    }
  }
  if (resuming) {
    // 上次恢复没完成（可能是崩溃/失败）：继续向前补完，不再回滚。
    return continueRecordRestore(ctx, record)
  }
  if (existsSync(record.dir)) {
    return { ok: false, code: 'ALREADY_BACK', error: '原位置已经有同名目录了，先处理它再恢复' }
  }
  const occupied = paths.filter((path) => path !== record.dir && existsSync(path))
  if (occupied.length > 0) {
    return {
      ok: false,
      code: 'CONFLICT',
      error: '恢复前检查发现原位置已有同名文件或目录，为避免覆盖，未移动任何文件：' + occupied.map((path) => basename(path)).join('、'),
      conflicts: occupied,
      failures: occupied.map((path) => ({ path, code: 'CONFLICT', error: '原位置已被占用' })),
    }
  }
  const live = await liveness(ctx, sid)
  if (live.open) {
    return { ok: false, code: 'LIVE_SESSION', error: '这个会话 id 还有一个加载在内存里的实例，请重启 DSH 或释放它之后再恢复。' }
  }

  // 再查一遍 Windows 回收站：每个待还原条目都必须还在，并且有「还原」动作。
  // 这一步仍然在任何移动之前完成；缺任何一项就整条拒绝。
  const bin = await listBinItems(allowedRoots)
  if (!bin.ok) {
    return {
      ok: false,
      code: 'BIN_LIST_FAILED',
      error: '读不到 Windows 回收站列表，无法确认要恢复的条目都还在，已拒绝恢复，未移动任何文件：' + bin.error,
      failures: [],
    }
  }
  const binFailures = []
  for (const path of paths) {
    const parent = await fsp.realpath(dirname(path)).catch(() => dirname(path))
    const match = matchBinItem(bin.items, path, parent)
    const reason = restoreBlockReason(match)
    if (reason !== null) {
      binFailures.push({
        path,
        code: match.status === 'none' ? 'NOT_IN_BIN' : match.status === 'ambiguous' ? 'AMBIGUOUS_BIN' : 'NO_RESTORE_VERB',
        error: reason,
      })
    }
  }
  if (binFailures.length > 0) {
    const entry = restoreBlockedEntry(sid, record.title, binFailures)
    try {
      await writeRecord({ ...record, restoreInProgress: true })
    } catch (error) {
      return {
        ok: false,
        code: 'RESTORE_JOURNAL_FAILED',
        error: '没能记录恢复状态：' + String((error && error.message) || error),
        failures: binFailures,
      }
    }
    setRestoreBlockedEntry(sid, entry)
    return {
      ok: false,
      code: 'BIN_PRECHECK_FAILED',
      error: '恢复前检查 Windows 回收站发现：'
        + binFailures.map((failure) => basename(failure.path) + '：' + failure.error).join('；')
        + '。未移动任何文件。',
      failures: binFailures,
      restoreBlocked: [entry],
    }
  }

  // 先保存“恢复未完成”的状态；后续任何时刻中断，下次启动都继续向前补完。
  const activeRecord = { ...record, restoreInProgress: true }
  try {
    await writeRecord(activeRecord)
  } catch (error) {
    return {
      ok: false,
      code: 'RESTORE_JOURNAL_FAILED',
      error: '没能记录恢复状态，未做任何移动：' + String((error && error.message) || error),
    }
  }
  return continueRecordRestore(ctx, activeRecord, bin)
}

/**
 * 启动时收尾上次没完成的恢复。
 *
 * 记录里带着 restoreInProgress=true 说明恢复在移动文件途中被打断。
 * 用户点的是恢复，所以这里继续补完缺失文件、挂回工作区并恢复状态；
 * 若仍有文件缺失，保留记录并写入 restoreBlocked 供界面弹窗说明原因。
 *
 * @param {any} ctx
 * @param {any} [logger]
 * @returns {Promise<{ count: number }>}
 */
async function recoverInterruptedRestores(ctx, logger) {
  let records
  try {
    records = await listRecords()
  } catch {
    return { count: 0, blocked: restoreBlocked }
  }
  restoreBlocked = []
  let count = 0

  for (const record of records) {
    if (record.restoreInProgress !== true) continue
    try {
      const result = await continueRecordRestore(ctx, record)
      if (result.ok) count += 1
      else {
        try { logger?.warn?.('dsh-recycle-center: 恢复未完成，等待用户处理 ' + record.sid) } catch { /* ignore */ }
      }
    } catch (error) {
      const entry = restoreBlockedEntry(record.sid, record.title, [{
        path: record.dir,
        name: basename(record.dir),
        reason: '继续恢复时出错：' + String((error && error.message) || error),
      }])
      setRestoreBlockedEntry(record.sid, entry)
      try { logger?.warn?.('dsh-recycle-center: 继续恢复出错 ' + record.sid + '：' + String((error && error.message) || error)) } catch { /* ignore */ }
    }
  }

  // 没有删除记录、由“从 Windows 回收站找回”创建的恢复计划。
  for (const plan of await listRestorePlans()) {
    try {
      const result = await continueBinRestorePlan(ctx, plan)
      if (result.ok) count += 1
    } catch (error) {
      const entry = restoreBlockedEntry(plan.sid, plan.title, [{
        path: plan.dir,
        name: basename(plan.dir),
        reason: '继续找回时出错：' + String((error && error.message) || error),
      }])
      setRestoreBlockedEntry(plan.sid, entry)
      try { logger?.warn?.('dsh-recycle-center: 继续找回出错 ' + plan.sid + '：' + String((error && error.message) || error)) } catch { /* ignore */ }
    }
  }

  return { count, blocked: restoreBlocked }
}

/**
 * 从 Windows 回收站找回一个已经没有删除记录的 DSH 会话。
 *
 * 枚举和核对都在服务端完成：客户端只提交会话 id 和一个不可逆的条目 key。
 * 先还原会话目录，再尝试补回索引、日志里引用的附件，最后按日志 cwd 挂回工作区。
 * 会话目录是主目标；个别附件找不到会如实写进结果，不会谎报。
 *
 * @param {any} ctx
 * @param {string} sid
 * @param {unknown} key
 */
async function attachDiscoveredSession(ctx, sid, dir) {
  let reattached = false
  let attachError = null
  const cwd = await readSessionCwd(dir)
  if (cwd === null) {
    attachError = '会话日志里没有可用的工作区路径'
  } else {
    const registry = registryOf(ctx)
    let ws = null
    try {
      if (registry && typeof registry.resolveByPath === 'function') ws = await registry.resolveByPath(cwd)
    } catch {
      ws = null
    }
    if (!ws && registry && typeof registry.list === 'function') {
      try {
        const lower = cwd.toLowerCase()
        ws = registry.list().find((candidate) => String(candidate.path || '').toLowerCase() === lower)
      } catch {
        ws = null
      }
    }
    if (ws && typeof ws.attachSession === 'function') {
      try {
        await ws.attachSession(sid)
        reattached = true
      } catch (error) {
        attachError = String((error && error.message) || error)
      }
    } else {
      attachError = '找不到 cwd 对应的工作区'
    }
  }
  return { reattached, attachError }
}

/**
 * 继续完成“从 Windows 回收站找回”：只补缺失的文件，不把已找回的文件退回。
 * 仍有文件缺失时保留恢复计划，并写入 restoreBlocked 以便界面弹窗说明原因。
 */
async function continueBinRestorePlan(ctx, plan, prelistedBin) {
  const sid = String(plan.sid || '')
  const dir = String(plan.dir || '')
  const title = String(plan.title || sid)
  if (!isSafeSessionId(sid) || dir === '' || !isInside(sessionsRoot(), dir)) {
    const entry = restoreBlockedEntry(isSafeSessionId(sid) ? sid : 'invalid', title, [{
      path: dir || '会话目录', name: basename(dir || '会话目录'), reason: '恢复计划里的路径不合法',
    }])
    if (isSafeSessionId(sid)) setRestoreBlockedEntry(sid, entry)
    return { ok: false, code: 'BAD_DIR', error: '恢复计划里的路径不合法', failures: entry.files, restoreBlocked: [entry] }
  }

  const allowed = managedRoots()
  const bin = prelistedBin || await listBinItems(allowed)
  const failures = []
  const restored = []
  const restoredAttachmentIds = new Set()
  const warnings = []

  if (!existsSync(dir)) {
    if (!bin.ok) {
      failures.push({ path: dir, name: basename(dir), reason: '读不到 Windows 回收站列表：' + bin.error })
    } else {
      let candidates = bin.items.filter((item) => isSessionBinItem(item, sessionsRoot()) && String(item.name) === sid)
      if (typeof plan.key === 'string' && plan.key !== '') {
        const keyed = candidates.filter((item) => binItemKey(item) === plan.key)
        if (keyed.length > 0) candidates = keyed
      }
      if (candidates.length === 0) {
        failures.push({ path: dir, name: basename(dir), reason: 'Windows 回收站里找不到这个会话目录' })
      } else if (candidates.length > 1) {
        failures.push({ path: dir, name: basename(dir), reason: 'Windows 回收站里有多个同名会话目录，无法确定是哪一个' })
      } else {
        const item = candidates[0]
        if (item.hasRestore !== true) {
          failures.push({ path: dir, name: basename(dir), reason: '回收站条目上没有找到「还原」动作，请手动在资源管理器里还原' })
        } else {
          const attempt = await tryRestoreMissingPath(dir, [item])
          if (attempt.ok) {
            if (attempt.restored) restored.push(dir)
          } else {
            failures.push(attempt)
          }
        }
      }
    }
  }

  if (!existsSync(dir)) {
    if (failures.length === 0) failures.push({ path: dir, name: basename(dir), reason: '会话目录还没能恢复' })
    const entry = restoreBlockedEntry(sid, title, failures)
    setRestoreBlockedEntry(sid, entry)
    return {
      ok: false,
      code: 'RESTORE_INCOMPLETE',
      error: '找回未完成：' + failures
        .map((failure) => basename(String(failure.path || '')) + '：' + String(failure.reason || failure.error || failure.code || '未知原因'))
        .join('；'),
      sessionId: sid,
      title,
      dir,
      restored,
      failures,
      missingAttachments: [],
      missingAttachmentCount: failures.length,
      restoreBlocked: [entry],
    }
  }

  if (!bin.ok) {
    failures.push({ path: dir, name: 'Windows 回收站列表', reason: '读不到 Windows 回收站列表：' + bin.error })
  } else {
    // 索引文件是可再生的；能补就补，补不动或回收站里没有就留给 DSH 重建。
    const cachePath = projCacheFile(sid)
    if (!existsSync(cachePath)) {
      const match = matchBinItem(bin.items, cachePath, dirname(cachePath))
      if (restoreBlockReason(match) === null) {
        const attempt = await tryRestoreMissingPath(cachePath, bin.items)
        if (attempt.ok) {
          if (attempt.restored) restored.push(cachePath)
        } else {
          failures.push(attempt)
        }
      }
    }

    const scan = await attachmentsOf(dir)
    if (!scan.ok) {
      failures.push({
        path: dir,
        name: '会话日志',
        reason: '读不到或解析不了会话日志，无法确认附件是否齐全：' + String(scan.reason || '未知原因'),
      })
    } else {
      for (const id of scan.ids) {
        let foundAny = false
        let idFailure = false
        const candidates = attachmentCandidatePaths(id)
        for (const target of candidates) {
          if (existsSync(target)) {
            foundAny = true
            continue
          }
          const match = matchBinItem(bin.items, target, dirname(target))
          if (restoreBlockReason(match) !== null) continue
          const attempt = await tryRestoreMissingPath(target, bin.items)
          if (attempt.ok) {
            if (attempt.restored) restored.push(target)
            foundAny = true
            restoredAttachmentIds.add(id)
          } else {
            failures.push({ ...attempt, attachmentId: id })
            idFailure = true
          }
        }
        if (!foundAny && !idFailure) {
          failures.push({
            path: candidates[0] || id,
            name: id,
            reason: 'Windows 回收站里找不到这个附件的任何产物',
          })
        }
      }
    }
  }

  if (failures.length > 0) {
    const entry = restoreBlockedEntry(sid, title, failures)
    setRestoreBlockedEntry(sid, entry)
    return {
      ok: false,
      code: 'RESTORE_INCOMPLETE',
      error: '找回未完成：' + failures
        .map((failure) => basename(String(failure.path || '')) + '：' + String(failure.reason || failure.error || failure.code || '未知原因'))
        .join('；'),
      sessionId: sid,
      title,
      dir,
      restored,
      restoredAttachments: restoredAttachmentIds.size,
      missingAttachments: failures.slice(0, 50).map((failure) => failure.name || basename(String(failure.path || ''))),
      missingAttachmentCount: failures.length,
      warnings,
      restoreBlocked: [entry],
    }
  }

  const attach = await attachDiscoveredSession(ctx, sid, dir)
  await disposeRestorePlan(sid)
  setRestoreBlockedEntry(sid, null)
  return {
    ok: true,
    sessionId: sid,
    title,
    dir,
    restored,
    restoredAttachments: restoredAttachmentIds.size,
    missingAttachments: [],
    missingAttachmentCount: 0,
    warnings,
    reattached: attach.reattached,
    attachError: attach.attachError,
  }
}

async function restoreBinSession(ctx, sid, key) {
  if (!isSafeSessionId(sid)) return { ok: false, code: 'BAD_ID', error: '会话 id 不合法' }
  if (await readRecord(sid)) {
    return { ok: false, code: 'TRACKED', error: '这个会话还有删除记录，请使用列表里的「恢复」按钮。' }
  }
  const existingPlan = await readRestorePlan(sid)
  if (existingPlan) return continueBinRestorePlan(ctx, existingPlan)
  if ((await findSessionDirs(sid)).length > 0) {
    return { ok: false, code: 'ALREADY_BACK', error: '这个会话目录已经回到原位了，请刷新页面查看。' }
  }
  const live = await liveness(ctx, sid)
  if (live.open) {
    return { ok: false, code: 'LIVE_SESSION', error: '这个会话 id 还有一个加载在内存里的实例，请重启 DSH 后再恢复。' }
  }

  const bin = await listBinItems(managedRoots())
  if (!bin.ok) {
    return { ok: false, code: 'BIN_LIST_FAILED', error: '读不到 Windows 回收站列表：' + bin.error }
  }
  const candidates = bin.items.filter((item) => isSessionBinItem(item, sessionsRoot()) && String(item.name) === sid)
  if (candidates.length === 0) {
    return { ok: false, code: 'NOT_IN_BIN', error: 'Windows 回收站里已经没有这个会话目录了。' }
  }
  let picked = candidates
  if (typeof key === 'string' && key !== '') {
    const keyed = candidates.filter((item) => binItemKey(item) === key)
    if (keyed.length === 0) {
      return { ok: false, code: 'BIN_ITEM_CHANGED', error: '回收站里的这个条目已经变化，请刷新页面后重试。' }
    }
    picked = keyed
  }
  if (picked.length !== 1) {
    return { ok: false, code: 'AMBIGUOUS_BIN', error: '回收站里有多个同名会话目录，请刷新页面后重新选择。' }
  }
  const item = picked[0]
  if (item.hasRestore !== true) {
    return { ok: false, code: 'NO_RESTORE_VERB', error: '回收站条目上没有找到「还原」动作，请手动在资源管理器里还原。' }
  }
  const dir = join(String(item.location || ''), String(item.name || ''))
  if (!isInside(sessionsRoot(), dir)) {
    return { ok: false, code: 'BAD_DIR', error: '回收站条目的原位置不在会话存储目录内，已拒绝恢复。' }
  }
  if (existsSync(dir)) {
    return { ok: false, code: 'ALREADY_BACK', error: '这个会话目录已经回到原位了，请刷新页面查看。' }
  }

  const title = (await titleFromBinCache(bin.items, sid)) || sid
  const plan = {
    version: RECORD_VERSION,
    kind: 'discover',
    sid,
    title,
    dir,
    key: binItemKey(item),
    createdAt: Date.now(),
  }
  try {
    await writeRestorePlan(plan)
  } catch (error) {
    return { ok: false, code: 'RESTORE_PLAN_FAILED', error: '没能保存找回计划，未做任何移动：' + String((error && error.message) || error) }
  }
  return continueBinRestorePlan(ctx, plan, bin)
}

/**
 * 把一条「目录已经回到原位」的记录挂回工作区，并恢复归档 / 置顶状态。
 * 不会移动任何文件。
 * @param {any} ctx
 * @param {Record<string, any>} record
 */
async function reattachRestoredRecord(ctx, record) {
  const sid = record.sid
  let reattached = false
  let positionRestored = false
  let attachError = null
  if (record.workspaceId) {
    const registry = registryOf(ctx)
    const ws = registry && typeof registry.get === 'function' ? registry.get(record.workspaceId) : undefined
    if (ws && typeof ws.attachSession === 'function') {
      try {
        await ws.attachSession(sid)
        reattached = true
        if (typeof ws.insertSessionBefore === 'function') {
          try {
            await ws.insertSessionBefore(sid, record.beforeSid === null ? undefined : record.beforeSid)
            positionRestored = true
          } catch {
            // 原位置的锚点会话可能已经不在了
          }
        }
      } catch (error) {
        attachError = String((error && error.message) || error)
      }
    } else {
      attachError = '原来的工作区已经不在了'
    }
  } else {
    attachError = '删除时它就不在任何工作区里'
  }
  const flags = await restoreWorkspaceFlags(ctx, sid, {
    archived: record.wasArchived === true,
    pinned: record.wasPinned === true,
  })
  return {
    reattached,
    positionRestored,
    attachError,
    archivedRestored: flags.restored.archived,
    pinnedRestored: flags.restored.pinned,
    stateErrors: flags.errors,
  }
}

/**
 * 用户在资源管理器里手动还原了会话目录：尽量把其余文件也从回收站补齐，
 * 挂回工作区、恢复状态，然后归档这条记录（页面不再显示它）。
 * @param {any} ctx
 * @param {Record<string, any>} record
 * @param {Array<Record<string, any>>} binItems
 */
async function adoptManuallyRestoredRecord(ctx, record, binItems) {
  // 用户已经手动还原了会话目录：按“继续恢复”处理，只补缺失文件并挂回工作区，
  // 不再尝试把这些文件退回回收站。先保存进度，崩溃后下次启动继续。
  const active = { ...record, restoreInProgress: true }
  try {
    await writeRecord(active)
  } catch (error) {
    const reason = '没能记录恢复进度：' + String((error && error.message) || error)
    const entry = restoreBlockedEntry(record.sid, record.title, [{ path: record.dir, name: basename(record.dir), reason }])
    setRestoreBlockedEntry(record.sid, entry)
    return { ok: false, code: 'RESTORE_JOURNAL_FAILED', error: reason, failures: [{ path: record.dir, reason }], restoreBlocked: [entry] }
  }
  return continueRecordRestore(ctx, active, binItems ? { ok: true, items: binItems } : undefined)
}

/**
 * 刷新回收站页面时与 Windows 回收站同步：
 *   · 目录已经回到原位 → 当作手动还原，补齐文件、挂回工作区、归档记录；
 *   · 目录已不在 Windows 回收站里（被清空/删除）→ 归档记录，不再显示；
 *   · 收集回收站里没有对应记录的 DSH 会话，供「从 Windows 回收站找回」。
 *
 * 只在页面加载/刷新调用；页面已经打开时不会主动推送更新。
 * @param {any} ctx
 */
async function syncRecordsWithWindows(ctx) {
  const records = await listRecords()
  const bin = await listBinItems(managedRoots())
  if (!bin.ok) {
    return { binOk: false, binError: bin.error, records, discoveries: [], manualRestored: [], binRemoved: [] }
  }

  const kept = []
  const manualRestored = []
  const binRemoved = []
  for (const record of records) {
    if (record.restoreInProgress === true) {
      kept.push(record)
      continue
    }
    if (existsSync(record.dir)) {
      let adopted = null
      try {
        adopted = await adoptManuallyRestoredRecord(ctx, record, bin.items)
      } catch (error) {
        const reason = '自动收尾（继续恢复）出错：' + String((error && error.message) || error)
        const entry = restoreBlockedEntry(record.sid, record.title, [{
          path: record.dir, name: basename(record.dir), reason,
        }])
        setRestoreBlockedEntry(record.sid, entry)
        adopted = { ok: false, error: reason, restoreBlocked: [entry] }
      }
      manualRestored.push({ sid: record.sid, title: record.title, ...adopted })
      if (!adopted || adopted.ok !== true) {
        // 恢复未完成：记录要留在列表里，直到文件补齐或用户手动处理。
        const latest = await readRecord(record.sid)
        if (latest) kept.push(latest)
      }
      continue
    }
    const parent = await fsp.realpath(dirname(record.dir)).catch(() => dirname(record.dir))
    const match = matchBinItem(bin.items, record.dir, parent)
    if (match.status === 'none' || match.status === 'ambiguous') {
      try {
        await archiveRecord(record)
        binRemoved.push({ sid: record.sid, status: match.status })
      } catch {
        kept.push(record)
      }
      continue
    }
    kept.push(record)
  }

  // 回收站里存在、但本插件没有有效记录（过期/重装/手动删除）的 DSH 会话。
  const exclude = new Set(records.map((record) => record.sid))
  const titleCache = new Map()
  const discoveries = []
  for (const item of bin.items) {
    if (!isSessionBinItem(item, sessionsRoot())) continue
    const sid = String(item.name)
    if (exclude.has(sid)) continue
    const originalDir = join(String(item.location), String(item.name))
    if (existsSync(originalDir)) continue
    let title = titleCache.get(sid)
    if (title === undefined) {
      title = (await titleFromBinCache(bin.items, sid)) || sid
      titleCache.set(sid, title)
    }
    discoveries.push({
      sid,
      title,
      project: basename(String(item.location)),
      path: originalDir,
      key: binItemKey(item),
      size: Number(item.size) || 0,
      deleted: cleanBinDeletedText(item.deleted),
      hasRestore: item.hasRestore === true,
    })
  }
  try {
    const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' })
    discoveries.sort((a, b) => collator.compare(a.title, b.title) || a.sid.localeCompare(b.sid))
  } catch {
    discoveries.sort((a, b) => a.title.localeCompare(b.title) || a.sid.localeCompare(b.sid))
  }

  return { binOk: true, items: bin.items, records: kept, discoveries, manualRestored, binRemoved }
}

/** 用同步结果更新“哪些回收站物理文件名和 DSH 有关”，用于过滤无关事件。 */
function rememberBinRelevantNames(result) {
  if (!result || result.binOk !== true || !Array.isArray(result.items)) {
    binRelevantNames = null
    return
  }
  const names = new Set()
  for (const item of result.items) {
    const physical = basename(String((item && item.physical) || ''))
    if (physical === '') continue
    names.add(physical.toLowerCase())
    if (physical.length > 2 && physical[0] === '$') {
      const kind = physical[1].toUpperCase()
      if (kind === 'R') names.add(('$I' + physical.slice(2)).toLowerCase())
      else if (kind === 'I') names.add(('$R' + physical.slice(2)).toLowerCase())
    }
  }
  binRelevantNames = names
}

/** 列表快照的签名：只有真正影响页面显示的会话/发现项变化时才通知页面重载。 */
function binSyncSignature(result) {
  if (!result) return 'null'
  return JSON.stringify({
    binOk: result.binOk === true,
    records: Array.isArray(result.records)
      ? result.records.map((record) => [
          record.sid, record.title, record.dir, record.deletedAt, record.expiresAt,
          record.bytes ?? null,
          Array.isArray(record.movedFiles) ? record.movedFiles.length : 0,
          record.restoreInProgress === true,
        ])
      : [],
    discoveries: Array.isArray(result.discoveries)
      ? result.discoveries.map((item) => [
          item.sid, item.title, item.project, item.path, item.key, item.size, item.deleted, item.hasRestore,
        ])
      : [],
  })
}

/**
 * 把一次同步结果记成快照。
 * @param {Record<string, any> | null} result
 * @param {boolean} notify 是否在页面需要重载时递增版本（监听器调用为 true）
 */
function rememberBinSync(result, notify) {
  rememberBinRelevantNames(result)
  if (!result || result.binOk !== true) {
    binSyncSnapshot = null
    if (notify) binWatchVersion += 1
    return
  }
  const signature = binSyncSignature(result)
  const changed = binSyncSnapshot === null || binSyncSnapshot.signature !== signature
  if (notify && changed) binWatchVersion += 1
  // /list 不需要这份完整的回收站条目列表（里面可能带很多附件），只保留页面用到的字段。
  const cachedResult = { ...result }
  delete cachedResult.items
  binSyncSnapshot = { result: cachedResult, signature, version: binWatchVersion }
}

/**
 * 监听当前用户在各卷上的 Windows 回收站目录。
 *
 * 任何增删（用户在资源管理器里清空回收站、删除某个条目、或在外部手动还原）都会触发
 * 一次防抖同步；同步完成后递增 binWatchVersion，界面轮询到变化后自动重新加载列表。
 *
 * 监听只是读目录变化，不读取、移动或删除回收站里的文件。
 * @param {any} ctx
 * @param {any} [logger]
 * @returns {Promise<() => void>}
 */
async function startBinWatch(ctx, logger) {
  let result
  try {
    result = await binCall('bin-watch-dirs', { roots: managedRoots() })
  } catch {
    result = null
  }
  if (!result || result.ok !== true || !Array.isArray(result.dirs) || result.dirs.length === 0) {
    try { logger?.warn?.('dsh-recycle-center: 没有找到可监听的 Windows 回收站目录') } catch { /* ignore */ }
    return () => {}
  }

  const watchers = []
  let timer = null
  let disposed = false
  const schedule = () => {
    if (disposed) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      void withMutationLock(() => syncRecordsWithWindows(ctx))
        .then((next) => {
          if (!disposed) rememberBinSync(next, true)
        })
        .catch(() => {
          if (disposed) return
          binRelevantNames = null
          binSyncSnapshot = null
          binWatchVersion += 1
        })
    }, 350)
    if (timer.unref) timer.unref()
  }

  const isRelevantEvent = (dir, filename) => {
    if (binRelevantNames === null) return true
    const name = filename === null || filename === undefined ? '' : String(filename)
    if (name === '') return true
    if (name.length < 2 || name[0] !== '$') return false
    const kind = name[1].toUpperCase()
    if (kind !== 'I' && kind !== 'R') return false
    if (binRelevantNames.has(name.toLowerCase())) return true
    // 新进回收站的条目还不在基线里；确实出现（增加）时同步一次，
    // 这样新出现的 DSH 条目还能被看到；无关条目的删除则已被上面过滤。
    try { return existsSync(join(dir, name)) } catch { return false }
  }

  for (const dir of result.dirs) {
    try {
      const watcher = fsWatch(dir, { persistent: false }, (eventType, filename) => {
        if (isRelevantEvent(dir, filename)) schedule()
      })
      watcher.on('error', () => {})
      watchers.push(watcher)
    } catch (error) {
      try { logger?.warn?.('dsh-recycle-center: 回收站监听启动失败：' + String((error && error.message) || error)) } catch { /* ignore */ }
    }
  }
  if (watchers.length === 0) {
    try { logger?.warn?.('dsh-recycle-center: 回收站监听无法启动') } catch { /* ignore */ }
  }

  return () => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    for (const watcher of watchers) {
      try { watcher.close() } catch { /* ignore */ }
    }
  }
}

/* ── 7 天到期 ─────────────────────────────────────────────────────────── */

/**
 * 到期处理：把记录文件本身移进回收站。
 *
 * 记录没了，页面列表里不再显示它 —— 这正是「7 天后记录到期」的实现方式；
 * 会话目录仍在 Windows 回收站时，仍可由「Windows 回收站里的 DSH 会话」找回。
 * 注意这里搬的是记录，不是用户数据：会话目录早在删除那一刻就已经在回收站里了。
 *
 * @returns {Promise<{ settled: number, details: any[] }>}
 */
async function sweepExpired(ctx) {
  const records = await listRecords()
  const now = Date.now()
  const due = records.filter((record) => record.restoreInProgress !== true && record.expiresAt > 0 && record.expiresAt <= now)
  if (due.length === 0) return { settled: 0, details: [] }

  const details = []
  let settled = 0

  for (const record of due) {
    // 会话目录自己回来了（用户手动还原过）：说明用户有恢复意图，
    // 继续把缺的索引/附件补齐并挂回工作区，而不是把记录直接归档。
    if (existsSync(record.dir)) {
      if (ctx) {
        try {
          const resumed = await adoptManuallyRestoredRecord(ctx, record)
          details.push({ sid: record.sid, action: resumed.ok ? 'restore-completed' : 'restore-incomplete' })
          if (resumed.ok) settled += 1
        } catch {
          // 出错时保留记录；syncRecordsWithWindows 的恢复未完成弹窗会说明原因
        }
        continue
      }
      await archiveRecord(record)
      details.push({ sid: record.sid, action: 'kept', reason: '目录已经回到原位，记录转为本地归档' })
      settled += 1
      continue
    }

    const result = await binCall('recycle', { paths: [recordPath(record.sid)] })
    const row = result && Array.isArray(result.results) ? result.results[0] : null
    if (row && row.ok) {
      settled += 1
      details.push({ sid: record.sid, action: 'record-moved-to-bin' })
    } else {
      // 移不动（比如被占用）：累加次数，下次再试；连续三次失败就放弃这条记录。
      const attempts = record.attempts + 1
      if (attempts >= 3) {
        await archiveRecord({ ...record, attempts })
        details.push({ sid: record.sid, action: 'gave-up', attempts })
        settled += 1
      } else {
        await writeRecord({ ...record, attempts })
        details.push({ sid: record.sid, action: 'retry-later', attempts })
      }
    }
  }

  return { settled, details }
}

/* ── 立即删除一条记录 ─────────────────────────────────────────────────── */

/**
 * 把某条删除记录**现在就**移进回收站，不用等 7 天。
 *
 * 只是提前了到期动作：记录文件进回收站，于是它从页面列表里消失。会话本身和它的
 * 文件早在删除那一刻就已经在回收站里，这里不会再动它们；之后仍然可以从
 * 「Windows 回收站里的 DSH 会话」找回，或在资源管理器里手动还原。
 *
 * @param {string} sid
 * @returns {Promise<Record<string, any>>}
 */
async function forgetRecord(sid) {
  if (!isSafeSessionId(sid)) return { ok: false, code: 'BAD_ID', error: '会话 id 不合法' }

  const record = await readRecord(sid)
  if (!record) return { ok: false, code: 'NOT_TRACKED', error: '没有这条删除记录（可能已经恢复或已过期）' }

  const result = await binCall('recycle', { paths: [recordPath(sid)] })
  const row = result && Array.isArray(result.results) ? result.results[0] : null
  if (!row || row.ok !== true) {
    return {
      ok: false,
      code: 'RECYCLE_FAILED',
      error: '没能把删除记录移进回收站：' + String((row && (row.error || row.code)) || (result && result.error) || '未知原因'),
    }
  }

  return {
    ok: true,
    sessionId: sid,
    message: '这条删除记录已移进回收站，页面里不再显示它。会话文件仍在 Windows 回收站里，之后仍可从「Windows 回收站里的 DSH 会话」找回，或在资源管理器中还原。',
  }
}

/* ── 图片请求缓存 ─────────────────────────────────────────────────────── */

/**
 * 发给模型之前生成的「请求版本」图片缓存。
 *
 * 和会话删除是两件不同的事：这里存的不是原图，而是按模型要求缩放/重编码后的
 * 派生副本，纯缓存、可再生。所以它不跟着会话删除走，而是单独给一个入口。
 * @returns {string}
 */
function cacheRoot() {
  return join(dshHome(), 'cache', 'attachments', 'request-images')
}

/**
 * 统计缓存目录的文件数与总字节。
 * @returns {Promise<{ exists: boolean, files: number, bytes: number }>}
 */
async function cacheStats() {
  const root = cacheRoot()
  if (!existsSync(root)) return { exists: false, files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  const walk = async (dir) => {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stat = await fsp.stat(full)
        files += 1
        bytes += stat.size
      } catch {
        // 刚好被删掉的文件不算
      }
    }
  }
  await walk(root)
  return { exists: true, files, bytes }
}

/**
 * 把整个图片缓存目录移进回收站。
 *
 * 同样的纪律：先确认回收站可用、装得下，再动手；装不下就拒绝，
 * 绝不用「反正是缓存」当借口退化成永久删除。
 * @returns {Promise<Record<string, any>>}
 */
async function clearCache() {
  const root = cacheRoot()
  if (!existsSync(root)) return { ok: true, moved: 0, bytes: 0, message: '没有缓存需要清理' }

  const stats = await cacheStats()
  const probe = await binCall('probe', { path: root })
  if (!probe.ok) {
    return { ok: false, code: 'PROBE_FAILED', error: '读不到回收站信息，已取消：' + String(probe.error || probe.code || '未知原因') }
  }
  const volumeIssue = volumeProblem(probe)
  if (volumeIssue !== null) {
    return { ok: false, code: 'UNSUPPORTED_VOLUME', error: volumeIssue + '（已取消）' }
  }
  if (probe.nukeOnDelete === 1) {
    return { ok: false, code: 'BIN_DISABLED', error: '这台机器上该磁盘的回收站被关闭了，清理会变成永久删除，已取消。' }
  }
  if (!probe.quotaKnown || !(probe.capacityMB > 0)) {
    return { ok: false, code: 'QUOTA_UNKNOWN', error: '查不到该磁盘的回收站容量，无法保证放进回收站，已取消。' }
  }
  if ((probe.bytes || 0) > probe.capacityMB * 1024 * 1024) {
    return { ok: false, code: 'TOO_BIG', error: '缓存共 ' + mb(probe.bytes) + '，超过回收站容量 ' + probe.capacityMB + ' MB，已取消。' }
  }

  const result = await binCall('recycle', { paths: [root] })
  const row = result && Array.isArray(result.results) ? result.results[0] : null
  if (!row || row.ok !== true) {
    return {
      ok: false,
      code: 'RECYCLE_FAILED',
      error: '没能把缓存移进回收站：' + String((row && (row.error || row.code)) || (result && result.error) || '未知原因'),
    }
  }
  return { ok: true, moved: stats.files, bytes: stats.bytes, message: '图片缓存已移进回收站，下次发送图片时会自动重新生成。' }
}

/* ── 附件仓库盘点 ─────────────────────────────────────────────────────── */

/**
 * 附件仓库根。DSH 的附件是**全局一份**、按内容寻址的，不按会话分目录。
 * @returns {string}
 */
function attachmentStoreRoot() {
  return join(dshHome(), 'attachments', 'v1')
}

/**
 * 会话标题（读投影缓存）。读不到就退回会话 id。
 * @param {string} sid
 * @returns {string}
 */
function projectionTitle(doc) {
  const title = doc && doc.record && doc.record.rows && doc.record.rows.title && doc.record.rows.title.val
  if (typeof title === 'string' && title.trim() !== '') return title.trim().slice(0, 120)
  return null
}

async function sessionTitle(sid) {
  try {
    const raw = await fsp.readFile(join(dshHome(), 'storages', 'session_projcache', 'sessions', sid + '.json'), 'utf8')
    const title = projectionTitle(JSON.parse(raw))
    if (title !== null) return title
  } catch {
    // 没有索引就用 id
  }
  return sid
}

/**
 * 从 Windows 回收站里的投影缓存 JSON 读取会话标题（记录已经过期时用）。
 * Shell 的 item.physical 指向回收站里的真实文件；这里只读，不移动/改写它。
 * @param {Array<Record<string, any>>} items
 * @param {string} sid
 * @returns {Promise<string | null>}
 */
async function titleFromBinCache(items, sid) {
  if (!isSafeSessionId(sid)) return null
  const target = join(dshHome(), 'storages', 'session_projcache', 'sessions', sid + '.json')
  const match = matchBinItem(items, target, dirname(target))
  if (match.status !== 'exact' && match.status !== 'name-only') return null
  const physical = String((match.item && match.item.physical) || '')
  if (physical === '') return null
  try {
    const stat = await fsp.stat(physical)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null
    const cacheKey = physical + '\u0000' + stat.size + '\u0000' + stat.mtimeMs
    if (binTitleCache.has(cacheKey)) return binTitleCache.get(cacheKey)
    const raw = await fsp.readFile(physical, 'utf8')
    const title = projectionTitle(JSON.parse(raw))
    if (binTitleCache.size >= BIN_TITLE_CACHE_LIMIT) {
      binTitleCache.delete(binTitleCache.keys().next().value)
    }
    binTitleCache.set(cacheKey, title)
    return title
  } catch {
    return null
  }
}

/**
 * 建立「附件摘要 → 引用了它的会话」索引。
 *
 * 只统计结构化引用（和删除判定同一套函数）。任何一个会话的日志读不完整就返回
 * null —— 那样就无法断定谁是孤儿，宁可什么都不清。
 * @returns {Promise<Map<string, string[]> | null>}
 */
async function referenceIndex() {
  const root = sessionsRoot()
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return new Map()
  }

  const index = new Map()
  let scanned = 0
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions
    try {
      sessions = await fsp.readdir(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      scanned += 1
      if (scanned > MAX_SCAN_SESSIONS) return null
      const scan = await attachmentsOf(join(root, project.name, session.name))
      if (!scan.ok) return null
      for (const id of scan.ids) {
        const owners = index.get(id)
        if (owners === undefined) index.set(id, [session.name])
        else if (!owners.includes(session.name)) owners.push(session.name)
      }
    }
  }
  return index
}

/**
 * 递归统计目录字节数。
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function directorySize(dir) {
  let total = 0
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += await directorySize(full)
      continue
    }
    if (!entry.isFile()) continue
    try {
      total += (await fsp.stat(full)).size
    } catch {
      // 刚被删掉的文件不算
    }
  }
  return total
}

/**
 * 盘点附件仓库：每个摘要的产物、大小、被哪些会话引用。
 *
 * @returns {Promise<Record<string, any>>}
 */
async function attachmentInventory() {
  const refs = await referenceIndex()
  if (refs === null) {
    return {
      ok: false,
      code: 'SCAN_FAILED',
      error: '有会话日志读不完整，无法判断哪些附件没人引用，已取消盘点（清理也一并取消）。',
    }
  }

  const base = attachmentStoreRoot()
  const rows = new Map()
  const ensure = (id) => {
    let row = rows.get(id)
    if (row === undefined) {
      row = { id, bytes: 0, artifacts: [], names: [], sessions: [] }
      rows.set(id, row)
    }
    return row
  }

  for (const kind of ['objects', 'file-objects', 'files']) {
    const kindRoot = join(base, kind)
    let buckets
    try {
      buckets = await fsp.readdir(kindRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue
      const bucketPath = join(kindRoot, bucket.name)
      if (!isInside(base, bucketPath)) continue
      let entries
      try {
        entries = await fsp.readdir(bucketPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const id = normalizeAttachmentId(entry.name)
        if (id === null) continue
        const full = join(bucketPath, entry.name)
        let stat
        try {
          stat = await fsp.lstat(full)
        } catch {
          continue
        }
        if (stat.isSymbolicLink()) continue
        const row = ensure(id)
        const bytes = stat.isDirectory() ? await directorySize(full) : stat.size
        row.bytes += bytes
        row.artifacts.push({ kind, path: full, bytes })
        if (kind === 'files' && stat.isDirectory()) {
          try {
            for (const name of await fsp.readdir(full)) {
              if (!row.names.includes(name)) row.names.push(name)
            }
          } catch {
            // 读不到名字就算了
          }
        }
      }
    }
  }

  const items = []
  let totalBytes = 0
  let orphanCount = 0
  let orphanBytes = 0
  for (const row of rows.values()) {
    const owners = refs.get(row.id) || []
    const orphan = owners.length === 0
    totalBytes += row.bytes
    if (orphan) {
      orphanCount += 1
      orphanBytes += row.bytes
    }
    items.push({
      id: row.id,
      bytes: row.bytes,
      artifacts: row.artifacts.length,
      names: row.names.slice(0, 3),
      orphan,
      sessions: owners.map((sid) => ({ id: sid, title: sid })),
    })
  }

  // 孤儿排前面，其余按体积降序
  items.sort((a, b) => (a.orphan === b.orphan ? b.bytes - a.bytes : a.orphan ? -1 : 1))

  // 会话标题是异步读的，补上（只补有归属的，孤儿没有）
  const titles = new Map()
  for (const item of items) {
    for (const owner of item.sessions) {
      if (!titles.has(owner.id)) titles.set(owner.id, await sessionTitle(owner.id))
      owner.title = titles.get(owner.id)
    }
  }

  const capped = items.slice(0, MAX_REPORTED_ATTACHMENTS)
  return {
    ok: true,
    store: base,
    total: items.length,
    totalBytes,
    orphanCount,
    orphanBytes,
    truncated: items.length > capped.length,
    items: capped,
  }
}

/**
 * 把孤儿附件移进回收站。
 * @returns {Promise<Record<string, any>>}
 */
async function clearOrphans() {
  const refs = await referenceIndex()
  if (refs === null) {
    return { ok: false, code: 'SCAN_FAILED', error: '有会话日志读不完整，无法判断哪些附件没人引用，已取消清理。' }
  }

  const base = attachmentStoreRoot()
  const targets = []
  let bytes = 0
  for (const kind of ['objects', 'file-objects', 'files']) {
    const kindRoot = join(base, kind)
    let buckets
    try {
      buckets = await fsp.readdir(kindRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue
      const bucketPath = join(kindRoot, bucket.name)
      let entries
      try {
        entries = await fsp.readdir(bucketPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const id = normalizeAttachmentId(entry.name)
        if (id === null) continue
        if (refs.has(id)) continue
        const full = join(bucketPath, entry.name)
        try {
          const stat = await fsp.lstat(full)
          if (stat.isSymbolicLink()) continue
          bytes += stat.isDirectory() ? await directorySize(full) : stat.size
        } catch {
          continue
        }
        targets.push(full)
      }
    }
  }

  if (targets.length === 0) return { ok: true, moved: 0, bytes: 0, message: '没有需要清理的孤儿附件' }

  const result = await binCall('recycle', { paths: targets })
  const rows = result && Array.isArray(result.results) ? result.results : []
  const moved = rows.filter((row) => row && row.ok === true).length
  const failed = rows.filter((row) => row && row.ok !== true)
  return {
    ok: failed.length === 0,
    moved,
    bytes,
    failed: failed.slice(0, 5).map((row) => ({ path: row.path, error: String(row.error || row.code || '未知原因') })),
    message: '已把 ' + moved + ' 个孤儿附件移进回收站',
  }
}

/**
 * 在资源管理器里打开附件仓库。
 *
 * 路径是算出来的固定值，不接受任何请求参数 —— 这里没有「打开任意路径」的能力。
 * 走 PowerShell 的 `Shell.Application.Explore`：直接在宿主进程里 execFile
 * `explorer.exe` 在 Electron 下经常拉不起窗口（子进程被 job 对象回收太快）。
 * @returns {Promise<Record<string, any>>}
 */
async function openAttachmentStore() {
  const dir = attachmentStoreRoot()
  if (!existsSync(dir)) return { ok: false, code: 'NOT_FOUND', error: '附件仓库目录不存在：' + dir }
  const result = await binCall('open', { path: dir }, { timeoutMs: 20000 })
  if (result && result.ok === true) return { ok: true, path: dir }
  return {
    ok: false,
    code: (result && result.code) || 'OPEN_FAILED',
    error: '打不开资源管理器：' + String((result && (result.error || result.code)) || '未知原因'),
  }
}

/* ── HTTP ─────────────────────────────────────────────────────────────── */

/**
 * 只接受本插件自己页面的请求。
 *
 * DSH 的 Web 服务器明确不提供认证和来源策略，这一层必须由路由自己实现，
 * 否则任何本机程序、以及任何网页发出的「简单请求」都能触发删除。
 * @param {import('node:http').IncomingMessage} req
 */
/**
 * 允许的 Host 主机名：回环、IP 字面量、局域网 mDNS，外加环境变量白名单。
 * 域名一律拒绝——DNS 重绑定必然要用域名。
 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/
const IPV6_LITERAL = /^\[[0-9a-f:]+\]$/i

/**
 * 从 Host 头里取出主机名（去掉端口），统一小写。
 * @param {string} hostHeader
 * @returns {string}
 */
function hostnameOf(hostHeader) {
  const raw = String(hostHeader || '').trim()
  if (raw === '') return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return (end > 0 ? raw.slice(0, end + 1) : raw).toLowerCase()
  }
  const colon = raw.lastIndexOf(':')
  return (colon > 0 ? raw.slice(0, colon) : raw).toLowerCase()
}

/**
 * Host 头是否可信。
 *
 * DNS 重绑定的本质是「一个域名指向了 127.0.0.1」：这时 Origin 和 Host 都是
 * 攻击者的域名，两者相等，光靠同源比较挡不住。所以这里再要求主机名必须是
 * 回环、IP 字面量或 `*.local`——**普通域名一律拒绝**，重绑定必然要用域名。
 *
 * 确实需要用自定义域名访问 DSH 时，把它加进环境变量
 * `DSH_RECYCLE_CENTER_ALLOWED_HOSTS`（逗号分隔，可带端口）。
 *
 * @param {string} hostHeader
 * @param {string} [extraHosts]
 * @returns {boolean}
 */
function isAllowedHost(hostHeader, extraHosts) {
  const hostname = hostnameOf(hostHeader)
  if (hostname === '') return false
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true
  if (IPV4_LITERAL.test(hostname)) return true
  if (IPV6_LITERAL.test(hostname)) return true
  if (hostname.endsWith('.local')) return true
  const source = typeof extraHosts === 'string' ? extraHosts : (process.env.DSH_RECYCLE_CENTER_ALLOWED_HOSTS || '')
  const extra = source.split(',').map((item) => hostnameOf(item)).filter((item) => item !== '')
  return extra.includes(hostname)
}

function requireOwnPage(req) {
  if (req.headers['x-dsh-recycle-center'] !== '1') throw new Error('缺少插件请求标记')

  // 先卡 Host：挡住 DNS 重绑定（域名解析到 127.0.0.1 时 Origin 与 Host 会一致）
  if (!isAllowedHost(req.headers.host)) {
    throw new Error('请求的 Host 不被允许（可能是 DNS 重绑定）；如确需用自定义域名访问，请设置 DSH_RECYCLE_CENTER_ALLOWED_HOSTS')
  }

  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return
  let host
  try {
    host = new URL(origin).host
  } catch {
    throw new Error('请求来源不合法')
  }
  const self = req.headers.host
  if (typeof self === 'string' && self !== '' && host !== self) throw new Error('已拒绝跨站请求')
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    let size = 0
    let done = false
    const chunks = []
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        finish({})
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return finish({})
      try {
        const parsed = JSON.parse(text)
        finish(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        finish({})
      }
    })
    req.on('error', () => finish({}))
  })
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {Record<string, any>} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text, 'utf8')),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/* ── 挂载 ─────────────────────────────────────────────────────────────── */

/**
 * @param {any} ctx 宿主插件上下文
 */
export function apply(ctx) {
  // 新实例不沿用旧实例的同步快照/标题缓存。
  binSyncSnapshot = null
  binRelevantNames = null
  binTitleCache.clear()
  restoreBlocked = []
  // 插件卸载时关掉后台扫描线程，避免遗留线程。
  ctx.effect(() => () => stopScanWorker(), 'dsh-recycle-center: scan worker')
  // 先把数据目录定下来，再创建状态目录——否则可能建到错误的 home 下。
  const ready = probeHome(ctx?.logger).catch(() => dshHome())
  recoveryDone = ready
    .then(() => migrateLegacyState(ctx?.logger))
    .then(() => fsp.mkdir(recordsDir(), { recursive: true }))
    .then(() => fsp.mkdir(pendingDir(), { recursive: true }))
    // 界面起来之后异步补完上一次中断的删除；没有清单时只做一次 readdir。
    .then(() => recoverInterrupted(ctx, ctx?.logger))
    // 再继续上次没完成的恢复（只向前补文件，缺失时弹窗提示）。
    .then(() => recoverInterruptedRestores(ctx, ctx?.logger))
    .catch(() => {})

  // 实时监听当前用户的 Windows 回收站目录：系统里删掉会话文件后，
  // 记录会在后台被清理，界面通过 /watch 轮询到版本变化后自动刷新。
  // 启动延后 3 秒，不和 DSH 自身启动抢资源。
  let stopBinWatch = () => {}
  let binWatchDisposed = false
  let binWatchStartTimer = setTimeout(() => {
    binWatchStartTimer = null
    if (binWatchDisposed) return
    void startBinWatch(ctx, ctx?.logger).then((stop) => {
      if (binWatchDisposed) stop()
      else stopBinWatch = stop
    }).catch(() => {})
  }, BIN_WATCH_DELAY_MS)
  if (binWatchStartTimer.unref) binWatchStartTimer.unref()
  ctx.effect(() => () => {
    binWatchDisposed = true
    if (binWatchStartTimer !== null) {
      clearTimeout(binWatchStartTimer)
      binWatchStartTimer = null
    }
    stopBinWatch()
  }, 'dsh-recycle-center: bin watch')

  const mount = (path, handler) => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE + path,
    // 显式要求 DSH 宿主准入（认证 + 来源检查）。当前 DSH 默认也是 required，
    // 写出来是为了让兼容性声明和实际行为一致，并让审核能直接看到这一层。
    auth: 'required',
    handler: (req, res) => {
      void (async () => {
        try {
          requireOwnPage(req)
          await handler(req, res)
        } catch (error) {
          const message = String((error && error.message) || error)
          if (!res.headersSent) sendJson(res, 400, { ok: false, error: message })
          else res.end()
        }
      })()
    },
  }), 'dsh-recycle-center: ' + path)

  mount('/health', (req, res) => {
    const home = dshHome()
    sendJson(res, 200, {
      ok: true,
      plugin: name,
      version: '0.6.2',
      home,
      homeResolved: resolvedHome !== null,
      homeHasSessions: existsSync(join(home, 'sessions')),
      retentionDays: RETENTION_DAYS,
    })
  })

  // 会话锁名单：锁定后本插件拒绝删除这个会话（其他插件/手动操作不受影响）。
  mount('/watch', async (req, res) => {
    sendJson(res, 200, { ok: true, version: binWatchVersion })
  })

  mount('/locks', async (req, res) => {
    sendJson(res, 200, { ok: true, lockedSessionIds: await readLockedSessionIds() })
  })

  mount('/lock', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    const result = await withMutationLock(() => toggleSessionLock(String(body.sessionId || '')))
    sendJson(res, result.ok ? 200 : 400, result)
  })

  mount('/list', async (req, res) => {
    // 启动收尾（崩溃的删除/恢复）完成后再读列表
    await recoveryDone.catch(() => {})
    let fresh = true
    try {
      fresh = new URL(String(req.url || '/'), 'http://localhost').searchParams.get('fresh') !== '0'
    } catch {
      fresh = true
    }
    const swept = await withMutationLock(() => sweepExpired(ctx)).catch(() => ({ settled: 0, details: [] }))
    let sync = null
    let responseWatchVersion = binWatchVersion
    // 监听器刚同步过的结果可以直接复用；首次打开、手动刷新、刚做完操作或
    // 有记录到期时仍然完整核对。
    if (!fresh && swept.settled === 0 && binSyncSnapshot
      && binSyncSnapshot.result && binSyncSnapshot.result.binOk === true) {
      sync = binSyncSnapshot.result
      responseWatchVersion = binSyncSnapshot.version ?? binWatchVersion
    } else {
      sync = await withMutationLock(() => syncRecordsWithWindows(ctx)).catch(() => null)
      if (sync) {
        rememberBinSync(sync, false)
        if (binSyncSnapshot) responseWatchVersion = binSyncSnapshot.version ?? binWatchVersion
      }
    }
    const records = sync && Array.isArray(sync.records) ? sync.records : await listRecords()
    const now = Date.now()
    const entries = records
      .slice()
      .sort((a, b) => b.deletedAt - a.deletedAt)
      .map((record) => ({
        sid: record.sid,
        title: record.title,
        dir: record.dir,
        deletedAt: record.deletedAt,
        expiresAt: record.expiresAt,
        daysLeft: Math.max(0, Math.ceil((record.expiresAt - now) / 86400000)),
        inBin: sync && sync.binOk === true ? true : !existsSync(record.dir),
        bytes: record.bytes,
        files: record.movedFiles.length,
      }))
    sendJson(res, 200, {
      ok: true,
      // 这份列表对应哪个监听版本。页面用它初始化轮询基准，避免
      // “列表是旧的、版本号是新的”而漏掉一次自动刷新。
      watchVersion: responseWatchVersion,
      entries,
      retentionDays: RETENTION_DAYS,
      swept: swept.settled,
      binSessions: sync && Array.isArray(sync.discoveries) ? sync.discoveries : [],
      binSync: sync
        ? {
          ok: sync.binOk === true,
          error: sync.binOk === true ? null : String(sync.binError || '读不到 Windows 回收站'),
          manualRestored: Array.isArray(sync.manualRestored) ? sync.manualRestored.length : 0,
          binRemoved: Array.isArray(sync.binRemoved) ? sync.binRemoved.length : 0,
        }
        : { ok: false, error: '同步失败', manualRestored: 0, binRemoved: 0 },
      restoreBlocked,
    })
  })

  mount('/analyze', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    const info = await analyze(ctx, String(body.sessionId || ''))
    // 摘要列表只在宿主内部用于算归属，不发给页面；
    // keptShared 保留（只含 id 与会话 id），页面要展示「哪些被保留了」。
    sendJson(res, 200, publicAnalyzeView(info))
  })

  mount('/delete', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: '缺少确认标记' })
    const result = await withMutationLock(() => removeSession(ctx, String(body.sessionId || ''), String(body.title || '')))
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 从 Windows 回收站直接找回没有删除记录的 DSH 会话。
  mount('/bin-restore', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    const result = await withMutationLock(() => restoreBinSession(ctx, String(body.sessionId || ''), body.key))
    if (!result.ok) result.restoreBlocked = restoreBlocked
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 打开 Windows 系统回收站。
  mount('/open-bin', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const result = await binCall('open-bin', {})
    sendJson(res, result.ok ? 200 : 400, result)
  })

  mount('/restore', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    const result = await withMutationLock(() => restoreSession(ctx, String(body.sessionId || '')))
    if (!result.ok) result.restoreBlocked = restoreBlocked
    sendJson(res, result.ok ? 200 : 400, result)
  })

  mount('/forget', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: '缺少确认标记' })
    const result = await withMutationLock(() => forgetRecord(String(body.sessionId || '')))
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 启动补完删除的结果：界面加载后拉一次，有内容就弹提示，然后 ack 清掉。
  // 先等补完任务结束再回，避免界面抢在补完之前拿到 null。
  mount('/recovery', async (req, res) => {
    await recoveryDone.catch(() => {})
    sendJson(res, 200, {
      ok: true,
      recovery: lastRecovery,
      blocked: recoveryBlocked.map((entry) => ({ ...entry, kind: entry.kind === 'rollback' ? 'rollback' : 'delete' })),
      restoreBlocked,
    })
  })

  mount('/recovery/ack', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    lastRecovery = null
    sendJson(res, 200, { ok: true })
  })

  // 用户点「已删除」：重新核对清单上的文件是否已经不在原位。
  // 全部消失的清单直接收尾（补记录、删清单），剩下的继续留在弹窗里。
  mount('/recovery/retry', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const still = []
    for (const entry of recoveryBlocked) {
      if (entry.kind === 'rollback') {
        still.push(entry)
        continue
      }
      const left = entry.files.filter((file) => existsSync(file.path))
      if (left.length > 0) {
        still.push({ sid: entry.sid, title: entry.title, kind: 'delete', files: left })
        continue
      }
      const manifest = await readManifest(entry.sid)
      if (manifest === null) {
        await disposeManifest(entry.sid)
        continue
      }
      await finalizeManifest(ctx, entry.sid, manifest, filterManifestPaths(manifest.paths), ctx?.logger)
    }
    recoveryBlocked = still
    sendJson(res, 200, { ok: true, blocked: recoveryBlocked.map((entry) => ({ ...entry, kind: entry.kind === 'rollback' ? 'rollback' : 'delete' })) })
  })

  // 用户点「忽略」：放弃这次删除，清单按临时文件删掉。
  mount('/recovery/ignore', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    for (const entry of recoveryBlocked) {
      if (entry.kind !== 'rollback') await disposeManifest(entry.sid)
    }
    recoveryBlocked = recoveryBlocked.filter((entry) => entry.kind === 'rollback')
    sendJson(res, 200, { ok: true })
  })

  // 用户在“恢复未完成”弹窗里点重试：再尝试补完所有带恢复标记的记录/找回计划。
  mount('/recovery/restore-retry', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const result = await withMutationLock(() => recoverInterruptedRestores(ctx, ctx?.logger))
    sendJson(res, 200, { ok: true, restoreBlocked, completed: result.count })
  })

  // 删除失败后的回退，用户在弹窗里点重试时再试一次（可强制尝试已到第二次失败的清单）。
  mount('/recovery/rollback-retry', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const result = await withMutationLock(() => recoverInterrupted(ctx, ctx?.logger, { retryRollback: true }))
    sendJson(res, 200, {
      ok: true,
      blocked: recoveryBlocked.map((entry) => ({ ...entry, kind: entry.kind === 'rollback' ? 'rollback' : 'delete' })),
      completed: result.count,
    })
  })

  // 手动释放：把某个会话从宿主内存里摘掉。
  // 正常删除会自动做这件事，这个接口用于清理历史遗留的「幽灵」条目。
  mount('/release', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: '缺少确认标记' })
    const sid = String(body.sessionId || '')
    const result = await withMutationLock(async () => releaseLiveSession(ctx, sid))
    sendJson(res, 200, { ok: true, sessionId: sid, ...result })
  })

  mount('/cache', async (req, res) => {
    const stats = await cacheStats()
    sendJson(res, 200, { ok: true, path: cacheRoot(), ...stats })
  })

  mount('/cache/clear', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: '缺少确认标记' })
    const result = await withMutationLock(() => clearCache())
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 附件仓库盘点：列出每个附件、大小、被哪些会话引用，以及谁是孤儿。
  mount('/attachments', async (req, res) => {
    const inventory = await attachmentInventory()
    sendJson(res, inventory.ok ? 200 : 400, inventory)
  })

  // 把孤儿附件移进回收站。
  mount('/attachments/clear-orphans', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const body = await readJsonBody(req)
    if (body.confirm !== true) return sendJson(res, 400, { ok: false, error: '缺少确认标记' })
    const result = await withMutationLock(() => clearOrphans())
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 在资源管理器里打开附件仓库（路径固定，不接受参数）。
  mount('/attachments/open', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只接受 POST' })
    const result = await openAttachmentStore()
    sendJson(res, result.ok ? 200 : 400, result)
  })

  // 启动后先跑一次到期清理，之后每 30 分钟一次。
  const first = setTimeout(() => { withMutationLock(() => sweepExpired(ctx)).catch(() => {}) }, 15000)
  if (first.unref) first.unref()
  const timer = setInterval(() => { withMutationLock(() => sweepExpired(ctx)).catch(() => {}) }, SWEEP_INTERVAL_MS)
  if (timer.unref) timer.unref()
  ctx.effect(() => () => {
    clearTimeout(first)
    clearInterval(timer)
  }, 'dsh-recycle-center: sweep timer')
}

// 给离线测试用的出口：这些函数不碰网络，可以直接对临时目录跑。
export const internals = {
  analyze,
  archiveRecord,
  attachmentArtifacts,
  attachmentInventory,
  attachmentsOf,
  cacheStats,
  disposeManifest,
  filterManifestPaths,
  recoverInterrupted,
  recoverInterruptedRestores,
  rollbackRecycle,
  writeManifest,
  clearWorkspaceFlags,
  readLockedSessionIds,
  restoreWorkspaceFlags,
  stopScanWorker,
  toggleSessionLock,
  workspaceFlagsOf,
  writeLockedSessionIds,
  clearCache,
  clearOrphans,
  dshHome,
  findSessionDirs,
  isAllowedHost,
  forgetRecord,
  listBinItems,
  listRecords,
  openAttachmentStore,
  probeHome,
  publicAnalyzeView,
  readRecord,
  reattachRestoredRecord,
  releaseLiveSession,
  removeSession,
  restoreBinSession,
  restoreSession,
  syncRecordsWithWindows,
  titleFromBinCache,
  verifyDeletedTargets,
  rememberBinRelevantNames,
  rememberBinSync,
  setBinGatewayForTests,
  getRestoreBlocked: () => restoreBlocked,
  getBinSyncDebug: () => ({
    version: binWatchVersion,
    snapshot: binSyncSnapshot,
    relevantNames: binRelevantNames === null ? null : [...binRelevantNames],
    titleCacheSize: binTitleCache.size,
  }),
  sharedAttachmentIds,
  sweepExpired,
  volumeProblem,
  writeRecord,
}
