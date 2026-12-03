import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRequestHandler } from '../lib/router.js'
import { createStateStore } from '../lib/store.js'
import { createSessionBridge } from '../lib/sessions.js'
import { resolveConfig } from '../lib/config.js'

/** 假 Response：记录状态码与响应体。 */
function createResponse() {
  return {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(payload) {
      this.body = payload === undefined || payload === null ? '' : String(payload)
      this.writableEnded = true
    },
  }
}

function createRequest({ method = 'GET', url = '/', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  return {
    method,
    url,
    headers,
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body, 'utf8')
    },
  }
}

const PANEL_HTML = '<!doctype html><title>面板</title>'

/** 一条带图、带期望结果的 Bug：验证「图片随消息发出」与更详细的文案。 */
const BUG_WITH_IMAGE = {
  id: 101,
  title: '按钮点不动',
  status: 'active',
  severity: 2,
  pri: 1,
  assignedTo: 'dev1',
  openedBuild: 'trunk',
  steps: '<p>1. 打开登录页</p><p>期望结果：跳转到首页</p><p><img src="/zentao/file-read-11.png" alt="报错截图"></p>',
}

/** 三条固定 Bug：用来验证「默认只看到指派给我且未解决的」。 */
const BUGS = [
  BUG_WITH_IMAGE,
  { id: 102, title: '页面白屏', status: 'active', severity: 3, pri: 2, assignedTo: 'qa2' },
  { id: 103, title: '样式错位', status: 'resolved', severity: 4, pri: 3, assignedTo: 'dev1' },
]

/** 假的禅道客户端：记录调用，返回固定数据。 */
function fakeZentao(overrides = {}) {
  const calls = []
  return {
    calls,
    async listProjects(query) { calls.push(['listProjects', query]); return { items: [{ id: 5, name: '项目A' }], pager: { total: 1 } } },
    async listExecutions(id) { calls.push(['listExecutions', id]); return { items: [{ id: 31, name: '迭代一' }], pager: {} } },
    async listBugs(query) { calls.push(['listBugs', query]); return { items: BUGS, pager: { recTotal: BUGS.length } } },
    async getBug(id) {
      calls.push(['getBug', id])
      const found = BUGS.find((bug) => bug.id === Number(id))
      return found ?? { id, title: '按钮点不动', status: 'active', projectName: '项目A', steps: '<p>1. 打开</p>' }
    },
    async confirmBug(id, body) { calls.push(['confirmBug', id, body]); return null },
    async resolveBug(id, body) { calls.push(['resolveBug', id, body]); return null },
    async closeBug(id, body) { calls.push(['closeBug', id, body]); return null },
    async fetchBinary(url, options) {
      calls.push(['fetchBinary', url, options])
      if (overrides.binaryThrows !== undefined) throw overrides.binaryThrows
      return overrides.binary ?? { bytes: Buffer.from([1, 2, 3, 4]), contentType: 'image/png' }
    },
    ...overrides,
  }
}

