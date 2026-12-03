import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

/**
 * 端到端冒烟：把插件注册的路由真的挂到一个 http server 上，再用真 fetch 打它。
 *
 * 单元测试用的是手搓的 request/response 替身，这里换成真实的 Node HTTP 栈 ——
 * 它能证到替身证不到的两件事：
 * 1. `lib/static.js` 的白名单路径与磁盘上的 `web/*` 文件真的对得上（漏登记就是面板一片空）;
 * 2. 面板页里的相对路径（`./web/panel.css` 之类）在真实 URL 解析下确实落在插件的路由前缀内。
 */

/** 极简 ctx：只实现插件用到的 get / inject / effect / logger。 */
function createCtx(services = {}) {
  const routes = []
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
  return {
    routes,
    ctx: {
      logger: { info() {}, warn() {} },
      get: resolve,
      on() {},
      inject(names, callback) {
        callback({ get: resolve, effect: (fn) => fn(), on() {} })
      },
      effect(fn) {
        return fn()
      },
    },
  }
}

/** 起一个只服务插件路由的临时 http server；返回基地址与关闭函数。 */
async function startServer(routes, mountPath) {
  const route = routes[0]
  const server = createServer((request, response) => {
    route.handler(request, response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    base: 'http://127.0.0.1:' + port + mountPath,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('端到端：面板页、boot.js 与静态资源都能通过真实 HTTP 取到', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-e2e-'))
  const { ctx, routes } = createCtx()
  await apply(ctx, { dataDir: dir })
  const server = await startServer(routes, '/dsh-zentao-bugfix')

  try {
    const state = await fetch(server.base + '/api/state')
    assert.equal(state.status, 200)
    const stateBody = await state.json()
    assert.equal(stateBody.ok, true)
    assert.equal(stateBody.value.mountPath, '/dsh-zentao-bugfix')

    const panel = await fetch(server.base + '/panel')
    assert.equal(panel.status, 200)
    assert.match(panel.headers.get('content-type'), /text\/html/)
    const html = await panel.text()
    assert.match(html, /href="\.\/web\/panel\.css"/)
    assert.match(html, /src="\.\/web\/panel\.js"/)
    assert.match(html, /src="\.\/boot\.js"/)

    const boot = await fetch(server.base + '/boot.js')
    assert.equal(boot.status, 200)
    assert.match(boot.headers.get('content-type'), /javascript/)
    assert.match(await boot.text(), /__DSH_ZENTAO_BUGFIX__/)

    // 静态资源真的存在且是脚本/样式：漏登记或文件名写错这里就会 404
    const css = await fetch(server.base + '/web/panel.css')
    assert.equal(css.status, 200)
    assert.match(css.headers.get('content-type'), /text\/css/)
    assert.ok((await css.text()).length > 100)

    const js = await fetch(server.base + '/web/panel.js')
    assert.equal(js.status, 200)
    const jsBody = await js.text()
    assert.match(jsBody, /__DSH_ZENTAO_BUGFIX__/)
    // 面板前端只走相对路径，不能出现写死的挂载前缀
    assert.equal(jsBody.includes('"/dsh-zentao-bugfix'), false)

    // 未知静态资源按 404，不是把 index.html 当 JS 回去
    const missing = await fetch(server.base + '/web/../index.html')
    assert.equal(missing.status, 404)

    // 什么都没配就问业务接口：给出「还没配置」的可读 400，而不是 500
    const projects = await fetch(server.base + '/api/projects')
    assert.equal(projects.status, 400)
    const failure = await projects.json()
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'not-configured')
    assert.match(failure.error.message, /站点/)

    // 面板所在的「当前会话」：这台 DSH 的 profile 里没有会话服务时如实回报，而不是 500
    const session = await fetch(server.base + '/api/session?sessionId=s-1')
    assert.equal(session.status, 200)
    const sessionValue = (await session.json()).value
    assert.equal(typeof sessionValue.available, 'boolean')
    assert.equal(sessionValue.sessionId, 's-1')
  } finally {
    await server.close()
  }
})

test('端到端：写操作真的会改到状态文件（面板→HTTP→store 这条链路）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-e2e-'))
  const { ctx, routes } = createCtx()
  await apply(ctx, { dataDir: dir })
  const server = await startServer(routes, '/dsh-zentao-bugfix')

  try {
    const saved = await fetch(server.base + '/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'zentao.example.com', account: 'admin' }),
    })
    assert.equal(saved.status, 200)
    const body = await saved.json()
    // 没写协议时补 http://，并落盘规范化后的地址
    assert.equal(body.value.site, 'http://zentao.example.com')

    const state = await (await fetch(server.base + '/api/state')).json()
    assert.equal(state.value.site, 'http://zentao.example.com')
    assert.equal(state.value.account, 'admin')

    // 配好站点之后，图片代理只认这个站点：跨站地址在真实 HTTP 下也必须 403
    // （这个校验发生在要求登录之前，所以未登录也能验到）
    const cross = await fetch(server.base + '/api/attachment?url=' + encodeURIComponent('https://evil.example.com/x.png'))
    assert.equal(cross.status, 403)
    assert.match((await cross.json()).error.message, /只允许取当前禅道站点/)

    const missing = await fetch(server.base + '/api/attachment')
    assert.equal(missing.status, 400)
  } finally {
    await server.close()
  }
})
