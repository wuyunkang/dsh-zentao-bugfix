/**
 * 面板前端的「结构合同」测试。
 *
 * 面板脚本没有构建步骤、也不引第三方 DOM 库；结构合同用文本断言，消息桥另外在
 * Node VM + 最小 DOM 替身中执行完整脚本（不是桌面点击验收），钉住以下约定：
 *
 * 1. 面板里不许出现浏览器原生弹窗（DSH 桌面版没实现 `window.prompt`）；
 * 2. 窄栏卡片布局靠 `td[data-label]::before` 显示列名 —— 少一个 `data-label`
 *    就会出现一个没有上下文的「激活 / 已解决」；
 * 3. 卡片形态下不再嵌套纵向滚动（整页只有一个滚动条）；
 * 4. 详情弹层要有可访问名称，且打开时不该让 Tab 跑到遮罩后面。
 *
 * 这些约定此前都靠人工在窄栏里逐档看，回归成本很高；文本断言虽然笨，但改错就一定红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const panelJs = readFileSync(fileURLToPath(new URL('../web/panel.js', import.meta.url)), 'utf8')
const panelCss = readFileSync(fileURLToPath(new URL('../web/panel.css', import.meta.url)), 'utf8')

/** 取出某个 `@media` 块的内容（块内不再嵌套 `@media`）。 */
function mediaBlock(css, query) {
  const start = css.indexOf(`@media ${query}`)
  assert.notEqual(start, -1, `没找到 @media ${query}`)
  const open = css.indexOf('{', start)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  assert.fail(`@media ${query} 没有闭合`)
}