/** 组装一份 router 状态；返回被测 handler 与各替身，便于断言。 */
async function harness(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-router-'))
  const store = createStateStore({ filePath: join(dir, 'state.json'), logger: {} })
  await store.load()
  if (overrides.account !== null) await store.setAccount(overrides.account ?? 'dev1')
  const config = resolveConfig(overrides.config ?? {})
  const zentao = overrides.zentao ?? fakeZentao()
  const promptCalls = []
  const controller = {
    async list() {
      return {
        items: [
          { sessionId: 's-1', running: false, blank: false, cwd: 'E:/repo/proj', updatedAt: 5 },
          { sessionId: 's-2', running: true, blank: false, cwd: 'E:/repo/other', updatedAt: 4 },
        ],
      }
    },
    async projections(request) {
      return request.sessionId === 's-1' ? { asOfSeq: 1, values: { title: '项目A 修复' } } : null
    },
    async prompt(request) {
      promptCalls.push(request)
      // 第一次投递被 Host 以「模型不支持图片」拒掉：用来验证降级重发
      if (overrides.rejectImagesOnce === true && promptCalls.length === 1) {
        throw Object.assign(new Error('Model "x" does not support image input.'), { code: 'session/attachment-invalid' })
      }
      return { accepted: true }
    },
  }
  const secrets = overrides.secrets ?? {
    value: null,
    sets: [],
    async get() { return secrets.value },
    async set(value) { secrets.sets.push(value); secrets.value = value },
    async clear() { secrets.value = null },
    async describe() { return { stored: secrets.value !== null, source: secrets.value === null ? 'none' : 'file', writable: true, note: '' } },
  }
  const loginCalls = []
  const gateway = overrides.gateway ?? {
    getStatus: () => ({ site: 'https://zt.example.com', account: store.getState().account, loggedIn: overrides.loggedIn === true }),
    async client() { return zentao },
    async login(request) { loginCalls.push(request); return { site: 'https://zt.example.com', account: 'admin', loggedIn: true } },
    logout() { loginCalls.push(['logout']) },
  }
  let clock = 1000
  const state = {
    config,
    logger: { warn() {}, info() {} },
    version: '9.9.9',
    ready: overrides.ready ?? true,
    store,
    secrets,
    gateway,
    sessions: createSessionBridge({
      getSessionController: () => (overrides.noSessionService === true ? null : controller),
      logger: {},
    }),
    readStatic: async (pathname) => ({ type: 'text/plain', bytes: Buffer.from('static:' + pathname, 'utf8'), etag: '"e"' }),
    renderPanel: () => PANEL_HTML,
    bootPayload: () => ({ mountPath: config.mountPath, tabLabel: config.tabLabel }),
    now: () => clock,
    ...overrides.state,
  }
  const handler = createRequestHandler(state)
  // 真实环境里 webServer 按挂载前缀把请求交进来，req.url 是完整路径；
  // 测试里写「挂载下的路径」，这里统一补上前缀。
  const call = async (request) => {
    if (typeof request.url === 'string' && !request.url.startsWith(config.mountPath)) {
      request.url = config.mountPath + (request.url.startsWith('/') ? request.url : '/' + request.url)
    }
    const response = createResponse()
    await handler(request, response)
    return {
      status: response.status,
      headers: response.headers,
      body: response.body,
      json: response.body === '' ? null : (() => { try { return JSON.parse(response.body) } catch { return null } })(),
      raw: response,
    }
  }
  return {
    call, store, secrets, zentao, gateway, loginCalls, promptCalls, controller, config, state,
    tick: (ms) => { clock += ms },
  }
}

test('初始化未完成：一律 503，面板与接口都不给半成品', async () => {
  const { call } = await harness({ ready: false })
  for (const request of [createRequest({ url: '/panel' }), createRequest({ url: '/api/state' })]) {
    const result = await call(request)
    assert.equal(result.status, 503)
    assert.equal(result.json.ok, false)
  }
})

test('安全默认：非回环地址、跨站 Origin、令牌不对都被拒', async () => {
  const { call } = await harness()

  const remote = await call(createRequest({ url: '/api/state', remoteAddress: '10.0.0.8' }))
  assert.equal(remote.status, 403)
  assert.match(remote.json.error.message, /只允许本机/)

  const crossSite = await call(createRequest({ url: '/api/state', headers: { origin: 'https://evil.example.com', host: '127.0.0.1:3080' } }))
  assert.equal(crossSite.status, 403)
  assert.match(crossSite.json.error.message, /跨站/)

  const withToken = await harness({ config: { token: 'sesame' } })
  assert.equal((await withToken.call(createRequest({ url: '/api/state' }))).status, 403)
  assert.equal((await withToken.call(createRequest({ url: '/api/state', headers: { authorization: 'Bearer nope' } }))).status, 403)
  assert.equal((await withToken.call(createRequest({ url: '/api/state', headers: { authorization: 'Bearer sesame' } }))).status, 200)
})

test('GET /boot.js 下发布局载荷；GET /panel 返回面板 HTML', async () => {
  const { call } = await harness()
  const boot = await call(createRequest({ url: '/boot.js' }))
  assert.equal(boot.status, 200)
  assert.match(boot.headers['Content-Type'], /javascript/)
  assert.match(boot.body, /__DSH_ZENTAO_BUGFIX__/)
  assert.match(boot.body, /dsh-zentao-bugfix/)

  const panel = await call(createRequest({ url: '/panel' }))
  assert.equal(panel.status, 200)
  assert.equal(panel.body, PANEL_HTML)
})

