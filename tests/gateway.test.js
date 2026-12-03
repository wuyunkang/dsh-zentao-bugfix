import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createZentaoGateway } from '../lib/gateway.js'

/** 内存版状态存储，只实现 gateway 用到的几个方法。 */
function fakeStore(initial = {}) {
  const state = {
    site: initial.site ?? '',
    account: initial.account ?? '',
    selection: { projectId: null, projectName: '', executionId: null, executionName: '' },
  }
  return {
    getState: () => ({ ...state, selection: { ...state.selection } }),
    async setSite(value) { state.site = String(value ?? '') },
    async setAccount(value) { state.account = String(value ?? '') },
  }
}

function fakeSecrets(password = null) {
  const box = {
    value: password,
    sets: [],
    async get() { return box.value },
    async set(value) { box.sets.push(value); box.value = value },
    async clear() { box.value = null },
    async describe() { return { stored: box.value !== null, source: 'file', writable: true, note: '' } },
  }
  return box
}

/** 假的 zentao 客户端工厂：记录构造参数，login 可注入行为。 */
function fakeFactory({ loginResult = 'tk-1', loginError = null } = {}) {
  const created = []
  const calls = []
  const createClient = (options) => {
    created.push(options)
    const client = {
      options,
      async login(account, passwordValue) {
        calls.push({ kind: 'login', account, password: passwordValue, siteUrl: options.siteUrl })
        if (loginError !== null) throw loginError
        client.token = loginResult
        return loginResult
      },
      getToken: () => client.token ?? options.token ?? null,
      async listProjects() { calls.push({ kind: 'listProjects', token: client.token ?? options.token ?? null }); return { items: [], pager: {} } },
    }
    return client
  }
  return { createClient, created, calls }
}

const gatewayOf = (overrides = {}) => {
  const store = overrides.store ?? fakeStore()
  const secrets = overrides.secrets ?? fakeSecrets()
  const factory = overrides.factory ?? fakeFactory()
  const gateway = createZentaoGateway({
    store,
    secrets,
    logger: { warn() {}, info() {} },
    requestTimeoutMs: 1000,
    createClient: factory.createClient,
    ...overrides.options,
  })
  return { gateway, store, secrets, factory }
}

test('没有站点：要客户端时抛 not-configured，而不是发出一个打到空地址的请求', async () => {
  const { gateway } = gatewayOf()
  await assert.rejects(() => gateway.client(), (error) => error.code === 'not-configured')
})

test('有站点没登录：抛 not-logged-in（面板据此弹「去登录」）', async () => {
  const { gateway } = gatewayOf({ store: fakeStore({ site: 'https://zt.example.com' }) })
  await assert.rejects(() => gateway.client(), (error) => error.code === 'not-logged-in')
})

test('登录：把站点与账号落盘，Token 只留在内存', async () => {
  const store = fakeStore()
  const secrets = fakeSecrets()
  const { gateway, factory } = gatewayOf({ store, secrets })

  const status = await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })
  assert.equal(status.loggedIn, true)
  assert.equal(status.site, 'https://zt.example.com')
  assert.equal(status.account, 'admin')
  // 密码存进凭据层
  assert.deepEqual(secrets.sets, ['pw'])
  // 站点与账号进状态文件
  assert.equal(store.getState().site, 'https://zt.example.com')
  assert.equal(store.getState().account, 'admin')
  // 随后的客户端带上 Token
  const client = await gateway.client()
  assert.equal(client.getToken(), 'tk-1')
  assert.equal(factory.calls[0].siteUrl, 'https://zt.example.com')
})

test('登录：不传密码时用已保存的密码（重启后不必重新输入）', async () => {
  const { gateway, factory } = gatewayOf({
    store: fakeStore({ site: 'https://zt.example.com', account: 'admin' }),
    secrets: fakeSecrets('saved-pw'),
  })
  await gateway.login({})
  assert.equal(factory.calls[0].password, 'saved-pw')
})

test('登录：站点没给但已经保存过，就用保存的；都没有则明确报错', async () => {
  const saved = gatewayOf({ store: fakeStore({ site: 'https://zt.example.com' }), secrets: fakeSecrets('pw') })
  await saved.gateway.login({ account: 'admin' })
  assert.equal(saved.factory.calls[0].siteUrl, 'https://zt.example.com')

  const empty = gatewayOf()
  await assert.rejects(() => empty.gateway.login({ account: 'admin', password: 'pw' }), /站点/)
})

test('登录：账号或密码缺失时给出明确原因（不是一句「登录失败」）', async () => {
  const { gateway } = gatewayOf({ store: fakeStore({ site: 'https://zt.example.com' }) })
  await assert.rejects(() => gateway.login({ password: 'pw' }), /账号/)
  await assert.rejects(() => gateway.login({ account: 'admin' }), /密码/)
})