test('面板前端：不调用浏览器原生弹窗（Electron 里 prompt/alert/confirm 不可用）', () => {
  // 只看真正的调用形式：前面不是 `.`（宿主 `controller.prompt`）也不是引号（字符串里的动作名）。
  const calls = panelJs.match(/(?<![.\w'"`])(?:alert|confirm|prompt)\s*\(/g) ?? []
  assert.deepEqual(calls, [], `面板前端不该调用原生弹窗，但发现了：${calls.join('、')}`)
})

test('Bug 行：状态列也带 data-label（窄栏卡片需要它当列名）', () => {
  assert.match(panelJs, /class: 'col-status',\s*\n\s*dataset: \{ label: '状态' \}/)
})

test('Bug 行：四个短字段列都有 data-label，标题与操作列不参与', () => {
  for (const label of ['状态', '严重程度', '优先级', '指派给']) {
    assert.match(
      panelJs,
      new RegExp(`dataset: \\{ label: '${label}' \\}`),
      `缺少 data-label="${label}"`,
    )
  }
})

test('窄栏卡片：表格不再嵌套纵向滚动（整页只留 .stack 一个滚动条）', () => {
  const block = mediaBlock(panelCss, '(max-width: 640px)')
  const tableScroll = block.slice(block.indexOf('.table-scroll'))
  assert.match(tableScroll, /overflow-y:\s*visible/, '640px 以下 .table-scroll 应放弃纵向内滚')
})

test('窄栏卡片：操作按钮独占一行且不被 1% 宽度挤成一列', () => {
  const block = mediaBlock(panelCss, '(max-width: 640px)')
  const actions = block.slice(block.indexOf('.bug-table td.col-actions'))
  assert.match(actions, /flex:\s*1 1 100%/)
  assert.match(actions, /width:\s*auto/)
})

test('详情弹层：有关联的可访问名称，并约束 Tab 焦点', () => {
  assert.match(panelJs, /'aria-labelledby':\s*'zentao-detail-title'/)
  assert.match(panelJs, /id:\s*'zentao-detail-title'/)
  // 打开时把背景设为 inert，关闭时恢复（`previousAppInert` 就是为恢复而留的）。
  assert.match(panelJs, /app\.inert = true/)
  assert.match(panelJs, /app\.inert = modal\.previousAppInert/)
})

test('详情弹层：旧请求的响应不得覆盖当前正在看的 Bug', () => {
  assert.match(panelJs, /var token = \+\+modal\.requestToken/)
  assert.match(panelJs, /if \(token !== modal\.requestToken \|\| modal\.root\.hidden === true\) return/)
})

test('执行列表：切换项目后旧响应与旧报错不得污染新项目的选项', () => {
  assert.match(panelJs, /state\.executionLoadToken/)
  assert.match(panelJs, /if \(token !== state\.executionLoadToken \|\| projectId !== state\.projectId\) return/)
})

test('动作反馈：结果同时写到列表上方（日志卡片默认折叠，不能只靠日志）', () => {
  assert.match(panelJs, /class: 'action-feedback'/)
  assert.match(panelJs, /'aria-live': 'polite'/)
  assert.match(panelJs, /noteAction\(level, message\)/)
})

test('备注条：标题仍是「确认 Bug #N」/「完成 Bug #N（解决方案 fixed）」', () => {
  assert.match(panelJs, /title: '确认 Bug #' \+ asText\(bug\.id\)/)
  assert.match(panelJs, /title: '完成 Bug #' \+ asText\(bug\.id\) \+ '（解决方案 fixed）'/)
  assert.match(panelJs, /submitText: '提交确认'/)
  assert.match(panelJs, /submitText: '提交完成'/)
})

test('备注条：取消 / 提交后把焦点还给触发按钮', () => {
  assert.match(panelJs, /pendingComment\.trigger = more\.trigger \?\? null/)
  assert.match(panelJs, /restoreFocus\(trigger\)/)
})

test('顶部总览：两个状态胶囊 + 同步按钮都在，且同步走全量刷新', () => {
  assert.match(panelJs, /class: 'status-chip'/)
  assert.match(panelJs, /class: 'btn btn-small btn-sync'/)
  assert.match(panelJs, /await refreshAll\('手动同步'\)/)
})

test('Bug 详情图片：只显示图片本身，不显示地址之类的噪音', () => {
  /*
   * 禅道没填 alt 时后端会拿地址末段顶上（`index.php?m=file&f=read&t=png&fileID=955` 这种），
   * 显示出来既不是说明、又把图片挤小。原始地址也不该出现 —— 要看原图点图片即可。
   */
  assert.match(panelJs, /function meaningfulImageAlt/)
  assert.match(panelJs, /if \(\/\[\?&=\]\/\.test\(shown\)\) return ''/)
  assert.doesNotMatch(panelJs, /class: 'image-url/)
  assert.match(panelJs, /var caption = meaningfulImageAlt\(alt\)/)
})

test('Bug 详情图片：单张图要铺满一行（`auto-fill` 会留空列把图挤小）', () => {
  const grid = panelCss.slice(panelCss.indexOf('.image-grid'))
  assert.match(grid, /repeat\(auto-fit, minmax\(/, '图片网格必须用 auto-fit，否则单张图只占一列')
  assert.doesNotMatch(grid.slice(0, 300), /auto-fill/)
  // 原来的 180px 上限让截图里的界面细节一个字都看不清。
  assert.match(panelCss, /\.bug-image\s*\{[^}]*max-height:\s*62vh/)
})

test('顶部总览：登录了但没有网页会话时明说「截图不可用」', () => {
  // Bug 截图走禅道网页入口，只认会话 Cookie；没有它图必然打不开。
  // 这个事实必须在用户点开详情之前就写在面板上，而不是等他看到裂图。
  assert.match(panelJs, /'禅道 · 已登录（截图不可用）'/)
  assert.match(panelJs, /state\.webSession !== true/)
  assert.match(panelJs, /state\.webSession = value\.webSession === true/)
})

// ------------------------------------------------------ 完整脚本 VM / DOM 消息桥回归
class PanelElement {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attributes = {}; this.dataset = {}
    this.listeners = new Map(); this.value = ''; this.className = ''; this._text = ''
    this.hidden = false; this.disabled = false
    this.classList = {
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false),
      toggle: (name, on) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        if (on) set.add(name); else set.delete(name)
        this.className = [...set].join(' ')
      },
    }
  }
  set textContent(value) { this._text = String(value); this.children = [] }
  get textContent() { return this._text + this.children.map(child => child.textContent).join('') }
  get childElementCount() { return this.children.length }
  get firstElementChild() { return this.children[0] }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child) } }
  replaceChildren(...children) { this._text = ''; this.children = []; this.append(...children) }
  setAttribute(key, value) { this.attributes[key] = String(value) }
  getAttribute(key) { return this.attributes[key] ?? null }
  addEventListener(name, fn) { const set = this.listeners.get(name) ?? new Set(); set.add(fn); this.listeners.set(name, set) }
  querySelectorAll(selector) {
    assert.equal(selector, 'button[data-busy-key]', '只为本测试路径实现选择器，意外 DOM 需求应响亮失败')
    return domNodes(this).filter(node => node.tagName === 'button' && node.dataset.busyKey !== undefined)
  }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this) }
  scrollIntoView() {}
  click() { if (!this.disabled) for (const fn of this.listeners.get('click') ?? []) fn({ target: this }) }
}
function domNodes(root) { return [root, ...root.children.flatMap(domNodes)] }
async function flushPanel() { for (let i = 0; i < 100; i++) await Promise.resolve() }
function panelVm({ origin = 'http://127.0.0.1:3080', standalone = false, sendError = false, worklogs } = {}) {
  const body = new PanelElement('body'), app = new PanelElement('main')
  app.setAttribute('id', 'app'); body.append(app)
  const listeners = new Map(), timers = new Map(), requests = [], sent = []
  let nextTimer = 0
  const href = origin === 'null' ? 'dsh-app://app/custom-zt/panel?session=s-1' : origin + '/custom-zt/panel?session=s-1'
  const parent = { postMessage(payload, targetOrigin) {
    if (sendError) throw new Error('fixture postMessage failed')
    assert.notEqual(targetOrigin, 'null', '浏览器拒绝 null targetOrigin')
    sent.push({ payload, targetOrigin })
  } }
  const context = vm.createContext({
    URLSearchParams, URL, console, parent, DSHWorklogs: worklogs,
    location: { origin, href, search: '?session=s-1' },
    __DSH_ZENTAO_BUGFIX__: { mountPath: '/custom-zt', tabLabel: '禅道测试', pageSize: 17 },
    document: {
      body, activeElement: null, createElement: tag => new PanelElement(tag),
      createTextNode: text => { const node = new PanelElement('#text'); node.textContent = text; return node },
      getElementById: id => domNodes(body).find(node => node.getAttribute('id') === id) ?? null,
    },
    addEventListener(name, fn) { const set = listeners.get(name) ?? new Set(); set.add(fn); listeners.set(name, set) },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn) },
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id },
    clearTimeout(id) { timers.delete(id) },
    async fetch(path, options) {
      assert.ok(path.startsWith('./'), '仍走相对 HTTP API，不能重写裸 HTTP 或 /api')
      const url = new URL(path, href)
      assert.ok(url.pathname.startsWith('/custom-zt/api/'))
      requests.push({ path, options })
      let value
      if (url.pathname.endsWith('/api/state')) value = {
        site: 'http://zentao.example.test', account: 'fixture', loggedIn: true, webSession: true,
        password: { configured: false }, selection: { projectId: 11, projectName: '项目' },
        bugFilter: { statuses: [{ value: 'active', label: '未解决' }] },
      }
      else if (url.pathname.endsWith('/api/session')) value = { available: true, found: true, sessionId: 's-1' }
      else if (url.pathname.endsWith('/api/projects')) value = { items: [{ id: 11, name: '项目' }] }
      else if (url.pathname.endsWith('/executions')) value = { items: [] }
      else if (url.pathname.endsWith('/api/bugs')) value = { items: [{
        id: 101, title: '按钮点不动', status: 'active', url: 'http://zentao.example.test/bug-101.html',
      }], page: 1, hasNext: false }
      else if (url.pathname.endsWith('/api/bugs/101')) value = { promptPreview: '修复 #101' }
      else assert.fail('意外 API：' + url.pathname)
      return { status: 200, text: async () => JSON.stringify({ ok: true, value }) }
    },
  })
  if (standalone) vm.runInContext('parent = globalThis', context)
  vm.runInContext(panelJs, context, { filename: 'web/panel.js' })
  return {
    app, parent, sent, requests, timers,
    listenerCount: () => listeners.get('message')?.size ?? 0,
    ack(overrides = {}) {
      const { payload } = sent.at(-1)
      const data = { ...payload, type: 'fill-input-result', ok: true, mode: 'replace', ...overrides.data }
      const event = { source: parent, origin, ...overrides, data }
      for (const fn of [...(listeners.get('message') ?? [])]) fn(event)
    },
    expireBridge() {
      const entry = [...timers.entries()].find(([, timer]) => timer.ms === 4000)
      assert.ok(entry, '桥接超时存在'); timers.delete(entry[0]); entry[1].fn()
    },
    button() {
      assert.doesNotMatch(app.textContent, /面板初始化失败/)
      const button = domNodes(app).find(node => node.tagName === 'button' && node.textContent === '填入输入框')
      assert.ok(button, '真实渲染出了投递按钮'); assert.equal(button.disabled, false)
      return button
    },
  }
}