test('GET /api/state：站点 / 登录态 / 密码来源 / 筛选默认值，且绝不含密码与 Token', async () => {
  const { call, secrets } = await harness()
  await secrets.set('pw-不该出现在响应里')

  const result = await call(createRequest({ url: '/api/state' }))
  assert.equal(result.status, 200)
  const value = result.json.value
  assert.equal(value.site, 'https://zt.example.com')
  assert.equal(value.account, 'dev1')
  assert.equal(value.loggedIn, false)
  assert.equal(value.password.stored, true)
  assert.equal(value.password.writable, true)
  // 面板的筛选下拉与默认值由服务端下发：默认「未解决」+ 当前账号
  assert.equal(value.bugFilter.defaultStatus, 'active')
  assert.equal(value.bugFilter.defaultAssignedTo, 'dev1')
  assert.deepEqual(value.bugFilter.statuses.map((item) => item.value), ['active', 'resolved', 'closed', 'all'])
  assert.equal(value.bindings, undefined)
  assert.equal(result.body.includes('pw-不该出现在响应里'), false)
  assert.equal(result.body.includes('token'), false)
})

test('POST /api/config：站点与账号落盘，密码交给凭据层；clearPassword 清空', async () => {
  const harnessed = await harness()
  const saved = await harnessed.call(createRequest({
    method: 'POST', url: '/api/config', body: JSON.stringify({ site: 'https://zt.example.com', account: 'admin', password: 'pw' }),
  }))
  assert.equal(saved.status, 200)
  assert.equal(harnessed.store.getState().site, 'https://zt.example.com')
  assert.deepEqual(harnessed.secrets.sets, ['pw'])
  assert.equal(saved.body.includes('pw'), false)

  const cleared = await harnessed.call(createRequest({
    method: 'POST', url: '/api/config', body: JSON.stringify({ clearPassword: true }),
  }))
  assert.equal(cleared.status, 200)
  assert.equal(await harnessed.secrets.get(), null)
})

test('POST /api/login 与 /api/logout 透传给网关', async () => {
  const { call, loginCalls } = await harness()
  const login = await call(createRequest({
    method: 'POST', url: '/api/login', body: JSON.stringify({ site: 'https://zt.example.com', account: 'admin', password: 'pw' }),
  }))
  assert.equal(login.status, 200)
  assert.equal(login.json.value.loggedIn, true)
  assert.deepEqual(loginCalls[0], { site: 'https://zt.example.com', account: 'admin', password: 'pw' })

  const logout = await call(createRequest({ method: 'POST', url: '/api/logout', body: '{}' }))
  assert.equal(logout.status, 200)
  assert.deepEqual(loginCalls[1], ['logout'])
})

test('项目 / 执行列表：都用已登录客户端', async () => {
  const { call } = await harness()
  const projects = await call(createRequest({ url: '/api/projects' }))
  assert.equal(projects.status, 200)
  assert.deepEqual(projects.json.value.items, [{ id: 5, name: '项目A' }])

  const executions = await call(createRequest({ url: '/api/projects/5/executions' }))
  assert.equal(executions.json.value.items[0].name, '迭代一')
})

test('GET /api/bugs：默认只给「指派给我 + 未解决」，并把扫描范围带出来', async () => {
  const { call, zentao } = await harness()
  const result = await call(createRequest({ url: '/api/bugs?scope=projects&scopeId=5' }))

  assert.equal(result.status, 200)
  const value = result.json.value
  assert.deepEqual(value.filter, { status: 'active', assignedTo: 'dev1', keyword: '' })
  assert.deepEqual(value.items.map((bug) => bug.id), ['101'])
  assert.equal(value.total, 1)
  assert.equal(value.items[0].statusLabel, '激活')
  assert.equal(value.items[0].severityLabel, '严重')
  assert.equal(value.items[0].priLabel, '最高')
  assert.equal(value.items[0].url, 'https://zt.example.com/bug-view-101.html')
  assert.equal(value.scanned.pages, 1)
  assert.equal(value.scanned.count, 3)
  assert.equal(value.scanned.truncated, false)
  assert.equal(value.scope, 'projects')
  assert.equal(value.scopeId, 5)
  assert.equal(zentao.calls.at(-1)[0], 'listBugs')
})

