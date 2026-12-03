/**
 * dsh-zentao-bugfix — 浏览器半边。
 *
 * 手写的 lazy-CJS factory 产物（形态对齐本仓库其它插件的 client.js）：
 * 只 `require('react')` 这一个平台基座模块，**不做任何跨文件 import** ——
 * 客户端 bundle 的物化路径是 `/plugins/??…`，相对导入在那里不可靠。
 *
 * 职责两件（刻意保持最小）：
 * 1. 在右侧 Sidebar 注册 tab 类型 `zentaoBugfix`，并在「打开新面板」的引导列表里露脸；
 * 2. 注册它的正文：一个 iframe，地址是本插件的 `<mountPath>/panel`。
 *
 * 面板里的一切（配置、登录、Bug 列表、投递、确认/完成）都跑在那张独立页面里，
 * 通过同源 HTTP 与宿主半边对话 —— 这样样式、滚动与生命周期都与外壳隔离，
 * 也不会因为面板改动而牵动客户端 bundle 的重载。
 */
window.__ModuleLoader__.load({
  id: 'dsh-zentao-bugfix',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = null
    try {
      React = require('react')
    } catch (error) {
      React = null
    }

    var h = React ? React.createElement : null

    /** 客户端构建标识：排查「改动没生效」时先看 console 里的这个值。 */
    var CLIENT_VERSION = '2026-10-22.1'
    globalThis.__DSH_ZENTAO_BUGFIX_CLIENT__ = CLIENT_VERSION

    /** Host 通过 boot.js 下发的载荷。 */
    var boot = globalThis.__DSH_ZENTAO_BUGFIX__
    if (boot === null || typeof boot !== 'object') boot = {}
    var MOUNT = typeof boot.mountPath === 'string' && boot.mountPath !== '' ? boot.mountPath : '/dsh-zentao-bugfix'
    var TAB_LABEL = typeof boot.tabLabel === 'string' && boot.tabLabel !== '' ? boot.tabLabel : '禅道 Bug'

    /**
     * iframe 与外壳之间的输入框桥。
     *
     * 面板（iframe 里那张页面）**不能**直接碰会话输入框：那是外壳的 React 状态。
     * 它只能把文案 postMessage 过来，由这边的 `inputActions` 写进当前会话的草稿。
     *
     * 为什么用 `setDraft` / `insertText` 而不是 `submit()`：用户要的是
     * 「把 Bug 内容放到输入框里，自己看一眼再按回车」—— 自动发出去是另一件事。
     */
    var BRIDGE_CHANNEL = 'dsh-zentao-bugfix'

    /** 只登记已提交挂载的 iframe；每份输入框快照只属于它所在的会话。 */
    var mountedPanels = new Set()

    function findEditor(source, sessionId) {
      var found = null
      mountedPanels.forEach(function (entry) {
        if (entry.frame !== null && entry.frame.isConnected === true
          && entry.frame.contentWindow === source && entry.sessionId === sessionId) found = entry
      })
      return found
    }

    /**
     * 把一段文案放进当前会话的输入框。
     *
     * 草稿为空就整段写入；已有内容就插到光标处（`insertText` 是带修订号的插入，
     * 不会像 `setDraft` 那样把用户正在写的东西抹掉）。
     *
     * @returns {{ ok: boolean, mode?: string, reason?: string }}
     */
    function fillDraft(editor, text) {
      var actions = editor.actions
      if (editor.sessionId === '' || actions === null) {
        return { ok: false, reason: '这个面板不在会话里，拿不到输入框（请从某个会话的右侧栏打开）' }
      }
      try {
        var current = typeof editor.draft === 'string' ? editor.draft : ''
        if (current.trim() === '' && typeof actions.setDraft === 'function') {
          actions.setDraft(text)
          return { ok: true, mode: 'replace' }
        }
        if (typeof actions.captureInsertion === 'function' && typeof actions.insertText === 'function') {
          var span = actions.captureInsertion()
          if (actions.insertText('\n\n' + text, span) === true) return { ok: true, mode: 'append' }
        }
        return { ok: false, reason: '输入框里已经有内容，而且刚刚又变过：请清空后再点一次' }
      } catch (error) {
        return { ok: false, reason: String(error !== null && error !== undefined && error.message ? error.message : error) }
      }
    }

    /** 面板 → 外壳：填输入框；外壳 → 面板：回执（面板据此显示成功还是失败）。 */
    function installInputBridge() {
      if (typeof globalThis.addEventListener !== 'function') return function () {}

      function onMessage(event) {
        if (event === null || typeof event !== 'object') return
        // opaque origin 也会序列化成 'null'，所以 origin 相等不足以认定是自己的面板。
        if (event.origin !== globalThis.location.origin) return
        if (event.source === null || event.source === undefined) return
        if (typeof event.source.postMessage !== 'function') return
        var data = event.data
        if (data === null || typeof data !== 'object' || data.channel !== BRIDGE_CHANNEL) return
        if (data.type !== 'fill-input' || typeof data.text !== 'string') return
        if (typeof data.requestId !== 'string' || data.requestId === '' || typeof data.sessionId !== 'string') return
        var editor = findEditor(event.source, data.sessionId)
        if (editor === null) return

        var result = fillDraft(editor, data.text)
        event.source.postMessage({
          channel: BRIDGE_CHANNEL,
          type: 'fill-input-result',
          requestId: data.requestId,
          sessionId: editor.sessionId,
          ok: result.ok === true,
          mode: result.mode,
          reason: result.reason,
        // 'null' 不是合法 targetOrigin；只向上面已核对的精确 contentWindow 回执。
        }, event.origin === 'null' ? '*' : event.origin)
      }

      globalThis.addEventListener('message', onMessage)
      return function () {
        globalThis.removeEventListener('message', onMessage)
        mountedPanels.clear()
      }
    }

    /**
     * 面板正文：一个铺满的 iframe。
     *
     * 关键一件事：把**当前会话 id** 传给面板。
     * `sidebar.right.pane.tab` 是 session scope 的 slot，所以组件能直接拿到 `sessionId` ——
     * 用户看到的「投给当前会话」就是它。
     *
     * `key` 绑在 sessionId 上：切换会话时 iframe 重新挂载，面板不会拿着上一个会话的 id 继续用。
     */
    function ZentaoBugfixPanel(props) {
      var safe = props !== null && props !== undefined ? props : {}
      var sessionId = typeof safe.sessionId === 'string' ? safe.sessionId : ''
      // `useInput` 在 session scope 一定有；拿不到就退化成「只能提示、不能填」。
      var draft = typeof safe.useInput === 'function'
        ? safe.useInput(function (snapshot) { return snapshot === null || snapshot === undefined ? '' : snapshot.draft })
        : null
      var editor = {
        frame: null,
        sessionId: sessionId,
        actions: safe.inputActions !== null && typeof safe.inputActions === 'object' ? safe.inputActions : null,
        draft: typeof draft === 'string' ? draft : null,
      }

      var src = MOUNT + '/panel' + (sessionId === '' ? '' : '?session=' + encodeURIComponent(sessionId))
      return h('div', { style: { width: '100%', height: '100%', minHeight: 0 } },
        h('iframe', {
          key: sessionId,
          // React 在提交挂载后才调用 ref；重渲染/切会话/关闭时先用 null 撤掉旧快照。
          ref: function (frame) {
            mountedPanels.delete(editor)
            editor.frame = frame
            if (frame !== null) mountedPanels.add(editor)
          },
          title: TAB_LABEL,
          src: src,
          style: { width: '100%', height: '100%', border: '0', display: 'block', background: 'transparent' },
        }))
    }

    function apply(ctx) {
      if (!React) return

      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: 'dsh-zentao-bugfix',
          kind: 'zentaoBugfix',
          priority: 'extension',
          title: function () { return TAB_LABEL },
          guide: [{
            id: 'zentao-bugfix',
            order: 30,
            title: function () { return TAB_LABEL },
            description: function () {
              return '看禅道 Bug、一键把内容填进当前会话的输入框，并在面板上确认 / 完成'
            },
          }],
        })
      }, 'dsh-zentao-bugfix: tab 类型')

      ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: 'dsh-zentao-bugfix',
          }, ZentaoBugfixPanel)
        })
      }, 'dsh-zentao-bugfix: 面板正文')

      ctx.effect(function () {
        return installInputBridge()
      }, 'dsh-zentao-bugfix: 输入框桥')
    }

    exports.apply = apply
    exports.inject = ['slots', 'sidebarRightTabs']
    exports.version = CLIENT_VERSION
    return module.exports
  },
})
