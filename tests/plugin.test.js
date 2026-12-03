import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, name } from '../index.js'

/** 极简 ctx：只实现插件用到的 get / inject / effect / logger。 */
function createCtx(services = {}) {
  const routes = []
  const disposers = []
  const listeners = new Map()
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {
        const at = routes.indexOf(route)
        if (at >= 0) routes.splice(at, 1)
      }
    },
  }
  const resolve = (key) => (key === 'webServer' ? webServer : services[key]) ?? undefined
  const ctx = {
    logger: { info() {}, warn() {} },
    get: resolve,
    on(event, handler) {
      const set = listeners.get(event) ?? new Set()
      set.add(handler)
      listeners.set(event, set)
      const dispose = () => set.delete(handler)
      disposers.push(dispose)
      return dispose
    },
    inject(names, callback) {
      callback({
        get: resolve,
        effect(fn) {
          const disposer = fn()
          disposers.push(disposer)
          return disposer
        },
        on() {},
      })
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
  }
  return {
    ctx, routes, disposers, webServer, services,
    injectIndex() {
      const table = []
      for (const handler of listeners.get('webserver/index-inject') ?? []) handler(table)
      return table
    },
  }
}

function createResponse() {
  return {
    headersSent: false, writableEnded: false, status: 0, headers: {}, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(payload) { this.body = payload === undefined || payload === null ? '' : String(payload); this.writableEnded = true },
  }
}

function createRequest({ method = 'GET', url = '/', body } = {}) {
  return {
    method,
    url,
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body, 'utf8') },
  }
}

/** 请求插件自己注册的那条路由；返回解析后的响应。 */
async function callRoute(routes, mountPath, { method = 'GET', path = '/', body } = {}) {
  const route = routes.find((entry) => entry.path === mountPath)
  if (route === undefined) throw new Error('路由没有注册：' + mountPath)
  const response = createResponse()
  await route.handler(createRequest({ method, url: mountPath + path, body }), response)
  return {
    status: response.status,
    body: response.body,
    json: response.body === '' ? null : (() => { try { return JSON.parse(response.body) } catch { return null } })(),
  }
}

const configFor = (dir, extra = {}) => ({ dataDir: dir, ...extra })

test('apply：注册挂载路由，初始化完成后 /api/state 可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const { ctx, routes } = createCtx()
  await apply(ctx, configFor(dir))

  assert.equal(name, 'dsh-zentao-bugfix')
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/dsh-zentao-bugfix')

  const state = await callRoute(routes, '/dsh-zentao-bugfix', { path: '/api/state' })
  assert.equal(state.status, 200)
  assert.equal(state.json.value.mountPath, '/dsh-zentao-bugfix')
  assert.equal(state.json.value.tabLabel, '禅道 Bug')
  assert.equal(state.json.value.loggedIn, false)

  // 首次写入才落盘：状态文件必须出现在配置的数据目录里
  const configured = await callRoute(routes, '/dsh-zentao-bugfix', {
    method: 'POST',
    path: '/api/config',
    body: JSON.stringify({ site: 'https://zt.example.com', account: 'admin' }),
  })
  assert.equal(configured.status, 200)
  const onDisk = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.site, 'https://zt.example.com')
})

test('enabled=false：什么都不注册', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const { ctx, routes } = createCtx()
  await apply(ctx, configFor(dir, { enabled: false }))
  assert.equal(routes.length, 0)
})

test('非法配置：加载期直接抛（fiber FAILED），不做静默兜底', () => {
  const { ctx } = createCtx()
  assert.throws(() => apply(ctx, { mountPath: 'nope' }), /mountPath 必须以 \/ 开头/)
  assert.throws(() => apply(ctx, { credentialRef: '1bad' }), /credentialRef/)
})

