import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 浏览器半边的测试：在 Node 里搭一个最小的 `window.__ModuleLoader__` + fake ctx，
 * 把 client.js 真的加载一遍，验证 tab 注册与面板正文。
 */

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 极简 React 替身：createElement 记录类型与 props，供组件函数直接调用。 */
function createReactStub() {
  return {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children: children.length === 0 ? undefined : children } }
    },
  }
}

function loadClient({ boot = {}, react = createReactStub(), origin = ORIGIN, href = origin + '/' } = {}) {
  const source = readFileSync(join(PACKAGE_ROOT, 'client.js'), 'utf8')
  const registered = new Map()
  const previousLoader = globalThis.__ModuleLoader__
  const previousBoot = globalThis.__DSH_ZENTAO_BUGFIX__
  const windowStub = createWindowStub()
  const previousAdd = globalThis.addEventListener
  const previousRemove = globalThis.removeEventListener
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')

  globalThis.__ModuleLoader__ = {
    load(entry) {
      if (registered.has(entry.id)) throw new Error('重复注册：' + entry.id)
      registered.set(entry.id, entry)
    },
  }
  globalThis.__DSH_ZENTAO_BUGFIX__ = boot
  // client.js 的输入框桥挂的是 window 的 message 监听：这里换成可驱动的替身。
  globalThis.addEventListener = windowStub.addEventListener
  globalThis.removeEventListener = windowStub.removeEventListener
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin, href, search: '' },
  })

  const factory = new Function('window', 'globalThis', source + '\n;return window.__ModuleLoader__;')
  factory(globalThis, globalThis)
  const entry = registered.get('dsh-zentao-bugfix')
  if (entry === undefined) throw new Error('client.js 没有注册 dsh-zentao-bugfix')

  const exports = entry.factory((id) => {
    if (id === 'react') return react
    throw new Error('未知的基座模块：' + id)
  })

  const restore = () => {
    globalThis.__ModuleLoader__ = previousLoader
    globalThis.__DSH_ZENTAO_BUGFIX__ = previousBoot
    globalThis.addEventListener = previousAdd
    globalThis.removeEventListener = previousRemove
    if (previousLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', previousLocation)
    delete globalThis.__DSH_ZENTAO_BUGFIX_CLIENT__
  }

  return { exports, registered, restore, windowStub }
}

const ORIGIN = 'http://127.0.0.1:3080'

/** fake window：只实现 addEventListener / removeEventListener / 手动派发。 */
function createWindowStub() {
  const listeners = new Map()
  return {
    addEventListener(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
    },
    removeEventListener(name, handler) {
      const list = listeners.get(name) ?? []
      const at = list.indexOf(handler)
      if (at >= 0) list.splice(at, 1)
    },
    dispatch(name, event) {
      for (const handler of [...(listeners.get(name) ?? [])]) handler(event)
    },
    count(name) {
      return (listeners.get(name) ?? []).length
    },
  }
}

/** 记录 side-effect 的 fake ctx。 */
function createCtx() {
  const tabs = []
  const registrations = []
  const injected = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
    sidebarRightTabs: {
      register(entry) {
        tabs.push(entry)
        return () => {}
      },
    },
    slots: {
      inject(key, callback) {
        injected.push(key)
        callback()
      },
      register(entry, component) {
        registrations.push({ entry, component })
        return () => {}
      },
    },
  }
  return { ctx, tabs, registrations, injected, disposers }
}

test('client.js：注册 dsh-zentao-bugfix，声明 slots 与 sidebarRightTabs', () => {
  const { exports, registered, restore } = loadClient()
  try {
    assert.equal(registered.has('dsh-zentao-bugfix'), true)
    assert.equal(typeof exports.apply, 'function')
    assert.deepEqual(exports.inject, ['slots', 'sidebarRightTabs'])
    assert.equal(typeof exports.version, 'string')
  } finally {
    restore()
  }
})