test('GET /api/bugs：筛选条件可覆盖（状态 / 指派人 / 关键字）', async () => {
  const { call } = await harness()

  const all = await call(createRequest({ url: '/api/bugs?scope=projects&scopeId=5&status=all&assignedTo=all' }))
  assert.deepEqual(all.json.value.items.map((bug) => bug.id), ['101', '102', '103'])

  const resolved = await call(createRequest({ url: '/api/bugs?scope=projects&scopeId=5&status=resolved' }))
  assert.deepEqual(resolved.json.value.items.map((bug) => bug.id), ['103'])

  const mine = await call(createRequest({ url: '/api/bugs?scope=projects&scopeId=5&status=all&assignedTo=qa2' }))
  assert.deepEqual(mine.json.value.items.map((bug) => bug.id), ['102'])

  const keyword = await call(createRequest({
    url: '/api/bugs?scope=projects&scopeId=5&status=all&assignedTo=all&keyword=' + encodeURIComponent('白屏'),
  }))
  assert.deepEqual(keyword.json.value.items.map((bug) => bug.id), ['102'])
})

test('GET /api/bugs：scope 缺失回 400（而不是去问禅道要一次错数据）', async () => {
  const { call } = await harness()
  const result = await call(createRequest({ url: '/api/bugs' }))
  assert.equal(result.status, 400)
  assert.equal(result.json.ok, false)
})

test('未登录时业务接口回 401 且带 not-logged-in', async () => {
  const failing = {
    getStatus: () => ({ site: 'https://x.com', account: 'a', loggedIn: false }),
    async client() {
      const error = new Error('还没有登录禅道，请先点「登录」')
      error.code = 'not-logged-in'
      error.httpStatus = 401
      throw error
    },
    async login() {}, logout() {},
  }
  const { call } = await harness({ gateway: failing })
  const result = await call(createRequest({ url: '/api/projects' }))
  assert.equal(result.status, 401)
  assert.equal(result.json.error.code, 'not-logged-in')
})

test('GET /api/session：认出面板所在的当前会话；拿不到 id 时说清楚', async () => {
  const { call } = await harness()
  const found = await call(createRequest({ url: '/api/session?sessionId=s-1' }))
  assert.equal(found.status, 200)
  assert.equal(found.json.value.found, true)
  assert.equal(found.json.value.title, '项目A 修复')
  assert.equal(found.json.value.cwd, 'E:/repo/proj')

  const missing = await call(createRequest({ url: '/api/session?sessionId=s-404' }))
  assert.equal(missing.json.value.found, false)

  const none = await call(createRequest({ url: '/api/session' }))
  assert.equal(none.json.value.found, false)
  assert.match(none.json.value.error, /会话/)
})

test('GET /api/session：会话服务不可用时 available=false（不把「查不了」当「不存在」）', async () => {
  const { call } = await harness({ noSessionService: true })
  const result = await call(createRequest({ url: '/api/session?sessionId=s-1' }))
  assert.equal(result.json.value.available, false)
  assert.match(result.json.value.error, /会话服务/)
})

test('POST resolve：没给解决版本时自动用 Bug 的影响版本（禅道要求它必填）', async () => {
  const { call, zentao } = await harness()
  const result = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/resolve', body: JSON.stringify({ comment: '已修' }),
  }))

  assert.equal(result.status, 200)
  assert.equal(result.json.value.payload.resolvedBuild, 'trunk', 'BUG_WITH_IMAGE 的影响版本是 trunk')
  assert.deepEqual(zentao.calls.at(-1), ['resolveBug', 101, { resolution: 'fixed', comment: '已修', resolvedBuild: 'trunk' }])
})

test('POST resolve：拿不到影响版本就退回 trunk（不能因为读详情失败而让「完成」整个失败）', async () => {
  const zentao = fakeZentao({
    async getBug() { throw Object.assign(new Error('禅道 500'), { code: 'E_HTTP_500' }) },
  })
  const { call } = await harness({ zentao })
  const result = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/resolve', body: JSON.stringify({}),
  }))
  assert.equal(result.status, 200)
  assert.equal(result.json.value.payload.resolvedBuild, 'trunk')
})

test('POST resolve：用户明确给了解决版本就用用户的（不覆盖）', async () => {
  const { call, zentao } = await harness()
  const result = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/resolve', body: JSON.stringify({ resolvedBuild: 'v2.3' }),
  }))
  assert.equal(result.json.value.payload.resolvedBuild, 'v2.3')
  assert.equal(zentao.calls.at(-1)[2].resolvedBuild, 'v2.3')
})