test('会话服务没接上：/api/session 老实说不可用，而不是假装会话不存在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const withoutService = createCtx()
  await apply(withoutService.ctx, configFor(dir))
  const missing = await callRoute(withoutService.routes, '/dsh-zentao-bugfix', { path: '/api/session?sessionId=s-1' })
  assert.equal(missing.json.value.available, false)
  assert.match(missing.json.value.error, /会话服务/)

  const dir2 = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const withService = createCtx({
    sessionController: {
      async list() { return { items: [{ sessionId: 's-1', cwd: 'E:/repo/proj', running: false, blank: false, updatedAt: 1 }] } },
      async projections() { return { asOfSeq: 1, values: { title: '修 Bug 的会话' } } },
      async prompt() { return { accepted: true } },
    },
  })
  await apply(withService.ctx, configFor(dir2))
  const found = await callRoute(withService.routes, '/dsh-zentao-bugfix', { path: '/api/session?sessionId=s-1' })
  assert.equal(found.json.value.available, true)
  assert.equal(found.json.value.found, true)
  assert.equal(found.json.value.title, '修 Bug 的会话')
})

test('凭据服务：接上后保存密码走 credentials，而不是落进插件自己的文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const sets = []
  const credentials = {
    async describe() { return { configured: false, writable: true } },
    async resolve() { return undefined },
    async set(ref, value) { sets.push([ref, value]) },
    async unset() {},
  }
  const { ctx, routes } = createCtx({ credentials })
  await apply(ctx, configFor(dir))

  const saved = await callRoute(routes, '/dsh-zentao-bugfix', {
    method: 'POST',
    path: '/api/config',
    body: JSON.stringify({ site: 'https://zt.example.com', account: 'admin', password: 'pw' }),
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(sets, [['ZENTAO_PASSWORD', 'pw']])
  assert.equal(saved.body.includes('pw'), false)
})

test('卸载：所有 disposer 回滚，路由随之注销', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const { ctx, routes, disposers } = createCtx()
  await apply(ctx, configFor(dir))
  assert.equal(routes.length, 1)

  for (const disposer of disposers) {
    if (typeof disposer === 'function') disposer()
  }
  assert.equal(routes.length, 0)
})

test('index-inject：desktop getBoot 与浏览器共享公开布局载荷，不发布私有配置，卸载后移除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const { ctx, routes, disposers, injectIndex } = createCtx()
  await apply(ctx, configFor(dir, {
    mountPath: '/custom-zt', tabLabel: '自定义禅道', pageSize: 17,
    promptTemplate: '修复 {id}', token: 'private-token-fixture', credentialRef: 'PRIVATE_TEST_REF',
    requestTimeoutMs: 12345, allowRemote: false,
  }))
  const [injection] = injectIndex()
  assert.deepEqual(injection, {
    kind: 'global', name: '__DSH_ZENTAO_BUGFIX__', value: {
      mountPath: '/custom-zt', tabLabel: '自定义禅道', pageSize: 17, promptTemplate: '修复 {id}',
    },
  })
  for (const privateKey of ['token', 'credentialRef', 'dataDir', 'allowRemote', 'requestTimeoutMs']) {
    assert.equal(Object.hasOwn(injection.value, privateKey), false)
  }
  // 独立 /boot.js 没有被替代；它仍发布同一份安全的面板参数。
  const boot = await callRoute(routes, '/custom-zt', { path: '/boot.js?token=private-token-fixture' })
  assert.equal(boot.status, 200)
  assert.match(boot.body, /custom-zt/)
  assert.equal(boot.body.includes('private-token-fixture'), false)
  for (const dispose of disposers) if (typeof dispose === 'function') dispose()
  assert.deepEqual(injectIndex(), [])
})

test('boot.js：下发布局载荷供面板使用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-plugin-'))
  const { ctx, routes } = createCtx()
  await apply(ctx, configFor(dir, { tabLabel: 'Bug 工作台' }))
  const boot = await callRoute(routes, '/dsh-zentao-bugfix', { path: '/boot.js' })
  assert.equal(boot.status, 200)
  assert.match(boot.body, /__DSH_ZENTAO_BUGFIX__/)
  assert.match(boot.body, /Bug 工作台/)
})