test('apply：注册 tab 类型与引导条目（用户能在右侧栏找到它）', () => {
  const { exports, restore } = loadClient()
  try {
    const { ctx, tabs } = createCtx()
    exports.apply(ctx)

    assert.equal(tabs.length, 1)
    assert.equal(tabs[0].id, 'dsh-zentao-bugfix')
    assert.equal(tabs[0].kind, 'zentaoBugfix')
    assert.equal(tabs[0].title(), '禅道 Bug')
    assert.equal(tabs[0].guide[0].id, 'zentao-bugfix')
    assert.match(tabs[0].guide[0].description(), /输入框/)
    assert.equal(typeof tabs[0].guide[0].title(), 'string')
  } finally {
    restore()
  }
})

test('apply：面板正文挂在 sidebar.right.pane.tab 上，是一个指向 /panel 的 iframe', () => {
  const { exports, restore } = loadClient({ boot: { mountPath: '/my-mount', tabLabel: 'Bug 面板' } })
  try {
    const { ctx, registrations, injected } = createCtx()
    exports.apply(ctx)

    assert.deepEqual(injected, ['sidebar.right.pane.tab'])
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].entry.name, 'sidebar.right.pane.tab')
    assert.equal(registrations[0].entry.key, 'dsh-zentao-bugfix')

    // 直接调用组件函数：应该是一个铺满的 iframe，src 指到面板页
    const tree = registrations[0].component({})
    assert.equal(tree.props.style.height, '100%')
    const [iframe] = tree.props.children
    assert.equal(iframe.type, 'iframe')
    assert.equal(iframe.props.src, '/my-mount/panel')
    assert.equal(iframe.props.title, 'Bug 面板')
  } finally {
    restore()
  }
})

test('当前会话 id 随 iframe 地址一起传给面板（「发给当前会话」就是靠它）', () => {
  const { exports, restore } = loadClient({ boot: { mountPath: '/m' } })
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const component = registrations[0].component

    const [withSession] = component({ sessionId: 's-abc-123' }).props.children
    assert.equal(withSession.props.src, '/m/panel?session=s-abc-123')
    // key 绑在会话上：切会话时 iframe 重新挂载，不会拿着上一个会话的 id 继续用
    assert.equal(withSession.props.key, 's-abc-123')

    // 会话 id 里有需要转义的字符时也不能把地址拼坏
    const [escaped] = component({ sessionId: 'a b&c' }).props.children
    assert.equal(escaped.props.src, '/m/panel?session=a%20b%26c')
  } finally {
    restore()
  }
})

test('拿不到会话 id 时仍然把面板开出来：面板自己会说「没识别到当前会话」', () => {
  const { exports, restore } = loadClient({ boot: { mountPath: '/m' } })
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const component = registrations[0].component

    for (const props of [{}, { sessionId: undefined }, { sessionId: '' }, { sessionId: 42 }, null]) {
      const [iframe] = component(props ?? {}).props.children
      assert.equal(iframe.props.src, '/m/panel', 'props=' + JSON.stringify(props))
    }
  } finally {
    restore()
  }
})

test('boot 载荷缺失时回退到默认挂载点与默认 tab 名（boot.js 没跑到也不该白屏）', () => {
  const { exports, restore } = loadClient({ boot: undefined })
  try {
    const { ctx, tabs, registrations } = createCtx()
    exports.apply(ctx)
    assert.equal(tabs[0].title(), '禅道 Bug')
    const [iframe] = registrations[0].component({}).props.children
    assert.equal(iframe.props.src, '/dsh-zentao-bugfix/panel')
  } finally {
    restore()
  }
})

test('react 基座不可用时安静退出，不抛错炸掉客户端加载', () => {
  const { exports, restore } = loadClient({ react: null })
  try {
    const { ctx, tabs, registrations } = createCtx()
    exports.apply(ctx)
    assert.equal(tabs.length, 0)
    assert.equal(registrations.length, 0)
  } finally {
    restore()
  }
})

// ---------------------------------------------------------------- 输入框桥

/** 模拟 React commit 的 iframe ref；仅 render 不应把输入框能力交给消息桥。 */
function mountPanel(registrations, { sessionId = 's-1', draft = '', actions } = {}) {
  const calls = { setDraft: [], insertText: [] }
  const inputActions = actions === undefined ? {
    setDraft(text) { calls.setDraft.push(text) },
    captureInsertion() { return { rev: 1 } },
    insertText(text, span) { calls.insertText.push([text, span]); return true },
  } : actions
  const [iframe] = registrations[0].component({
    sessionId,
    inputActions,
    useInput: (selector) => selector({ draft }),
  }).props.children
  const replies = []
  const source = { postMessage(payload, targetOrigin) { replies.push({ payload, targetOrigin }) } }
  const frame = { contentWindow: source, isConnected: true }
  iframe.props.ref(frame)
  return {
    ...calls, iframe, replies, source, frame, sessionId,
    unmount() { iframe.props.ref(null); frame.isConnected = false },
  }
}