test('POST /api/bugs/:id/dispatch：投递到请求里带的当前会话', async () => {
  const { call, promptCalls } = await harness()
  const result = await call(createRequest({
    method: 'POST',
    url: '/api/bugs/101/dispatch',
    body: JSON.stringify({ sessionId: 's-1', scope: 'project', scopeId: 5 }),
  }))

  assert.equal(result.status, 200)
  assert.equal(result.json.value.sessionId, 's-1')
  assert.equal(result.json.value.sessionTitle, '项目A 修复')
  assert.equal(result.json.value.mode, 'queue')
  assert.equal(result.json.value.bugId, '101')
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].sessionId, 's-1')
  assert.match(promptCalls[0].content[0].text, /【禅道 Bug #101】按钮点不动/)
})

test('POST dispatch：文案带上重现步骤与期望结果，图片也随消息一起发', async () => {
  const { call, promptCalls, zentao } = await harness()
  const result = await call(createRequest({
    method: 'POST',
    url: '/api/bugs/101/dispatch',
    body: JSON.stringify({ sessionId: 's-1' }),
  }))

  assert.equal(result.status, 200)
  const parts = promptCalls[0].content
  assert.equal(parts.length, 2, '一条文本 + 一张图')
  assert.equal(parts[0].type, 'text')
  assert.match(parts[0].text, /重现步骤：\n1\. 打开登录页/)
  assert.match(parts[0].text, /期望结果：\n期望结果：跳转到首页/)
  assert.equal(parts[1].type, 'image')
  assert.equal(parts[1].mediaType, 'image/png')
  assert.equal(parts[1].data, Buffer.from([1, 2, 3, 4]).toString('base64'))
  assert.equal(parts[1].name, '报错截图')

  // 图片是带着禅道站点地址去取的（相对路径已补全）
  const fetched = zentao.calls.find((entry) => entry[0] === 'fetchBinary')
  assert.equal(fetched[1], 'https://zt.example.com/zentao/file-read-11.png')

  const images = result.json.value.images
  assert.deepEqual({ requested: images.requested, sent: images.sent }, { requested: 1, sent: 1 })
  assert.deepEqual(images.skipped, [])
  assert.equal(result.json.value.downgraded, null)
})

test('POST dispatch：图片取不回来时照发文字，并如实报告跳过了哪张', async () => {
  const zentao = fakeZentao({ binaryThrows: Object.assign(new Error('取图片返回 HTTP 404'), { code: 'E_HTTP_404' }) })
  const { call, promptCalls } = await harness({ zentao })
  const result = await call(createRequest({
    method: 'POST',
    url: '/api/bugs/101/dispatch',
    body: JSON.stringify({ sessionId: 's-1' }),
  }))

  assert.equal(result.status, 200)
  assert.equal(promptCalls[0].content.length, 1)
  assert.equal(result.json.value.images.sent, 0)
  assert.equal(result.json.value.images.skipped.length, 1)
  // 文案里的图片地址仍然在：agent 可以自己去禅道看
  assert.match(promptCalls[0].content[0].text, /file-read-11\.png/)
})

test('POST dispatch：会话的模型不吃图片时降级重发一次纯文本', async () => {
  const { call, promptCalls } = await harness({ rejectImagesOnce: true })
  const result = await call(createRequest({
    method: 'POST',
    url: '/api/bugs/101/dispatch',
    body: JSON.stringify({ sessionId: 's-1' }),
  }))

  assert.equal(result.status, 200)
  assert.equal(promptCalls.length, 2, '带图一次失败 + 纯文本一次成功')
  assert.equal(promptCalls[0].content.length, 2)
  assert.equal(promptCalls[1].content.length, 1)
  assert.equal(promptCalls[1].content[0].type, 'text')
  assert.match(result.json.value.downgraded, /不支持图片/)
  assert.equal(result.json.value.imageCount, 0)
})

test('GET /api/attachment：代理当前站点上的图片（浏览器给不出禅道登录态）', async () => {
  const { call, zentao } = await harness()
  const result = await call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://zt.example.com/zentao/file-read-11.png'),
  }))
  assert.equal(result.status, 200)
  assert.equal(result.headers['Content-Type'], 'image/png')
  assert.match(result.headers['Cache-Control'], /max-age/)
  const fetched = zentao.calls.find((entry) => entry[0] === 'fetchBinary')
  assert.equal(fetched[1], 'https://zt.example.com/zentao/file-read-11.png')
})