test('工时登记切回 Bug 工作台时可以保留编辑，主动放弃才卸载草稿', async () => {
  let unmounted = 0
  const panel = panelVm({ worklogs: {
    mount: () => ({ hasUnsavedChanges: () => true, destroy: () => { unmounted++ } }),
  } })
  await flushPanel()
  const buttons = domNodes(panel.app).filter(node => node.tagName === 'button')
  const entry = buttons.find(node => node.textContent === '工时登记')
  assert.ok(entry)
  entry.click()
  const bugTab = buttons.find(node => node.textContent === 'Bug 工作台')
  bugTab.click()
  assert.equal(entry.getAttribute('aria-pressed'), 'true')
  assert.equal(unmounted, 0)
  const stay = buttons.find(node => node.textContent === '继续编辑')
  const discard = buttons.find(node => node.textContent === '放弃修改并切换')
  assert.equal(stay.parentNode.hidden, false)
  stay.click()
  assert.equal(stay.parentNode.hidden, true)
  assert.equal(unmounted, 0)
  bugTab.click()
  discard.click()
  assert.equal(bugTab.getAttribute('aria-pressed'), 'true')
  assert.equal(unmounted, 1)
})

for (const origin of ['http://127.0.0.1:3080', 'null']) {
  test('面板 VM/DOM：ACK 必须 parent + origin + requestId + session，origin=' + origin, async () => {
    const panel = panelVm({ origin }); await flushPanel()
    const link = domNodes(panel.app).find(node => node.tagName === 'a' && node.textContent === '禅道')
    assert.equal(link.getAttribute('href'), 'http://zentao.example.test/bug-101.html')
    assert.equal(link.getAttribute('target'), '_blank')
    panel.button().click(); await flushPanel()
    assert.equal(panel.sent.length, 1)
    assert.equal(panel.sent[0].targetOrigin, origin === 'null' ? '*' : origin)
    assert.equal(panel.sent[0].payload.sessionId, 's-1')
    assert.equal(panel.sent[0].payload.text, '修复 #101')
    for (const wrong of [
      { source: null }, { source: {} }, { origin: 'https://evil.example.test' },
      { data: { requestId: 'stale-request' } }, { data: { sessionId: 's-old' } },
      { data: { channel: 'other' } }, { data: { type: 'fill-input' } },
    ]) {
      panel.ack(wrong); await flushPanel()
      assert.equal(panel.listenerCount(), 1, '伪造 ACK 不得完成请求')
      assert.doesNotMatch(panel.app.textContent, /已把 Bug #101 的内容填进输入框/)
    }
    panel.ack(); await flushPanel()
    assert.equal(panel.listenerCount(), 0)
    assert.equal([...panel.timers.values()].some(timer => timer.ms === 4000), false)
    assert.match(panel.app.textContent, /已把 Bug #101 的内容填进输入框/)
    assert.equal(panel.requests.every(request => request.options.method === 'GET'), true, '填入不自动发送或写业务')
  })
}

test('面板 VM/DOM：超时和同步 postMessage 失败沿用现有可见失败路径并清理监听', async () => {
  for (const sendError of [false, true]) {
    const panel = panelVm({ sendError }); await flushPanel()
    panel.button().click(); await flushPanel()
    if (!sendError) { panel.expireBridge(); await flushPanel() }
    assert.equal(panel.listenerCount(), 0)
    assert.equal([...panel.timers.values()].some(timer => timer.ms === 4000), false)
    assert.match(panel.app.textContent, sendError ? /fixture postMessage failed/ : /外壳没有回应/)
    assert.doesNotMatch(panel.app.textContent, /已把 Bug #101 的内容填进输入框/)
  }
})

test('面板 VM/DOM：独立浏览器页面仍能查列表与站外链接，不冒充可填 DSH 输入框', async () => {
  const panel = panelVm({ standalone: true }); await flushPanel()
  panel.button().click(); await flushPanel()
  assert.equal(panel.sent.length, 0)
  assert.equal(panel.listenerCount(), 0)
  assert.match(panel.app.textContent, /这个页面不在 DSH 外壳里，没有可填的输入框/)
  assert.ok(domNodes(panel.app).some(node => node.getAttribute('href') === 'http://zentao.example.test/bug-101.html'))
})