/** 面板发一条请求；允许单独伪造 source/session，用于验证不能串到别的会话。 */
function sendFill(windowStub, panel, {
  text = '修 #101', origin = ORIGIN, channel = 'dsh-zentao-bugfix', requestId = 'r-1',
  sessionId = panel.sessionId, source = panel.source,
} = {}) {
  const previous = panel.replies.length
  windowStub.dispatch('message', {
    origin,
    data: { channel, type: 'fill-input', requestId, sessionId, text },
    source,
  })
  return panel.replies.slice(previous)
}

test('输入框桥：草稿为空时整段写入，并回执告诉面板成功了', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    assert.equal(windowStub.count('message'), 1, 'apply 要挂上 message 监听')

    const calls = mountPanel(registrations, { draft: '' })
    const replies = sendFill(windowStub, calls, { text: '【禅道 Bug #101】按钮点不动' })

    assert.deepEqual(calls.setDraft, ['【禅道 Bug #101】按钮点不动'])
    assert.equal(calls.insertText.length, 0, '草稿为空时不该走插入')
    assert.equal(replies.length, 1)
    assert.deepEqual(replies[0], {
      payload: { channel: 'dsh-zentao-bugfix', type: 'fill-input-result', requestId: 'r-1', sessionId: 's-1', ok: true, mode: 'replace', reason: undefined },
      targetOrigin: ORIGIN,
    })
  } finally {
    restore()
  }
})

test('输入框桥：草稿已有内容时插到光标处（不能把用户正在写的东西抹掉）', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations, { draft: '我本来写了一半' })

    const replies = sendFill(windowStub, calls, { text: 'Bug 内容' })
    assert.equal(calls.setDraft.length, 0, '非空草稿不该整体替换')
    assert.deepEqual(calls.insertText, [['\n\nBug 内容', { rev: 1 }]])
    assert.equal(replies[0].payload.ok, true)
    assert.equal(replies[0].payload.mode, 'append')
  } finally {
    restore()
  }
})

test('输入框桥：插入失败（草稿刚变过）时如实回执，而不是假装成功', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations, {
      draft: '已有内容',
      actions: { setDraft() {}, captureInsertion: () => ({ rev: 1 }), insertText: () => false },
    })
    const replies = sendFill(windowStub, calls)
    assert.equal(replies[0].payload.ok, false)
    assert.match(replies[0].payload.reason, /清空/)
  } finally {
    restore()
  }
})

test('输入框桥：拿不到输入框能力（面板不在会话里）时说明原因', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    // session-maybe scope 下可能没有 inputActions，但 iframe 仍须先挂载才能接收回执。
    const calls = mountPanel(registrations, { sessionId: '', actions: null })
    const replies = sendFill(windowStub, calls)
    assert.equal(replies[0].payload.ok, false)
    assert.match(replies[0].payload.reason, /不在会话/)
  } finally {
    restore()
  }
})

test('输入框桥：只认同源、同 channel 的消息（别的页面喊不动它）', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations, { draft: '' })

    assert.deepEqual(sendFill(windowStub, calls, { origin: 'https://evil.example.com' }), [])
    assert.deepEqual(sendFill(windowStub, calls, { channel: 'other-plugin' }), [])
    assert.equal(calls.setDraft.length, 0, '这些消息都不该落到输入框')
  } finally {
    restore()
  }
})

test('输入框桥：拒绝无 source、伪造窗口、错误会话及无请求号，且写草稿前就拦截', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations)
    for (const options of [
      { source: null }, { source: undefined, sessionId: null },
      { source: { postMessage() { assert.fail('不应向外来窗口回执') } } },
      { sessionId: 's-stale' }, { sessionId: null }, { requestId: '' }, { requestId: 1 },
    ]) assert.deepEqual(sendFill(windowStub, calls, options), [])
    windowStub.dispatch('message', { origin: ORIGIN, data: {
      channel: 'dsh-zentao-bugfix', type: 'fill-input', requestId: 'no-source', sessionId: 's-1', text: 'bad',
    } })
    assert.deepEqual(calls.setDraft, [])
    assert.deepEqual(calls.insertText, [])
  } finally { restore() }
})