test('GET /api/attachment：跨站地址与非图片都被拒（否则就是拿着 Token 打内网的跳板）', async () => {
  const { call } = await harness()
  const cross = await call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://evil.example.com/x.png'),
  }))
  assert.equal(cross.status, 403)
  assert.match(cross.json.error.message, /只允许取当前禅道站点/)

  const missing = await call(createRequest({ url: '/api/attachment' }))
  assert.equal(missing.status, 400)

  const notImage = await harness({
    zentao: fakeZentao({ binary: { bytes: Buffer.from('x'), contentType: 'text/html' } }),
  })
  const bad = await notImage.call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://zt.example.com/zentao/read.php'),
  }))
  assert.equal(bad.status, 400)
  assert.match(bad.json.error.message, /不是图片/)
  assert.match(bad.json.error.message, /登录态/)
})

/*
 * Bug 截图走禅道**网页**入口（`index.php?m=file&f=read`），只认会话 Cookie：
 * 没有它时禅道 302 到登录页，代理拿回一坨 HTML。所以取图前要确保有会话，
 * 而且会话过期（Cookie 还在但禅道不认了）时要能自己恢复一次。
 */
function gatewayWithWebSession(zentao, { ensureResults = [true] } = {}) {
  const ensureCalls = []
  return {
    ensureCalls,
    gateway: {
      getStatus: () => ({ site: 'https://zt.example.com', account: 'dev1', loggedIn: true }),
      async client() { return zentao },
      async login() { return { site: 'https://zt.example.com', account: 'dev1', loggedIn: true } },
      async ensureWebSession(options) {
        ensureCalls.push(options ?? {})
        return ensureResults[Math.min(ensureCalls.length - 1, ensureResults.length - 1)]
      },
      logout() {},
    },
  }
}

test('GET /api/attachment：取图前先确保有网页会话 Cookie（Token 对网页入口无效）', async () => {
  const helper = gatewayWithWebSession(fakeZentao())
  const { call } = await harness({ gateway: helper.gateway })
  const result = await call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://zt.example.com/zentao/file-read-11.png'),
  }))
  assert.equal(result.status, 200)
  assert.deepEqual(helper.ensureCalls, [{}], '第一次应是不带 force 的「确保有会话」')
})

test('GET /api/attachment：会话过期时丢掉重登一次再试，且只重试一次', async () => {
  let attempts = 0
  const zentao = fakeZentao({
    async fetchBinary() {
      attempts += 1
      if (attempts === 1) throw Object.assign(new Error('要去登录页'), { code: 'E_NEED_LOGIN' })
      return { bytes: Buffer.from([7, 7]), contentType: 'image/png' }
    },
  })
  const helper = gatewayWithWebSession(zentao, { ensureResults: [true, true] })
  const { call } = await harness({ gateway: helper.gateway })
  const result = await call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://zt.example.com/index.php?m=file&f=read&fileID=955'),
  }))

  assert.equal(result.status, 200)
  assert.equal(result.headers['Content-Type'], 'image/png')
  assert.equal(attempts, 2, '只重试一次：反复登录会把禅道账号锁掉')
  assert.deepEqual(helper.ensureCalls, [{}, { force: true }])
})

test('GET /api/attachment：补不到会话就不重试，直接把原因给用户', async () => {
  let attempts = 0
  const zentao = fakeZentao({
    async fetchBinary() {
      attempts += 1
      // 与 lib/zentao-client.js 里真正抛的那条一致
      throw Object.assign(
        new Error('禅道把图片请求重定向到了登录页：这个图片地址走的是网页入口，只认网页登录态（会话 Cookie），API Token 对它无效。'),
        { code: 'E_NEED_LOGIN', hint: '这个地址走的是禅道网页入口，只认网页登录态（会话 Cookie）：在面板顶部点一次「登录」' },
      )
    },
  })
  const helper = gatewayWithWebSession(zentao, { ensureResults: [true, false] })
  const { call } = await harness({ gateway: helper.gateway })
  const result = await call(createRequest({
    url: '/api/attachment?url=' + encodeURIComponent('https://zt.example.com/index.php?m=file&f=read&fileID=955'),
  }))

  assert.equal(attempts, 1, '补不到会话就别再打禅道')
  assert.equal(result.status, 401)
  assert.equal(result.json.error.code, 'E_NEED_LOGIN')
  assert.match(result.json.error.message, /网页入口/)
  assert.match(result.json.error.hint, /登录/)
})

