/**
 * dsh-recycle-center —— 浏览器半。
 *
 * 手写的模块加载器 bundle，没有构建步骤：执行它只登记一个工厂，
 * 真正的代码在模块物化时才跑。它贡献三处界面：
 *
 *   · sidebar.panellist  —— 左侧边栏里的一项（图标 + 标题），和「插件」「自动化任务」同级
 *   · main               —— 点开那一项后显示的一整页：7 天内删除的会话 + 图片缓存
 *   · sidebar.workspaces.session.menu.item —— 会话「⋯」菜单里的「删除对话」
 *   · shell.overlay      —— 删除前的确认框
 *
 * 界面上不做任何判断：能不能删、能不能恢复、缓存有多大，全部由宿主半回答。
 */

window.__ModuleLoader__.load({
  // 必须等于 package.json 的包名：宿主按包名注册客户端模块，
  // id 不一致时 factory 永远不会被 materialize，界面就"消失"了。
  id: 'dsh-recycle-center',
  factory: (require) => {
    const React = require('react')

    // 宿主提供的原语。取不到就退回自绘，不让整个插件挂掉。
    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      primitives = null
    }
    const MenuItemButton = primitives && primitives.MenuItemButton ? primitives.MenuItemButton : null
    const PanelIcon = primitives && primitives.IconTrashOutlineRegular ? primitives.IconTrashOutlineRegular : null
    // 弹层优先用宿主自带的 Modal：尺寸、留白、右上角关闭按钮都跟 DSH 主界面一致。
    const NativeModal = primitives && primitives.Modal ? primitives.Modal : null

    const h = React.createElement
    const API = '/dsh-recycle-center'
    const NS = 'dsh-recycle-center'
    const PANEL_ID = 'recyclebin'

    /* ── 与宿主通信 ─────────────────────────────────────────────────── */

    /**
     * 调一次宿主接口。所有请求都带标记头——宿主用它在跨站请求上把关。
     * @param {string} path
     * @param {Record<string, any> | null} body
     */
    async function callHost(path, body) {
      const init = {
        method: body === null ? 'GET' : 'POST',
        credentials: 'same-origin',
        headers: { 'x-dsh-recycle-center': '1' },
      }
      if (body !== null) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(API + path, init)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload === null || payload.ok !== true) {
        const reason = (payload && payload.error) || response.status + ' ' + response.statusText
        const error = new Error(String(reason))
        error.payload = payload
        throw error
      }
      return payload
    }

    /* ── 一个极小的外部 store ──────────────────────────────────────── */

    function createStore() {
      let value = null
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        open(request) {
          value = request
          for (const listener of [...listeners]) listener()
        },
        close() {
          value = null
          for (const listener of [...listeners]) listener()
        },
      }
    }

    /* ── 样式 ───────────────────────────────────────────────────────── */

    const CSS = [
      '.dsb-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.36)}',
      '.dsb-card{width:min(520px,100%);max-height:calc(100vh - 60px);overflow:auto;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.32);padding:18px 20px 14px;font-size:13px;line-height:1.6}',
      '.dsb-title{margin:0 0 2px;font-size:15px;font-weight:600}',
      '.dsb-sub{margin:0 0 12px;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.dsb-row{display:flex;gap:8px;margin:6px 0;align-items:flex-start}',
      '.dsb-k{flex:none;width:72px;color:var(--dsw-alias-label-tertiary)}',
      '.dsb-v{flex:1;min-width:0;word-break:break-all}',
      '.dsb-verdict{margin:10px 0;padding:9px 12px;border-radius:9px;font-size:12.5px}',
      '.dsb-verdict.ok{background:rgba(60,160,110,.14);color:var(--dsw-alias-label-primary)}',
      '.dsb-verdict.warn{background:rgba(200,150,40,.16);color:var(--dsw-alias-label-primary)}',
      '.dsb-verdict.bad{background:rgba(214,72,60,.14);color:var(--dsw-alias-state-error-primary)}',
      '.dsb-rollback{margin:6px 0 0;padding-left:18px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsb-recovery-list{max-height:38vh;overflow:auto;margin:10px 0 0;padding-left:18px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsb-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}',
      '.dsb-btn{height:30px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;cursor:pointer}',
      '.dsb-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.dsb-btn.danger{background:var(--dsw-alias-state-error-primary);color:#fff;border-color:transparent}',
      '.dsb-menu{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-state-error-primary);font:inherit;font-size:13px;text-align:left;cursor:pointer}',
      '.dsb-menu:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dsb-page{max-width:820px;padding:24px 28px 40px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6;overflow:auto;height:100%;box-sizing:border-box}',
      '.dsb-page h1{margin:0 0 6px;font-size:20px;font-weight:600}',
      '.dsb-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 6px}',
      '.dsb-head h1{margin:0;font-size:20px;font-weight:600}',
      '.dsb-page h2{margin:0 0 6px;font-size:15px;font-weight:600}',
      '.dsb-page p.intro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px}',
      '.dsb-count{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:10px 0 0}',
      '.dsb-search{display:flex;gap:8px;align-items:center;margin-top:10px}',
      '.dsb-search-input{flex:1;min-width:0;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;font-size:12.5px}',
      '.dsb-search-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsb-search-input:focus{outline:1px solid var(--dsw-alias-border-l1)}',
      '.dsb-list{display:flex;flex-direction:column;gap:8px;margin-top:12px}',
      '.dsb-item{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;display:flex;gap:12px;align-items:center}',
      '.dsb-item-main{flex:1;min-width:0}',
      '.dsb-item-actions{display:flex;gap:8px;flex:none}',
      '.dsb-btn.dangeroutline{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.dsb-item-title{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsb-item-meta{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-top:2px}',
      '.dsb-empty{color:var(--dsw-alias-label-tertiary);font-size:12.5px;margin-top:10px}',
      '.dsb-footrow{display:flex;justify-content:flex-end;align-items:center;gap:10px;margin-top:26px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsb-cache-label{font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.dsb-cache-label.bad{color:var(--dsw-alias-state-error-primary)}',
      '.dsb-cache-note{text-align:right;font-size:12px;margin-top:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsb-cache-note.bad{color:var(--dsw-alias-state-error-primary)}',
      '.dsb-btn.small{height:26px;padding:0 10px;font-size:12px}',
      '.dsb-card.wide{width:min(880px,100%)}',
      '.dsb-att-modal{width:min(880px,92vw)!important;max-width:min(880px,92vw)!important}',
      '.dsb-card{position:relative}',
      '.dsb-dlg-x{position:absolute;top:10px;right:12px;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:18px;line-height:1;cursor:pointer}',
      '.dsb-dlg-x:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dsb-att-head{display:flex;gap:10px;align-items:flex-start;margin:0 0 8px;padding:0 10px}',
      '.dsb-path{flex:1;min-width:0;padding-top:5px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
      '.dsb-att-head .dsb-btn{flex:none}',
      '.dsb-att-sum{margin:0 0 10px;padding:0 10px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsb-att-list{max-height:46vh;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px}',
      '.dsb-att-row{display:flex;gap:10px;align-items:baseline;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12.5px}',
      '.dsb-att-row:last-child{border-bottom:0}',
      '.dsb-att-row.orphan{background:rgba(200,150,40,.10)}',
      '.dsb-att-name{flex:1;min-width:0;word-break:break-all}',
      '.dsb-att-meta{flex:1.2;min-width:0;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
      '.dsb-att-size{flex:0 0 84px;text-align:right;color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.dsb-footrow.secondary{border-top:0;padding-top:0;margin-top:10px}',
      '.dsb-toast{position:fixed;right:20px;bottom:20px;z-index:1500;max-width:380px;padding:11px 15px;border-radius:10px;background:rgba(214,164,52,.96);color:#1c1404;font-size:13px;line-height:1.5;box-shadow:0 12px 32px rgba(0,0,0,.35);animation:dsb-toast-in .18s ease-out}',
      '@keyframes dsb-toast-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
    ].join('\n')

    /**
     * 右下角黄色提示：上次删除被中断，启动时已补完。
     * 6 秒后自动消失；不依赖宿主的 toast 接口，各版本行为一致。
     */
    function showRecoveryToast() {
      if (typeof document === 'undefined') return
      const el = document.createElement('div')
      el.className = 'dsb-toast'
      el.setAttribute('role', 'status')
      el.textContent = '上次删除会话时进程被意外中断，已重新完成删除'
      document.body.appendChild(el)
      setTimeout(() => { el.remove() }, 6000)
    }

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-dsb]') !== null) return
      const tag = document.createElement('style')
      tag.dataset.dsb = '1'
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let size = value
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return (size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)) + ' ' + units[unit]
    }

    /** 把时间戳写成 2026-11-08 22:40 这样。 */
    function formatTime(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return '—'
      const d = new Date(value)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }

    /** 会话菜单里那一行的图标（自绘，尺寸跟随菜单）。 */
    const trashGlyph = (size) => h('svg', {
      width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': 'true',
    }, [
      h('path', { key: 'lid', d: 'M2.6 4.2h10.8' }),
      h('path', { key: 'body', d: 'M4.2 4.2l.7 9.1h6.2l.7-9.1' }),
      h('path', { key: 'handle', d: 'M6.2 4.2V2.9h3.6v1.3' }),
    ])

    /* ── 侧边栏面板图标 ────────────────────────────────────────────── */

    /**
     * 面板图标。宿主自带的图标组件和「自动化任务」「插件」用的是同一套，
     * 所以优先用它，尺寸/描边/颜色天然一致；取不到时退回自绘。
     */
    function TrashPanelIcon({ size }) {
      const pixels = typeof size === 'number' ? size : 18
      if (PanelIcon) return h(PanelIcon, { size: pixels })
      return trashGlyph(pixels)
    }

    /* ── 会话菜单里的一行 ──────────────────────────────────────────── */

    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, purgeStore }) {
      // 宿主把菜单的开关状态作为 hook 发布；拿不到就退化成不自动收起。
      const pair = typeof useMenuOpenState === 'function' ? useMenuOpenState() : null
      const closeMenu = Array.isArray(pair) && typeof pair[1] === 'function' ? pair[1] : null

      const onSelect = () => {
        if (closeMenu) closeMenu(false)
        purgeStore.open({ sessionId, title: String(displayTitle || sessionId) })
      }

      // 文字和图标都用危险色。不依赖菜单组件是否支持 danger 属性，
      // 直接把两个子元素包成红色，换一个菜单实现也不会失效。
      const dangerStyle = { color: 'var(--dsw-alias-state-error-primary)' }
      const label = h('span', { style: dangerStyle }, '删除会话')
      const icon = h('span', { style: { ...dangerStyle, display: 'inline-flex' }, 'aria-hidden': 'true' }, trashGlyph(14))

      if (MenuItemButton) {
        return h(MenuItemButton, { icon, onSelect }, label)
      }
      return h('button', { type: 'button', className: 'dsb-menu', onClick: onSelect }, icon, label)
    }

    /* ── 删除确认框 ────────────────────────────────────────────────── */

    /**
     * 弹窗的键盘可达性。
     *
     *   · 打开时把焦点移到第一个可聚焦元素（删除弹窗里是「取消」）
     *   · Tab / Shift+Tab 只在弹窗内循环，不会跑到背后的页面
     *   · Esc 关闭
     *
     * onEscape 存进 ref：否则每次渲染都会重新绑定、把焦点抢回来。
     */
    function useFocusTrap(ref, onEscape) {
      const escapeRef = React.useRef(onEscape)
      React.useEffect(() => { escapeRef.current = onEscape }, [onEscape])
      React.useEffect(() => {
        const node = ref.current
        if (node === null || node === undefined) return undefined
        const selector = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
        const focusables = () => Array.from(node.querySelectorAll(selector))
        const first = focusables()[0]
        if (first !== undefined) first.focus()
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            escapeRef.current?.()
            return
          }
          if (event.key !== 'Tab') return
          const list = focusables()
          if (list.length === 0) return
          const firstEl = list[0]
          const lastEl = list[list.length - 1]
          if (event.shiftKey && document.activeElement === firstEl) {
            event.preventDefault()
            lastEl.focus()
          } else if (!event.shiftKey && document.activeElement === lastEl) {
            event.preventDefault()
            firstEl.focus()
          }
        }
        node.addEventListener('keydown', onKeyDown)
        return () => node.removeEventListener('keydown', onKeyDown)
      }, [ref])
    }

    function DeleteDialog({ purgeStore }) {
      const request = React.useSyncExternalStore(purgeStore.subscribe, purgeStore.getSnapshot)
      if (request === null) return null
      return h(DialogBody, { key: request.sessionId, request, purgeStore })
    }

    function DialogBody({ request, purgeStore }) {
      const [info, setInfo] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [done, setDone] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        callHost('/analyze', { sessionId: request.sessionId })
          .then((payload) => { if (alive) setInfo(payload) })
          .catch((reason) => { if (alive) setError(String(reason.message || reason)) })
        return () => { alive = false }
      }, [request.sessionId])

      const close = () => { if (!busy) purgeStore.close() }

      const cardRef = React.useRef(null)
      useFocusTrap(cardRef, close)

      const confirm = () => {
        setBusy(true)
        setError(null)
        callHost('/delete', { sessionId: request.sessionId, title: request.title, confirm: true })
          .then((payload) => setDone(payload))
          .catch((reason) => {
          const payload = reason && reason.payload ? reason.payload : null
          setError(payload && payload.rollback
            ? { message: String(reason.message || reason), rollback: payload.rollback }
            : String(reason.message || reason))
        })          .finally(() => setBusy(false))
      }

      const body = []
      if (done !== null) {
        const movedIds = done.attachments ? done.attachments.movedIds : 0
        const keptRows = done.attachments && Array.isArray(done.attachments.keptShared) ? done.attachments.keptShared : []
        body.push(h('p', { key: 'ok' }, '已移入 Windows 回收站。'))
        body.push(h('div', { key: 'v', className: 'dsb-verdict ok' },
          '会话目录' + (movedIds > 0 ? '、它独占的 ' + movedIds + ' 个附件' : '')
          + '和索引文件都进回收站了。7 天内可以在侧边栏的「回收站」里一键恢复；满 7 天后，这条删除记录本身也会被移进回收站。'))
        if (keptRows.length > 0) {
          body.push(h('div', { key: 'shared', className: 'dsb-verdict warn' },
            '有 ' + keptRows.length + ' 个附件仍被其他对话引用，已保留（未搬走）。'
            + '它们的摘要前 8 位：' + keptRows.map((row) => String(row.id).slice(0, 8)).join('、') + '。'))
        }
        if (done.movedAfterRelease > 0) {
          body.push(h('div', { key: 'late', className: 'dsb-verdict ok' },
            '另有 ' + done.movedAfterRelease + ' 个文件在删除后被重新写回，已补搬进回收站。'))
        }
        if (done.warning) body.push(h('div', { key: 'warn', className: 'dsb-verdict bad' }, done.warning))
        if (done.wasLive && !done.released) {
          body.push(h('div', { key: 'live-note', className: 'dsb-verdict warn', style: { marginTop: 8 } },
            '这个会话删除时还挂在页面里，而且没能从宿主内存里释放。'
            + '如果侧栏冒出一个叫「未分组」的分组、它还在那里面：文件已经进回收站了，点下面的「刷新页面」或重启 DSH 即可。'))
        }
        body.push(h('p', { key: 'reload', className: 'dsb-sub', style: { marginTop: 10 } },
          '如果侧栏里还看得到它，请点下面的「刷新页面」。'))
      } else {
        body.push(h('p', { key: 'title', className: 'dsb-title' }, '删除这个对话？'))
        body.push(h('p', { key: 'sub', className: 'dsb-sub' }, request.title))
        if (error !== null) {
          const message = typeof error === 'string' ? error : error.message
          body.push(h('div', { key: 'err', className: 'dsb-verdict bad' }, message))
          const rollback = typeof error === 'string' ? null : error.rollback
          if (rollback !== null && rollback !== undefined && Array.isArray(rollback.failed) && rollback.failed.length > 0) {
            body.push(h('ul', { key: 'rollback', className: 'dsb-rollback' },
              rollback.failed.map((row, index) => h('li', { key: String(index) },
                String(row.name || row.path || '') + '：' + String(row.reason || '原因未知')))))
          }
        }
        if (info === null && error === null) body.push(h('p', { key: 'load', className: 'dsb-sub' }, '正在读取…'))
        if (info !== null) {
          body.push(h('div', { key: 'dir', className: 'dsb-row' },
            h('span', { className: 'dsb-k' }, '目录'),
            h('span', { className: 'dsb-v' }, info.dir || '')))
          body.push(h('div', { key: 'size', className: 'dsb-row' },
            h('span', { className: 'dsb-k' }, '大小'),
            h('span', { className: 'dsb-v' }, formatBytes(info.bytes))))
          body.push(h('div', { key: 'cache', className: 'dsb-row' },
            h('span', { className: 'dsb-k' }, '索引文件'),
            h('span', { className: 'dsb-v' }, info.cacheExists ? '有，会一起移进回收站' : '没有（这个会话还没生成索引）')))
          if (info.attachmentCount > 0) {
            const kept = Array.isArray(info.keptShared) ? info.keptShared : []
            const exclusive = info.attachmentCount - kept.length
            const text = kept.length === 0
              ? info.attachmentCount + ' 个，会一并移进回收站'
              : exclusive + ' 个会移进回收站；' + kept.length + ' 个仍被其他对话引用，会保留'
                + '（' + kept.map((row) => String(row.id).slice(0, 8)).join('、') + '）'
            body.push(h('div', { key: 'att', className: 'dsb-row' },
              h('span', { className: 'dsb-k' }, '附件'),
              h('span', { className: 'dsb-v' }, text)))
          }
          if (info.workspaceTitle) {
            body.push(h('div', { key: 'ws', className: 'dsb-row' },
              h('span', { className: 'dsb-k' }, '工作区'),
              h('span', { className: 'dsb-v' }, info.workspaceTitle)))
          }
          body.push(h('div', { key: 'verdict', className: 'dsb-verdict ' + (info.deletable ? 'ok' : 'bad') },
            (info.verdict && info.verdict.text) || ''))
          if (info.deletable && info.open) {
            body.push(h('div', { key: 'open', className: 'dsb-verdict warn' },
              '这个会话仍被 DSH 加载在内存里（你打开过它），但当前没有执行中的任务，所以可以删。'
              + '如果想更稳妥，可以先切换到别的对话再回来删——那样它的内存实例会先被卸载。'))
          }
        }
      }

      const footer = done !== null
        ? [h('button', { key: 'reload', type: 'button', className: 'dsb-btn', onClick: () => window.location.reload() }, '刷新页面'),
           h('button', { key: 'close', type: 'button', className: 'dsb-btn', onClick: close }, '关闭')]
        : [h('button', { key: 'cancel', type: 'button', className: 'dsb-btn', disabled: busy, onClick: close }, '取消'),
           h('button', {
             key: 'confirm',
             type: 'button',
             className: 'dsb-btn danger',
             disabled: busy || info === null || !info.deletable,
             onClick: confirm,
           }, busy ? '正在删除…' : '删除')]

      return h('div', { className: 'dsb-overlay', onClick: (event) => { if (event.target === event.currentTarget) close() } },
        h('div', { className: 'dsb-card', role: 'dialog', 'aria-modal': 'true', ref: cardRef },
          body,
          h('div', { className: 'dsb-foot' }, footer)))
    }

    /* ── 附件仓库盘点的子页面 ──────────────────────────────────────── */

    /** 把过长的路径从中间省略，保留头尾。 */
    function elideMiddle(text, max) {
      const value = String(text || '')
      const limit = typeof max === 'number' ? max : 72
      if (value.length <= limit) return value
      const head = Math.ceil((limit - 1) * 0.62)
      const tail = limit - 1 - head
      return value.slice(0, head) + '…' + value.slice(value.length - tail)
    }

    function AttachmentsDialog({ attachmentsStore }) {
      const data = React.useSyncExternalStore(attachmentsStore.subscribe, attachmentsStore.getSnapshot)
      if (data === null) return null
      return h(AttachmentsBody, { key: String(data.total), data, attachmentsStore })
    }

    function AttachmentsBody({ data, attachmentsStore }) {
      const [meta, setMeta] = React.useState(data)
      const [armed, setArmed] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)

      React.useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), 6000)
        return () => clearTimeout(timer)
      }, [armed])

      const close = () => { if (!busy) attachmentsStore.close() }

      const openFolder = () => {
        // 成功不提示：窗口真的起来了，用户自己看得到。
        // 只有失败才说一句，否则就是「报了成功但什么都没发生」。
        callHost('/attachments/open', {})
          .catch((reason) => setNote({ tone: 'bad', text: '打不开资源管理器：' + String(reason.message || reason) }))
      }

      const clear = () => {
        if (!armed) {
          setArmed(true)
          setNote(null)
          return
        }
        setArmed(false)
        setBusy(true)
        setNote(null)
        callHost('/attachments/clear-orphans', { confirm: true })
          .then((payload) => {
            setNote({ tone: 'ok', text: payload.message || '已清理' })
            return callHost('/attachments', null)
          })
          .then((fresh) => setMeta(fresh))
          .catch((reason) => setNote({ tone: 'bad', text: '清理失败：' + String(reason.message || reason) }))
          .finally(() => setBusy(false))
      }

      const items = Array.isArray(meta.items) ? meta.items : []
      const rows = items.map((item, index) => {
        const label = item.names && item.names.length > 0
          ? item.names.join('、')
          : String(item.id).slice(0, 16) + '…'
        const owners = Array.isArray(item.sessions) && item.sessions.length > 0
          ? item.sessions.map((owner) => owner.title || owner.id).join('、')
          : '孤儿 · 没有任何会话引用'
        return h('div', {
          key: String(item.id) + ':' + index,
          className: 'dsb-att-row' + (item.orphan ? ' orphan' : ''),
        },
          h('div', { className: 'dsb-att-name', title: String(item.id) }, label),
          h('div', { className: 'dsb-att-meta', title: owners }, elideMiddle(owners, 46)),
          h('div', { className: 'dsb-att-size' }, formatBytes(item.bytes)))
      })

      const summary = '共 ' + meta.total + ' 个附件 · ' + formatBytes(meta.totalBytes)
        + (meta.orphanCount > 0
          ? '；其中 ' + meta.orphanCount + ' 个孤儿 · ' + formatBytes(meta.orphanBytes)
          : '；没有孤儿')

      const footer = []
      if (meta.orphanCount > 0) {
        footer.push(h('button', {
          key: 'clear',
          type: 'button',
          className: 'dsb-btn' + (armed ? ' danger' : ' dangeroutline'),
          disabled: busy,
          onClick: clear,
        }, busy ? '清理中…' : armed ? '确认清理 ' + meta.orphanCount + ' 个' : '清理孤儿'))
      }

      const content = [
        h('div', { key: 'head', className: 'dsb-att-head' },
          h('span', { className: 'dsb-path', title: meta.store }, elideMiddle(meta.store, 86)),
          h('button', { key: 'open', type: 'button', className: 'dsb-btn small', onClick: openFolder }, '打开文件夹')),
        h('p', { key: 'sum', className: 'dsb-att-sum' }, summary),
        note !== null
          ? h('div', { key: 'note', className: 'dsb-verdict ' + note.tone, style: { marginTop: 0, marginBottom: 10 } }, note.text)
          : null,
        h('div', { key: 'list', className: 'dsb-att-list' }, rows),
        h('p', { key: 'hint', className: 'dsb-sub', style: { marginTop: 10, marginBottom: 0 } },
          '「孤儿」= 没有任何现存会话的结构化引用。附件按内容去重、全局共享，所以一个附件可能被多个会话引用。'),
      ]

      // 优先用宿主自带的 Modal：右上角自带关闭叉、留白和字号跟主界面一致。
      if (NativeModal) {
        return h(NativeModal, {
          open: true,
          title: '附件仓库',
          closeLabel: '关闭',
          onClose: close,
          className: 'dsb-att-modal',
          footer: footer.length > 0 ? footer : undefined,
        }, content)
      }

      // 退路：自绘弹层（同样把关闭放在右上角）。
      return h('div', { className: 'dsb-overlay', onClick: (event) => { if (event.target === event.currentTarget) close() } },
        h('div', { className: 'dsb-card wide', role: 'dialog', 'aria-modal': 'true' },
          h('button', { type: 'button', className: 'dsb-dlg-x', 'aria-label': '关闭', onClick: close }, '×'),
          content,
          footer.length > 0 ? h('div', { className: 'dsb-foot' }, footer) : null))
    }

    /* ── 侧边栏那一页：已删除的会话 + 图片缓存 + 附件仓库 ─────────── */

    function BinPage({ attachmentsStore }) {
      const [entries, setEntries] = React.useState(null)
      const [listError, setListError] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [note, setNote] = React.useState(null)
      const [query, setQuery] = React.useState('')

      const [cache, setCache] = React.useState(null)
      const [cacheError, setCacheError] = React.useState(null)
      const [armed, setArmed] = React.useState(false)
      const [cacheBusy, setCacheBusy] = React.useState(false)
      const [cacheNote, setCacheNote] = React.useState(null)

      // 「彻底删除」按行独立上膛，6 秒内不再点就自动取消。
      const [forgetArmed, setForgetArmed] = React.useState('')

      // 附件仓库盘点的结果摘要（详情在弹层里）
      const [attachBusy, setAttachBusy] = React.useState(false)
      const [attachSummary, setAttachSummary] = React.useState(null)

      const loadList = React.useCallback(() => {
        callHost('/list', null)
          .then((payload) => { setEntries(payload.entries || []); setListError(null) })
          .catch((reason) => { setListError(String(reason.message || reason)); setEntries([]) })
      }, [])

      const loadCache = React.useCallback(() => {
        callHost('/cache', null)
          .then((payload) => { setCache(payload); setCacheError(null) })
          .catch((reason) => { setCacheError(String(reason.message || reason)); setCache(null) })
      }, [])

      React.useEffect(() => { loadList(); loadCache() }, [loadList, loadCache])

      // 「清理」要点两下：第一下上膛，6 秒内不再点就自动取消。
      React.useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), 6000)
        return () => clearTimeout(timer)
      }, [armed])

      React.useEffect(() => {
        if (forgetArmed === '') return undefined
        const timer = setTimeout(() => setForgetArmed(''), 6000)
        return () => clearTimeout(timer)
      }, [forgetArmed])

      const restore = (sid) => {
        setBusy(sid)
        setNote(null)
        callHost('/restore', { sessionId: sid })
          .then((payload) => {
            if (payload.reattached) {
              setNote({
                tone: 'ok',
                text: payload.positionRestored
                  ? '已恢复到原来的工作区，位置也和删除前一致。刷新页面后就能看到它。'
                  : '已恢复到原来的工作区，但位置没能放回原处（它后面那个会话可能已经被删了）。',
                reload: true,
              })
            } else {
              setNote({
                tone: 'bad',
                text: '文件已经回到磁盘上的原位置，但没能挂回工作区' + (payload.attachError ? '：' + payload.attachError : '。'),
                reload: false,
              })
            }
            loadList()
          })
          .catch((reason) => setNote({ tone: 'bad', text: '恢复失败：' + String(reason.message || reason), reload: false }))
          .finally(() => setBusy(''))
      }

      const clearCache = () => {
        if (!armed) {
          setArmed(true)
          setCacheNote(null)
          return
        }
        setArmed(false)
        setCacheBusy(true)
        setCacheNote(null)
        callHost('/cache/clear', { confirm: true })
          .then((payload) => {
            setCacheNote({ tone: 'ok', text: payload.message || '已清理' })
            loadCache()
          })
          .catch((reason) => setCacheNote({ tone: 'bad', text: '清理失败：' + String(reason.message || reason) }))
          .finally(() => setCacheBusy(false))
      }

      // 盘点附件仓库：结果直接交给弹层展示。
      const checkAttachments = () => {
        setAttachBusy(true)
        callHost('/attachments', null)
          .then((payload) => {
            setAttachSummary(payload.orphanCount === 0
              ? '没有孤儿（共 ' + payload.total + ' 个）'
              : payload.orphanCount + ' 个孤儿 · ' + formatBytes(payload.orphanBytes))
            attachmentsStore.open(payload)
          })
          .catch((reason) => {
            setAttachSummary('检查失败')
            setNote({ tone: 'bad', text: '附件盘点失败：' + String(reason.message || reason), reload: false })
          })
          .finally(() => setAttachBusy(false))
      }

      const forget = (sid) => {
        if (forgetArmed !== sid) {
          setForgetArmed(sid)
          setNote(null)
          return
        }
        setForgetArmed('')
        setBusy(sid)
        setNote(null)
        callHost('/forget', { sessionId: sid, confirm: true })
          .then((payload) => {
            setNote({ tone: 'ok', text: payload.message || '删除记录已移进回收站。', reload: false })
            loadList()
          })
          .catch((reason) => setNote({ tone: 'bad', text: '彻底删除失败：' + String(reason.message || reason), reload: false }))
          .finally(() => setBusy(''))
      }

      // 搜索：在已加载的列表里按标题 / 会话 id 过滤，不发请求。
      const keyword = query.trim().toLowerCase()
      const matched = (entries || []).filter((entry) => {
        if (keyword === '') return true
        return String(entry.title || '').toLowerCase().includes(keyword)
          || String(entry.sid || '').toLowerCase().includes(keyword)
      })

      const rows = matched.map((entry) => h('div', { key: entry.sid, className: 'dsb-item' },
        h('div', { className: 'dsb-item-main' },
          h('div', { className: 'dsb-item-title' }, entry.title || entry.sid),
          h('div', { className: 'dsb-item-meta' },
            '删除于 ' + formatTime(entry.deletedAt)
            + ' · ' + (entry.daysLeft > 0 ? '还有 ' + entry.daysLeft + ' 天可恢复' : '保留期已过')
            + ' · ' + (entry.inBin ? '文件在回收站里' : '文件已回到原位'))),
        h('div', { className: 'dsb-item-actions' },
          h('button', {
            type: 'button',
            className: 'dsb-btn',
            disabled: busy !== '' || entry.daysLeft <= 0 || !entry.inBin,
            onClick: () => restore(entry.sid),
          }, busy === entry.sid ? '恢复中…' : '恢复'),
          h('button', {
            type: 'button',
            className: 'dsb-btn' + (forgetArmed === entry.sid ? ' danger' : ' dangeroutline'),
            disabled: busy !== '',
            title: '把这条删除记录现在移进回收站：页面不再显示它，这个会话也就无法再从这里恢复',
            onClick: () => forget(entry.sid),
          }, forgetArmed === entry.sid ? '确认彻底删除' : '彻底删除'))))

      const cacheSize = cache && cache.exists ? formatBytes(cache.bytes) : '空'

      return h('div', { className: 'dsb-page' },
        h('div', { className: 'dsb-head' },
          h('h1', null, '回收站'),
          h('button', {
            type: 'button',
            className: 'dsb-btn small',
            title: '重新加载当前页面（DSH 桌面版没有绑定 F5 / Ctrl+R，这里是唯一的内置刷新入口）',
            onClick: () => window.location.reload(),
          }, '刷新页面')),
        h('p', { className: 'intro' },
          '这里列出本插件删除的对话。它们的会话目录、索引文件和相关附件都在 Windows 回收站里，7 天内点「恢复」就能放回原来的工作区和原位置；满 7 天后，这台机器上的删除记录本身也会被移进回收站，届时不再支持在这里恢复。'),
        entries !== null
          ? h('p', { className: 'dsb-count' },
              keyword === ''
                ? '共 ' + entries.length + ' 条'
                : '匹配 ' + matched.length + ' / ' + entries.length + ' 条')
          : null,
        entries !== null && entries.length > 0
          ? h('div', { className: 'dsb-search' },
              h('input', {
                type: 'search',
                className: 'dsb-search-input',
                placeholder: '按标题或会话 id 搜索…',
                value: query,
                onChange: (event) => setQuery(event.target.value),
                'aria-label': '搜索已删除的对话',
              }),
              query !== ''
                ? h('button', {
                    type: 'button',
                    className: 'dsb-btn small',
                    title: '清空搜索',
                    onClick: () => setQuery(''),
                  }, '清空')
                : null)
          : null,
        listError !== null ? h('div', { className: 'dsb-verdict bad', style: { marginTop: 10 } }, listError) : null,
        note !== null ? h('div', { className: 'dsb-verdict ' + note.tone, style: { marginTop: 10 } },
          note.text,
          note.reload ? h('button', {
            type: 'button',
            className: 'dsb-btn',
            style: { marginLeft: 10, height: 24 },
            onClick: () => window.location.reload(),
          }, '刷新页面') : null) : null,
        entries === null ? h('p', { className: 'dsb-empty' }, '正在读取…') : null,
        entries !== null && rows.length === 0
          ? h('p', { className: 'dsb-empty' },
              keyword === '' ? '目前没有已删除的对话。' : '没有匹配的已删除对话。')
          : null,
        h('div', { className: 'dsb-list' }, rows),

        // 图片缓存：只占右下角一小块，不抢列表的位置。
        cacheNote !== null
          ? h('div', { className: 'dsb-cache-note' + (cacheNote.tone === 'bad' ? ' bad' : '') }, cacheNote.text)
          : null,
        h('div', { className: 'dsb-footrow' },
          cacheError !== null
            ? h('span', { className: 'dsb-cache-label bad' }, '图片缓存读取失败')
            : h('span', {
                className: 'dsb-cache-label',
                title: (cache && cache.exists ? cache.files + ' 个文件\n' : '')
                  + (cache && cache.path ? cache.path + '\n' : '')
                  + '这里只统计「需要缩放或重新编码」的图片派生版本。\n'
                  + '尺寸和体积本来就符合模型要求的图片会被原样发送，不产生缓存文件，\n'
                  + '所以发图不等于这里会变大。',
              }, '图片缓存 ' + (cache === null ? '…' : cacheSize)),
          h('button', {
            type: 'button',
            className: 'dsb-btn small' + (armed ? ' danger' : ''),
            disabled: cacheBusy || cache === null || !cache.exists || cache.files === 0,
            title: '把图片缓存目录移进 Windows 回收站（不是永久删除）',
            onClick: clearCache,
          }, cacheBusy ? '清理中…' : armed ? '确认清理' : '清理')),

        // 附件仓库盘点：列出每个附件、大小、被谁引用，以及谁没人引用。
        h('div', { className: 'dsb-footrow secondary' },
          h('span', {
            className: 'dsb-cache-label',
            title: '扫描整个附件仓库，列出每个附件被哪些会话引用。\n没有任何会话引用的就是孤儿，可以移进回收站。',
          }, '孤儿附件' + (attachSummary === null ? '' : ' ' + attachSummary)),
          h('button', {
            type: 'button',
            className: 'dsb-btn small',
            disabled: attachBusy,
            onClick: checkAttachments,
          }, attachBusy ? '检查中…' : attachSummary === null ? '检查' : '重新检查')))
    }

    /* ── 启动补完：自动搬失败时，交给用户手动处理 ──────────────────── */

    function RecoveryDialog({ recoveryStore }) {
      const data = React.useSyncExternalStore(recoveryStore.subscribe, recoveryStore.getSnapshot)
      if (data === null) return null
      return h(RecoveryBody, { key: 'recovery', data, recoveryStore })
    }

    function RecoveryBody({ data, recoveryStore }) {
      const [blocked, setBlocked] = React.useState(data)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const cardRef = React.useRef(null)

      const files = []
      for (const entry of blocked) {
        for (const file of entry.files) files.push(file)
      }

      const close = () => { if (!busy) recoveryStore.close() }
      useFocusTrap(cardRef, close)

      // 忽略：放弃这次删除，宿主会把清单当临时文件删掉
      const ignore = () => {
        setBusy(true)
        setError(null)
        callHost('/recovery/ignore', {})
          .then(() => recoveryStore.close())
          .catch((reason) => setError(String(reason.message || reason)))
          .finally(() => setBusy(false))
      }

      // 已删除：重新核对清单上的文件是否还在原位，还在的留在列表里
      const confirmDone = () => {
        setBusy(true)
        setError(null)
        callHost('/recovery/retry', {})
          .then((payload) => {
            const next = Array.isArray(payload.blocked) ? payload.blocked : []
            if (next.length === 0) {
              recoveryStore.close()
              return
            }
            setBlocked(next)
          })
          .catch((reason) => setError(String(reason.message || reason)))
          .finally(() => setBusy(false))
      }

      return h('div', { className: 'dsb-overlay' },
        h('div', { className: 'dsb-card wide', role: 'dialog', 'aria-modal': 'true', ref: cardRef },
          h('p', { className: 'dsb-title' }, '上次删除没有完成'),
          h('p', { className: 'dsb-sub' },
            '上次删除会话时进程被意外中断，未能将下列文件移进回收站，需手动操作。'),
          h('ul', { className: 'dsb-recovery-list' },
            files.map((file, index) => h('li', { key: String(index), title: String(file.path || '') }, String(file.name || file.path || '')))),
          error !== null
            ? h('div', { className: 'dsb-verdict bad', style: { marginTop: 10 } }, error)
            : null,
          h('p', { className: 'dsb-sub', style: { marginTop: 10 } },
            '在文件资源管理器里把这些文件移进回收站后点「已删除」重新核对；点「忽略」则放弃这次删除。'),
          h('div', { className: 'dsb-foot' },
            h('button', { type: 'button', className: 'dsb-btn', disabled: busy, onClick: ignore }, '忽略'),
            h('button', { type: 'button', className: 'dsb-btn danger', disabled: busy, onClick: confirmDone },
              busy ? '核对中…' : '已删除'))))
    }

    /* ── 挂载 ──────────────────────────────────────────────────────── */

    function apply(ctx) {
      ensureStyle()
      const purgeStore = createStore()
      const attachmentsStore = createStore()
      const recoveryStore = createStore()
      const slots = ctx.slots

      // 左侧边栏的一项：图标 + 标题，和「插件」「自动化任务」同级。
      // order 15 让它排在「自动化任务」（10）之后、「更多」溢出菜单之前。
      slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 15,
        label: () => '回收站',
      }, TrashPanelIcon))

      // 点开这一项时主区域显示的内容。
      slots.inject('main', () => slots.register({
        name: 'main',
        key: PANEL_ID,
        inject: () => ({ attachmentsStore }),
      }, BinPage))

      // 会话「⋯」菜单：官方条目的 order 是 pin 100 / rename 200 / fork 300 /
      // archive 400 / session-id 450。用 410 紧跟在「归档会话」下面。
      slots.inject('sidebar.workspaces.session.menu.item', () => slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'recyclebin-delete',
        order: 410,
        inject: () => ({ purgeStore }),
      }, DeleteSessionMenuItem))

      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'recyclebin-dialog',
        inject: () => ({ purgeStore }),
      }, DeleteDialog))

      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'recyclebin-attachments',
        inject: () => ({ attachmentsStore }),
      }, AttachmentsDialog))

      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'recyclebin-recovery',
        inject: () => ({ recoveryStore }),
      }, RecoveryDialog))

      // 启动补完删除：界面加载后拉一次。
      //   自动搬仍有残留 → 弹窗让用户手动处理
      //   全部补完       → 右下角提示 6 秒
      void (async () => {
        try {
          const payload = await callHost('/recovery', null)
          const blocked = payload && Array.isArray(payload.blocked) ? payload.blocked : []
          if (blocked.length > 0) {
            recoveryStore.open(blocked)
            return
          }
          const recovery = payload ? payload.recovery : null
          if (recovery === null || recovery === undefined || recovery.count <= 0) return
          showRecoveryToast()
          await callHost('/recovery/ack', {})
        } catch {
          // 拿不到就算了，这只是提示，不影响功能
        }
      })()
    }

    return { name: NS, inject: ['slots'], apply }
  },
})