test('输入框桥：切会话/卸载后的旧 iframe 不能污染新输入框', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const old = mountPanel(registrations, { sessionId: 's-old' })
    old.unmount()
    const current = mountPanel(registrations, { sessionId: 's-new' })
    assert.deepEqual(sendFill(windowStub, old), [])
    assert.deepEqual(sendFill(windowStub, current, { source: old.source }), [])
    assert.deepEqual(sendFill(windowStub, current, { sessionId: 's-old' }), [])
    assert.deepEqual(old.setDraft, [])
    assert.deepEqual(current.setDraft, [])
    assert.equal(sendFill(windowStub, current)[0].payload.ok, true)
    assert.deepEqual(current.setDraft, ['修 #101'])
    current.frame.isConnected = false
    assert.deepEqual(sendFill(windowStub, current), [])
    assert.deepEqual(current.setDraft, ['修 #101'])
  } finally { restore() }
})

test('输入框桥：仅 render 未 commit 的组件不能覆盖已挂载面板的输入能力', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const current = mountPanel(registrations)
    registrations[0].component({ sessionId: 's-other', inputActions: {
      setDraft() { assert.fail('未挂载组件不能拿到消息') },
    } })
    assert.equal(sendFill(windowStub, current)[0].payload.ok, true)
    assert.deepEqual(current.setDraft, ['修 #101'])
  } finally { restore() }
})

test('输入框桥：同一 iframe 重渲染只采用最新 commit 草稿，保留光标插入行为', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations } = createCtx()
    exports.apply(ctx)
    const current = mountPanel(registrations)
    const inserts = []
    const [next] = registrations[0].component({ sessionId: 's-1',
      useInput: selector => selector({ draft: '刚输入的内容' }), inputActions: {
        setDraft() { assert.fail('新草稿非空，不可覆盖') },
        captureInsertion: () => ({ rev: 2 }),
        insertText(text, span) { inserts.push([text, span]); return true },
      },
    }).props.children
    current.iframe.props.ref(null)
    next.props.ref(current.frame)
    assert.equal(sendFill(windowStub, current)[0].payload.mode, 'append')
    assert.deepEqual(inserts, [['\n\n修 #101', { rev: 2 }]])
    assert.deepEqual(current.setDraft, [])
    next.props.ref(null)
    assert.deepEqual(sendFill(windowStub, current), [])
  } finally { restore() }
})

test('桌面 opaque origin：相对自定义挂载点保持不变，只向已绑定窗口用 * 回执', () => {
  const { exports, restore, windowStub } = loadClient({
    origin: 'null', href: 'dsh-app://app/', boot: { mountPath: '/my-zt', tabLabel: '桌面禅道' },
  })
  try {
    const { ctx, registrations, tabs } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations)
    assert.equal(calls.iframe.props.src, '/my-zt/panel?session=s-1')
    assert.equal(tabs[0].title(), '桌面禅道')
    assert.deepEqual(sendFill(windowStub, calls, { origin: 'null', source: { postMessage() {} } }), [])
    assert.deepEqual(sendFill(windowStub, calls, { origin: ORIGIN }), [])
    const replies = sendFill(windowStub, calls, { origin: 'null' })
    assert.equal(replies[0].targetOrigin, '*')
    assert.equal(replies[0].payload.sessionId, 's-1')
    assert.deepEqual(calls.setDraft, ['修 #101'])
  } finally { restore() }
})

test('输入框桥：apply 的 disposer 会把监听摘掉（卸载后不再响应）', () => {
  const { exports, restore, windowStub } = loadClient()
  try {
    const { ctx, registrations, disposers } = createCtx()
    exports.apply(ctx)
    const calls = mountPanel(registrations, { draft: '' })

    for (const disposer of disposers) {
      if (typeof disposer === 'function') disposer()
    }
    assert.equal(windowStub.count('message'), 0)
    assert.deepEqual(sendFill(windowStub, calls), [])
  } finally {
    restore()
  }
})