test('POST /api/bugs/:id/dispatch：没有会话 id 就明确拒绝（不发到不知哪里去）', async () => {
  const { call, promptCalls } = await harness()
  const result = await call(createRequest({ method: 'POST', url: '/api/bugs/101/dispatch', body: JSON.stringify({}) }))
  assert.equal(result.status, 400)
  assert.equal(result.json.error.code, 'no-session')
  assert.match(result.json.error.message, /会话/)
  assert.equal(promptCalls.length, 0)
})

test('POST /api/bugs/:id/dispatch：5 秒内重复点击回 duplicate，不会投两次', async () => {
  const { call, promptCalls, tick } = await harness()
  const body = JSON.stringify({ sessionId: 's-1' })

  const first = await call(createRequest({ method: 'POST', url: '/api/bugs/101/dispatch', body }))
  assert.equal(first.status, 200)
  const second = await call(createRequest({ method: 'POST', url: '/api/bugs/101/dispatch', body }))
  assert.equal(second.status, 409)
  assert.equal(second.json.error.code, 'duplicate')
  assert.equal(promptCalls.length, 1)

  tick(6000)
  const third = await call(createRequest({ method: 'POST', url: '/api/bugs/101/dispatch', body }))
  assert.equal(third.status, 200)
  assert.equal(promptCalls.length, 2)
})

test('POST confirm 与 resolve：按用户选定的语义调用禅道', async () => {
  const { call, zentao } = await harness()
  const confirmed = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/confirm', body: JSON.stringify({ comment: '能重现' }),
  }))
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.json.value.action, 'confirm')
  assert.deepEqual(zentao.calls.at(-1), ['confirmBug', 101, { comment: '能重现' }])

  const resolved = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/resolve', body: JSON.stringify({ comment: '已修' }),
  }))
  assert.equal(resolved.status, 200)
  assert.equal(resolved.json.value.action, 'resolve')
  // 默认解决方案是 fixed：用户点「完成」的语义就是「修好了」
  // 解决版本会被补成这个 Bug 的影响版本（禅道要求它必填，见下面的专门用例）
  assert.deepEqual(zentao.calls.at(-1), [
    'resolveBug', 101, { resolution: 'fixed', comment: '已修', resolvedBuild: 'trunk' },
  ])

  const custom = await call(createRequest({
    method: 'POST', url: '/api/bugs/101/resolve', body: JSON.stringify({ resolution: 'bydesign' }),
  }))
  assert.equal(custom.status, 200)
  assert.equal(zentao.calls.at(-1)[2].resolution, 'bydesign')
})

test('未知路径 404、方法不对 405、坏 JSON 400，绑定接口已经不存在', async () => {
  const { call } = await harness()
  assert.equal((await call(createRequest({ url: '/api/nope' }))).status, 404)
  assert.equal((await call(createRequest({ method: 'POST', url: '/api/projects', body: '{}' }))).status, 405)
  const badJson = await call(createRequest({ method: 'POST', url: '/api/login', body: '{不是 JSON' }))
  assert.equal(badJson.status, 400)
  assert.equal(badJson.json.error.code, 'bad-request')
  // 会话绑定这条路已经拆掉了：投递目标就是「当前会话」
  assert.equal((await call(createRequest({ method: 'POST', url: '/api/bindings', body: '{}' }))).status, 404)
})

test('禅道错误码原样映射到 HTTP 状态与提示', async () => {
  const failing = {
    getStatus: () => ({ site: 'https://x.com', account: 'a', loggedIn: true }),
    async client() {
      const error = new Error('Token 已失效，请重新登录')
      error.code = 'E_HTTP_401'
      error.httpStatus = 401
      error.hint = 'Token 已失效，请重新登录'
      throw error
    },
    async login() {}, logout() {},
  }
  const { call } = await harness({ gateway: failing })
  const result = await call(createRequest({ url: '/api/projects' }))
  assert.equal(result.status, 401)
  assert.equal(result.json.error.code, 'E_HTTP_401')
  assert.match(result.json.error.hint, /重新登录/)
})