test('登录失败：不落盘账号、不留半截 Token', async () => {
  const store = fakeStore({ site: 'https://zt.example.com' })
  const failure = Object.assign(new Error('账号或密码不对'), { code: 'E_LOGIN_FAILED' })
  const { gateway } = gatewayOf({ store, factory: fakeFactory({ loginError: failure }) })

  await assert.rejects(() => gateway.login({ account: 'admin', password: 'bad' }), (error) => error.code === 'E_LOGIN_FAILED')
  assert.equal(store.getState().account, '')
  assert.equal(gateway.getStatus().loggedIn, false)
  await assert.rejects(() => gateway.client(), (error) => error.code === 'not-logged-in')
})

test('换站点：旧 Token 立即失效（Token 只对登录时的那个站点有效）', async () => {
  const store = fakeStore()
  const { gateway } = gatewayOf({ store })
  await gateway.login({ site: 'https://a.example.com', account: 'admin', password: 'pw' })
  assert.equal(gateway.getStatus().loggedIn, true)

  // 直接改状态文件里的站点，模拟面板上换了地址
  await store.setSite('https://b.example.com')
  assert.equal(gateway.getStatus().loggedIn, false)
  await assert.rejects(() => gateway.client(), (error) => error.code === 'not-logged-in')
})

test('logout：丢 Token 但保留站点、账号与密码（下次一键登录）', async () => {
  const store = fakeStore()
  const secrets = fakeSecrets()
  const { gateway } = gatewayOf({ store, secrets })
  await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })

  gateway.logout()
  assert.equal(gateway.getStatus().loggedIn, false)
  assert.equal(gateway.getStatus().site, 'https://zt.example.com')
  assert.equal(store.getState().account, 'admin')
  assert.equal(secrets.value, 'pw')
})

test('改密码：下一次 client() 用的是新密码登录后的 Token', async () => {
  const store = fakeStore()
  const secrets = fakeSecrets('old')
  const { gateway, factory } = gatewayOf({ store, secrets })
  await gateway.login({ site: 'https://zt.example.com', account: 'admin' })

  const second = fakeFactory({ loginResult: 'tk-2' })
  const swapped = createZentaoGateway({
    store, secrets, logger: {}, requestTimeoutMs: 1000, createClient: second.createClient,
  })
  await swapped.login({ password: 'new' })
  assert.equal(second.calls[0].password, 'new')
  assert.equal((await swapped.client()).getToken(), 'tk-2')
  assert.equal(factory.calls.length, 1)
})

test('getStatus：永不回传 Token、密码或会话 Cookie 的值', async () => {
  const { gateway } = gatewayOf({ factory: webLoginFactory() })
  await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })
  await gateway.ensureWebSession()
  const status = gateway.getStatus()
  assert.deepEqual(Object.keys(status).sort(), ['account', 'loggedIn', 'site', 'webSession', 'webSessionError'])
  // `webSession` 只回「网页入口通不通」，不回 Cookie 的名字更不回值。
  assert.equal(status.webSession, true)
  assert.equal(status.webSessionError, '')
  assert.equal(JSON.stringify(status).includes('pw'), false)
  assert.equal(JSON.stringify(status).includes('tk-'), false)
  assert.equal(JSON.stringify(status).includes('sess-web'), false)
  assert.equal(JSON.stringify(status).includes('zentaosid'), false)
})

// --------------------------------------------------------------- 网页会话 Cookie
//
// Bug 截图走 `index.php?m=file&f=read`（网页入口），只认**网页会话**。
//
// 关键事实（实测确认）：API 登录（`/api/users/login`）拿到的 `zentaosid` 网页入口**不认** ——
// 带着它请求图片照样 302 到登录页。所以「能不能看截图」取决于有没有做过**网页表单登录**
// （`client.loginWebSession`），而不是 Cookie 罐里有没有东西。

/** 假工厂：记录每个客户端，`loginWebSession` 可注入成功 / 失败。 */
function webLoginFactory({ webLoginError = null, cookie = 'zentaosid=sess-web', loginResult = 'tk-1' } = {}) {
  const created = []
  const webLogins = []
  const createClient = (options) => {
    created.push(options)
    const client = {
      options,
      async login() {
        // API 登录也会下发 Cookie —— 正是这个 Cookie 让「有 Cookie 就能看图」看起来成立，
        // 实际上网页入口不认它。
        if (options.cookieJar !== null && typeof options.cookieJar === 'object') options.cookieJar.zentaosid = 'sess-api'
        client.token = loginResult
        return loginResult
      },
      async loginWebSession(account, passwordValue) {
        webLogins.push({ account, password: passwordValue, jar: options.cookieJar })
        if (webLoginError !== null) throw webLoginError
        if (cookie !== '' && options.cookieJar !== null && typeof options.cookieJar === 'object') {
          options.cookieJar.zentaosid = cookie.slice('zentaosid='.length)
        }
        return { ok: true, rand: '42' }
      },
      getToken: () => client.token ?? options.token ?? null,
      getCookieNames: () => Object.keys(options.cookieJar ?? {}),
    }
    return client
  }
  return { createClient, created, webLogins }
}

test('网页会话 Cookie 会传给之后每一个客户端（客户端是每次请求新建的）', async () => {
  const factory = webLoginFactory()
  const { gateway } = gatewayOf({ factory })
  await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })

  const first = await gateway.client()
  const second = await gateway.client()
  assert.notEqual(first, second, '每次都是新客户端')
  // 同一个罐对象：任何一个请求刷新的 Cookie，后面的请求都能用上。
  assert.equal(first.options.cookieJar, second.options.cookieJar)
})

test('ensureWebSession：走的是**网页表单登录**，不是再发一次 API 登录', async () => {
  const store = fakeStore({ site: 'https://zt.example.com', account: 'admin' })
  const secrets = fakeSecrets('pw')
  const factory = webLoginFactory()
  const { gateway } = gatewayOf({ store, secrets, factory })
  await gateway.login({})

  assert.equal(gateway.getStatus().webSession, false, 'API 登录之后网页入口仍不可用')
  assert.equal(await gateway.ensureWebSession(), true)
  assert.deepEqual(factory.webLogins, [{ account: 'admin', password: 'pw', jar: factory.created[1].cookieJar }])
  assert.equal(gateway.getStatus().webSession, true)

  const before = factory.created.length
  assert.equal(await gateway.ensureWebSession(), true)
  assert.equal(factory.created.length, before, '已经通了就不再登录')
})

test('ensureWebSession：网页登录失败时返回 false，并把「截图不可用」如实报给面板', async () => {
  const store = fakeStore({ site: 'https://zt.example.com', account: 'admin' })
  const secrets = fakeSecrets('pw')
  const failure = Object.assign(new Error('禅道拒绝了网页登录：密码错误'), { code: 'E_LOGIN_FAILED' })
  const factory = webLoginFactory({ webLoginError: failure })
  const { gateway } = gatewayOf({ store, secrets, factory })
  await gateway.login({})

  assert.equal(await gateway.ensureWebSession(), false)
  assert.equal(gateway.getStatus().webSession, false, '失败就不能说「可用」')
  // 原因要能到面板上（否则用户只知道「截图不可用」，不知道为什么）。
  assert.match(gateway.getStatus().webSessionError, /密码错误/)
})

test('ensureWebSession：补网页登录有上限，不会把禅道账号试到锁掉', async () => {
  const store = fakeStore({ site: 'https://zt.example.com', account: 'admin' })
  const secrets = fakeSecrets('pw')
  const failure = Object.assign(new Error('密码错误'), { code: 'E_LOGIN_FAILED' })
  const factory = webLoginFactory({ webLoginError: failure })
  const { gateway } = gatewayOf({ store, secrets, factory })
  await gateway.login({})

  assert.equal(await gateway.ensureWebSession(), false)
  assert.equal(factory.webLogins.length, 1, '第一次补网页登录')
  assert.equal(await gateway.ensureWebSession(), false)
  assert.equal(factory.webLogins.length, 1, '同一个进程里不再重试')

  // force 只允许一次：路由层「会话过期」那条重试路径用得上，但不能变成循环。
  assert.equal(await gateway.ensureWebSession({ force: true }), false)
  assert.equal(factory.webLogins.length, 2, 'force 允许一次')
  assert.equal(await gateway.ensureWebSession({ force: true }), false)
  assert.equal(factory.webLogins.length, 2, 'force 也只允许一次')

  // 用户重新登录 = 新的开始，额度重置。
  await gateway.login({})
  assert.equal(await gateway.ensureWebSession(), false)
  assert.equal(factory.webLogins.length, 3, '显式登录后额度重置')
})

test('ensureWebSession：没登录 / 没存密码时安静地返回 false，不去打禅道', async () => {
  const noLogin = gatewayOf({ store: fakeStore({ site: 'https://zt.example.com', account: 'admin' }) })
  assert.equal(await noLogin.gateway.ensureWebSession(), false)
  assert.equal(noLogin.factory.created.length, 0)

  const factory = webLoginFactory()
  const noPassword = gatewayOf({
    store: fakeStore({ site: 'https://zt.example.com', account: 'admin' }),
    secrets: fakeSecrets(null),
    factory,
  })
  await noPassword.gateway.login({ password: 'pw' })
  noPassword.secrets.value = null
  assert.equal(await noPassword.gateway.ensureWebSession(), false)
  assert.equal(factory.webLogins.length, 0, '没密码就不该去试')
})

test('logout：网页会话状态与 Token 一起清掉', async () => {
  const factory = webLoginFactory()
  const { gateway } = gatewayOf({ factory })
  await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })
  await gateway.ensureWebSession()
  assert.equal(gateway.getStatus().webSession, true)
  const before = (await gateway.client()).options.cookieJar

  gateway.logout()
  assert.equal(gateway.getStatus().webSession, false)
  await assert.rejects(() => gateway.client(), (error) => error.code === 'not-logged-in')
  // 重新登录后是新的一份罐：旧站点的会话不会跟着新站点走。
  await gateway.login({ site: 'https://zt.example.com', account: 'admin', password: 'pw' })
  const after = (await gateway.client()).options.cookieJar
  assert.notEqual(after, before)
})
