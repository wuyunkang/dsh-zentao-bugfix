import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { createZentaoClient, describeFailure } from '../lib/zentao-client.js'

/** 造一个假的 Response。`extras.setCookie` 用来模拟禅道下发会话 Cookie。 */
function jsonResponse(status, body, extras = {}) {
  const setCookies = Array.isArray(extras.setCookie) ? extras.setCookie : []
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase()
        if (key === 'location') return extras.location ?? null
        return null
      },
      getSetCookie() {
        return setCookies
      },
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

/**
 * 假 fetch：按 `${method} ${pathname}` 查表；查不到返回 404。
 * 每次调用都记进 calls，便于断言 URL / 方法 / 头 / 体。
 */
function createFetchStub(table, { onCall } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const key = (init.method ?? 'GET') + ' ' + parsed.pathname
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
      signal: init.signal,
      search: parsed.search,
    })
    if (typeof onCall === 'function') return onCall({ url: String(url), init, parsed, calls })
    const entry = table[key]
    if (entry === undefined) return jsonResponse(404, { status: 'fail', error: 'no route: ' + key })
    return typeof entry === 'function' ? entry({ url: String(url), init, parsed }) : entry
  }
  return { fetchImpl, calls }
}

const SITE = 'https://zt.example.com'
const client = (fetchImpl, options = {}) =>
  createZentaoClient({ siteUrl: SITE, timeoutMs: 1000, fetchImpl, ...options })

test('login：POST /api.php/v2/users/login，body 带上账号密码，不带 Token 头', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'POST /api.php/v2/users/login': jsonResponse(200, { status: 'success', token: 'tk-1', user: { account: 'admin' } }),
  })
  const token = await client(fetchImpl).login('admin', 'secret')
  assert.equal(token, 'tk-1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, SITE + '/api.php/v2/users/login')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.Token, undefined)
  assert.equal(calls[0].headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].body), { account: 'admin', password: 'secret' })
})

test('login：禅道说 fail 或没给 token 都算登录失败', async () => {
  const failBody = createFetchStub({ 'POST /api.php/v2/users/login': jsonResponse(200, { status: 'fail', error: '账号或密码错误' }) })
  await assert.rejects(() => client(failBody.fetchImpl).login('admin', 'x'), (error) => error.code === 'E_LOGIN_FAILED')

  const noToken = createFetchStub({ 'POST /api.php/v2/users/login': jsonResponse(200, { status: 'success' }) })
  await assert.rejects(() => client(noToken.fetchImpl).login('admin', 'x'), (error) => error.code === 'E_LOGIN_FAILED')
})

test('登录之后每个请求都带 Token 头', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'POST /api.php/v2/users/login': jsonResponse(200, { status: 'success', token: 'tk-9' }),
    'GET /api.php/v2/projects': jsonResponse(200, { status: 'success', data: { projects: [], pager: { total: 0 } } }),
  })
  const zt = client(fetchImpl)
  await zt.login('admin', 'secret')
  await zt.listProjects()
  assert.equal(calls[1].headers.Token, 'tk-9')
})

test('token 可以直接注入（从上次登录的缓存恢复）', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /api.php/v2/projects': jsonResponse(200, { status: 'success', data: { projects: [], pager: {} } }),
  })
  const zt = client(fetchImpl, { token: 'cached-token' })
  assert.equal(zt.getToken(), 'cached-token')
  await zt.listProjects()
  assert.equal(calls[0].headers.Token, 'cached-token')
})

test('listProjects：解析 data.projects 与 data.pager，并带上分页参数', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /api.php/v2/projects': jsonResponse(200, {
      status: 'success',
      data: { projects: [{ id: 5, name: 'A 项目' }], pager: { total: 1, page: 1, recPerPage: 50 } },
    }),
  })
  const page = await client(fetchImpl).listProjects({ page: 1, recPerPage: 50 })
  assert.deepEqual(page.items, [{ id: 5, name: 'A 项目' }])
  assert.deepEqual(page.pager, { total: 1, page: 1, recPerPage: 50 })
  assert.match(calls[0].search, /recPerPage=50/)
  assert.match(calls[0].search, /pageID=1/)
})

test('listExecutions：走项目下的执行端点', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /api.php/v2/projects/7/executions': jsonResponse(200, {
      status: 'success',
      data: { executions: [{ id: 31, name: '迭代一' }], pager: { total: 1 } },
    }),
  })
  const page = await client(fetchImpl).listExecutions(7)
  assert.deepEqual(page.items, [{ id: 31, name: '迭代一' }])
  assert.equal(calls[0].url, SITE + '/api.php/v2/projects/7/executions')
})

test('listBugs：scope 决定路径，非法 scope 直接拒绝', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /api.php/v2/projects/5/bugs': jsonResponse(200, {
      status: 'success',
      data: { bugs: [{ id: 101, title: '点不动' }], pager: { total: 1 } },
    }),
  })
  const zt = client(fetchImpl)
  const page = await zt.listBugs({ scope: 'projects', scopeId: 5, browseType: 'active' })
  assert.deepEqual(page.items, [{ id: 101, title: '点不动' }])
  assert.equal(calls[0].url.split('?')[0], SITE + '/api.php/v2/projects/5/bugs')
  assert.match(calls[0].search, /browseType=active/)

  await assert.rejects(() => zt.listBugs({ scope: 'nope', scopeId: 5 }), /scope/)
  await assert.rejects(() => zt.listBugs({ scope: 'projects', scopeId: '' }), /scopeID/)
})

test('getBug：取 data.bug', async () => {
  const { fetchImpl } = createFetchStub({
    'GET /api.php/v2/bugs/101': jsonResponse(200, { status: 'success', data: { bug: { id: 101, title: '点不动', steps: '<p>1. 打开</p>' } } }),
  })
  const bug = await client(fetchImpl).getBug(101)
  assert.equal(bug.title, '点不动')
})

test('confirm / resolve / close：PUT 到对应动作端点，body 原样透传', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'PUT /api.php/v2/bugs/101/confirm': jsonResponse(200, { status: 'success' }),
    'PUT /api.php/v2/bugs/101/resolve': jsonResponse(200, { status: 'success' }),
    'PUT /api.php/v2/bugs/101/close': jsonResponse(200, { status: 'success' }),
  })
  const zt = client(fetchImpl)
  await zt.confirmBug(101, { comment: '确认能重现' })
  await zt.resolveBug(101, { resolution: 'fixed', comment: '已修' })
  await zt.closeBug(101, { comment: '验证通过' })

  assert.deepEqual(calls.map((call) => call.method + ' ' + call.url.split('/').pop()), [
    'PUT confirm', 'PUT resolve', 'PUT close',
  ])
  assert.deepEqual(JSON.parse(calls[1].body), { resolution: 'fixed', comment: '已修' })
})

test('resolve 允许不带 body（用默认解决方案）', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'PUT /api.php/v2/bugs/101/resolve': jsonResponse(200, { status: 'success' }),
  })
  await client(fetchImpl).resolveBug(101)
  assert.equal(calls[0].body, undefined)
})

test('serverConfig：匿名读 /?mode=getconfig，拿到版本号', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /': jsonResponse(200, { version: '22.5', edition: 'biz' }),
  })
  const config = await client(fetchImpl).serverConfig()
  assert.equal(config.version, '22.5')
  assert.equal(calls[0].url, SITE + '/?mode=getconfig')
  assert.equal(calls[0].headers.Token, undefined)
})

test('HTTP 非 2xx：按状态码归一化，消息里带上状态码', async () => {
  for (const status of [401, 403, 500]) {
    const { fetchImpl } = createFetchStub({ 'GET /api.php/v2/projects': jsonResponse(status, '') })
    await assert.rejects(
      () => client(fetchImpl).listProjects(),
      (error) => error.code === 'E_HTTP_' + status && error.message.includes(String(status)),
    )
  }
})

test('业务失败：status=fail 按失败处理，不因为 HTTP 200 就当成功', async () => {
  const { fetchImpl } = createFetchStub({
    'GET /api.php/v2/projects': jsonResponse(200, { status: 'fail', error: '缺少参数 scope' }),
  })
  await assert.rejects(() => client(fetchImpl).listProjects(), (error) => {
    assert.equal(error.code, 'E_API_FAILED')
    assert.match(error.message, /缺少参数 scope/)
    return true
  })
})

test('业务失败：error 是对象时也要读成人话，绝不能是 [object Object]', async () => {
  // 禅道最常见的两种对象形态：字段级错误、带 message 的错误
  const fieldLevel = createFetchStub({
    'PUT /api.php/v2/bugs/572/resolve': jsonResponse(200, { status: 'fail', error: { resolvedBuild: '解决版本不能为空' } }),
  })
  await assert.rejects(
    () => client(fieldLevel.fetchImpl).resolveBug(572, { resolution: 'fixed' }),
    (error) => {
      assert.equal(error.code, 'E_API_FAILED')
      assert.doesNotMatch(error.message, /\[object Object\]/)
      assert.match(error.message, /解决版本不能为空/)
      assert.match(error.message, /resolvedBuild/, '字段名要带上，否则不知道说的是哪个字段')
      return true
    },
  )

  const withMessage = createFetchStub({
    'PUT /api.php/v2/bugs/572/resolve': jsonResponse(200, { status: 'fail', error: { message: '该 Bug 已经解决过了' } }),
  })
  await assert.rejects(
    () => client(withMessage.fetchImpl).resolveBug(572, { resolution: 'fixed' }),
    (error) => error.message === '该 Bug 已经解决过了',
  )
})

test('describeFailure：各种失败响应都能给出一句可读的话', () => {
  assert.equal(describeFailure({ status: 'fail', error: '就是不行' }), '就是不行')
  assert.equal(describeFailure({ status: 'fail', message: '顶层 message' }), '顶层 message')
  assert.equal(describeFailure({ status: 'fail', error: { message: '对象里的 message' } }), '对象里的 message')
  assert.equal(
    describeFailure({ status: 'fail', error: { assignedTo: '不能为空', pri: 5 } }),
    'assignedTo：不能为空；pri：5',
  )
  assert.equal(describeFailure({ status: 'fail', error: ['第一条', '第二条'] }), '第一条、第二条')
  // 字段值是数组 —— 禅道的字段级错误就是这种：{resolvedBuild: ["『解决版本』不能为空。"]}
  assert.equal(
    describeFailure({ status: 'fail', error: { resolvedBuild: ['『解决版本』不能为空。'] } }),
    'resolvedBuild：『解决版本』不能为空。',
  )
  assert.equal(
    describeFailure({ status: 'fail', error: { a: ['x', 'y'], b: 'z' } }),
    'a：x、y；b：z',
  )
  assert.equal(describeFailure({ status: 'fail', error: {} }), '禅道拒绝了这次请求（响应里没有说明）')
  assert.equal(describeFailure({ status: 'fail' }), '禅道拒绝了这次请求（响应里没有说明）')
  assert.equal(describeFailure(null), '禅道拒绝了这次请求（响应里没有说明）')

  // 一点可读信息都没有时，至少把原始响应摘出来（截断），而不是丢掉
  const opaque = describeFailure({ status: 'fail', error: { nested: { deep: 'value' } } })
  assert.match(opaque, /nested/)
  assert.ok(opaque.length <= 400)
})

test('超时：抛 E_TIMEOUT，且请求确实被 abort', async () => {
  let aborted = false
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  await assert.rejects(
    () => createZentaoClient({ siteUrl: SITE, timeoutMs: 20, fetchImpl }).listProjects(),
    (error) => error.code === 'E_TIMEOUT',
  )
  assert.equal(aborted, true)
})

test('网络层异常：抛 E_NETWORK', async () => {
  const fetchImpl = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(
    () => createZentaoClient({ siteUrl: SITE, timeoutMs: 1000, fetchImpl }).listProjects(),
    (error) => error.code === 'E_NETWORK',
  )
})

test('响应不是 JSON 时不崩：按原文本塞进消息', async () => {
  const { fetchImpl } = createFetchStub({ 'GET /api.php/v2/projects': jsonResponse(200, '<html>登录页</html>') })
  await assert.rejects(
    () => client(fetchImpl).listProjects(),
    (error) => error.code === 'E_API_FAILED' && /登录页|无法解析/.test(error.message),
  )
})

test('站点地址为空时构造客户端就失败（加载期/配置期，不是请求期）', () => {
  assert.throws(() => createZentaoClient({ siteUrl: '' }), /不能为空/)
})

// ---------------------------------------------------------------- 二进制（Bug 里的图片）

/** 造一个带 arrayBuffer/headers 的假 Response。 */
function binaryResponse(status, bytes, contentType, contentLength, extras = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const setCookies = Array.isArray(extras.setCookie) ? extras.setCookie : []
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase()
        if (key === 'content-type') return contentType ?? null
        if (key === 'content-length') return contentLength ?? null
        if (key === 'location') return extras.location ?? null
        return null
      },
      getSetCookie() {
        return setCookies
      },
    },
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    },
    async text() {
      return buffer.toString('utf8')
    },
  }
}

test('fetchBinary：带回字节与 content-type，并且带上 Token 头', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'GET /zentao/file-read-11.png': binaryResponse(200, Buffer.from([1, 2, 3, 4]), 'image/png'),
  })
  const zt = client(fetchImpl, { token: 'tk-1' })
  const file = await zt.fetchBinary('https://zt.example.com/zentao/file-read-11.png')
  assert.equal(file.contentType, 'image/png')
  assert.deepEqual([...file.bytes], [1, 2, 3, 4])
  assert.equal(calls[0].headers.Token, 'tk-1')
})

test('fetchBinary：图片太大就拒绝（先看 content-length，不把几 MB 读进内存）', async () => {
  const { fetchImpl } = createFetchStub({
    'GET /huge.png': binaryResponse(200, Buffer.from([0]), 'image/png', '99999999'),
  })
  await assert.rejects(
    () => client(fetchImpl).fetchBinary('https://zt.example.com/huge.png', { maxBytes: 1024 }),
    (error) => error.code === 'E_TOO_LARGE',
  )
})

test('fetchBinary：没有 content-length 时按实际字节数拦', async () => {
  const { fetchImpl } = createFetchStub({
    'GET /big.png': binaryResponse(200, Buffer.alloc(2048), 'image/png'),
  })
  await assert.rejects(
    () => client(fetchImpl).fetchBinary('https://zt.example.com/big.png', { maxBytes: 1024 }),
    (error) => error.code === 'E_TOO_LARGE',
  )
})

test('fetchBinary：非 2xx 与非 http 地址都拒绝（不做 SSRF 的跳板）', async () => {
  const { fetchImpl } = createFetchStub({ 'GET /nope.png': binaryResponse(404, '', 'text/html') })
  await assert.rejects(
    () => client(fetchImpl).fetchBinary('https://zt.example.com/nope.png'),
    (error) => error.code === 'E_HTTP_404',
  )

  const zt = client(fetchImpl)
  await assert.rejects(() => zt.fetchBinary('file:///C:/secret.png'), (error) => error.code === 'E_INVALID_PARAM')
  await assert.rejects(() => zt.fetchBinary('not-a-url'), (error) => error.code === 'E_INVALID_PARAM')
})

// --------------------------------------------------------------- 会话 Cookie
//
// Bug 截图走的是禅道**网页**入口（`index.php?m=file&f=read`），只认会话 Cookie；
// 只带 API Token 时禅道 302 到登录页，代理拿到一坨 HTML —— 面板上就是一张打不开的图。

test('会话 Cookie：收下登录响应里的 Set-Cookie，之后的请求原样带回去', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'POST /api.php/v2/users/login': jsonResponse(200, { status: 'success', token: 'tk-1' }, {
      // 只取第一段 name=value：Path/HttpOnly/Expires 这些由浏览器管，服务端不必回放。
      setCookie: ['zentaosid=abc123; path=/; HttpOnly', 'lang=zh-cn; expires=Thu, 29-Oct-2026 01:54:04 GMT; Max-Age=2592000; path=/'],
    }),
    'GET /api.php/v2/projects': jsonResponse(200, { status: 'success', data: { projects: [], pager: {} } }),
  })
  const zt = client(fetchImpl)
  await zt.login('admin', 'secret')
  assert.deepEqual(zt.getCookieNames().sort(), ['lang', 'zentaosid'])
  // Cookie 的值等同于登录态：对外只给名字，不给值。
  assert.equal(JSON.stringify(zt.getCookieNames()).includes('abc123'), false)

  await zt.listProjects()
  assert.equal(calls[1].headers.Cookie, 'zentaosid=abc123; lang=zh-cn')
})

test('取图片：带上会话 Cookie（这是图片能打开的前提）', async () => {
  const { fetchImpl, calls } = createFetchStub({
    'POST /api.php/v2/users/login': jsonResponse(200, { status: 'success', token: 'tk-1' }, {
      setCookie: ['zentaosid=abc123; path=/; HttpOnly'],
    }),
    'GET /index.php': binaryResponse(200, Buffer.from([1, 2]), 'image/png'),
  })
  const zt = client(fetchImpl)
  await zt.login('admin', 'secret')
  const file = await zt.fetchBinary('https://zt.example.com/index.php?m=file&f=read&fileID=955')

  assert.equal(file.contentType, 'image/png')
  assert.equal(calls[1].headers.Cookie, 'zentaosid=abc123')
})

test('取图片：重定向到登录页时抛 E_NEED_LOGIN，并说清「Token 对它无效」', async () => {
  const { fetchImpl } = createFetchStub({
    'GET /index.php': jsonResponse(302, '', {
      location: '/index.php?m=user&f=login&referer=L2luZGV4LnBocA==',
      setCookie: ['zentaosid=fresh-anon; path=/; HttpOnly'],
    }),
  })
  await assert.rejects(
    () => client(fetchImpl).fetchBinary('https://zt.example.com/index.php?m=file&f=read&fileID=955'),
    (error) => {
      assert.equal(error.code, 'E_NEED_LOGIN')
      assert.match(error.message, /网页入口/)
      assert.match(error.hint ?? '', /登录/)
      return true
    },
  )
})

test('取图片：同站重定向会带着 Cookie 跟过去，并且收下沿途新发的 Cookie', async () => {
  const seen = []
  const jar = Object.create(null)
  jar.zentaosid = 'stale'
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), cookie: init.headers?.Cookie ?? null, redirect: init.redirect })
    if (String(url).includes('m=file')) {
      return jsonResponse(302, '', {
        location: '/data/upload/1/955.png',
        setCookie: ['zentaosid=rotated; path=/; HttpOnly'],
      })
    }
    return binaryResponse(200, Buffer.from([9, 9]), 'image/png')
  }
  const zt = client(fetchImpl, { cookieJar: jar })
  const file = await zt.fetchBinary('https://zt.example.com/index.php?m=file&f=read&fileID=955')

  assert.equal(file.contentType, 'image/png')
  assert.equal(seen.length, 2)
  // 关键：不是 `redirect: follow` —— 那样既拿不到中途的 Set-Cookie，也可能把会话带到别的站。
  assert.equal(seen[0].redirect, 'manual')
  assert.equal(seen[0].cookie, 'zentaosid=stale')
  assert.equal(seen[1].url, 'https://zt.example.com/data/upload/1/955.png')
  assert.equal(seen[1].cookie, 'zentaosid=rotated', '跟重定向时要带上刚换的会话')
})

test('取图片：跟到站外一律拒绝（不能把会话 Cookie 送给别的主机）', async () => {
  let outOfSiteHits = 0
  const fetchImpl = async (url) => {
    if (String(url).includes('evil.example.com')) {
      outOfSiteHits += 1
      return binaryResponse(200, Buffer.from([1]), 'image/png')
    }
    return jsonResponse(302, '', { location: 'https://evil.example.com/steal.png' })
  }
  await assert.rejects(
    () => client(fetchImpl).fetchBinary('https://zt.example.com/index.php?m=file&f=read&fileID=955'),
    (error) => error.code === 'E_INVALID_PARAM',
  )
  assert.equal(outOfSiteHits, 0, '站外那一跳根本不该发出去')
})

test('会话 Cookie：只发给禅道本站，别的地址一个字节都不带', async () => {
  const jar = Object.create(null)
  jar.zentaosid = 'abc123'
  const { fetchImpl, calls } = createFetchStub({
    'GET /a.png': binaryResponse(200, Buffer.from([1]), 'image/png'),
  })
  await client(fetchImpl, { cookieJar: jar }).fetchBinary('https://other.example.com/a.png')
  assert.equal(calls[0].headers.Cookie, undefined)
})

// --------------------------------------------------------------- 网页表单登录
//
// API Token 只对 `api.php` 有效；Bug 截图走 `index.php?m=file&f=read`，只认网页会话 ——
// 实测带着 API 登录下发的 zentaosid 请求图片仍然 302 到登录页。所以必须按禅道登录页
// 自己的 `window.safeSubmit` 走一遍网页登录：refreshRandom 拿 rand → md5(md5(明文)+rand)。

/** 假禅道网页入口：按 `m`/`f` 分发，记录每次请求。 */
function webStub({ rand = '1944840631', loginBody = null, loginStatus = 200, pingStatus = 200, setCookie = [] } = {}) {
  const seen = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const method = init.method ?? 'GET'
    const action = (parsed.searchParams.get('m') ?? '') + '/' + (parsed.searchParams.get('f') ?? '')
    seen.push({ action, method, headers: init.headers ?? {}, body: init.body ?? null, redirect: init.redirect })

    if (action === 'user/refreshRandom') {
      return jsonResponse(200, rand, setCookie.length === 0 ? {} : { setCookie })
    }
    if (action === 'user/login') {
      const payload = loginBody ?? { result: 'success', locate: '/index.php?m=my&f=index' }
      return jsonResponse(loginStatus, payload)
    }
    if (action === 'misc/ping') return jsonResponse(pingStatus, pingStatus === 200 ? '' : '')
    return jsonResponse(404, '')
  }
  return { fetchImpl, seen }
}

test('网页登录：先取 refreshRandom，再用 md5(md5(密码)+rand) POST（口径同禅道登录页）', async () => {
  const { fetchImpl, seen } = webStub({ rand: '1944840631' })
  const jar = Object.create(null)
  await client(fetchImpl, { cookieJar: jar }).loginWebSession('wyk', 'secret')

  assert.deepEqual(seen.map((entry) => entry.action), ['user/refreshRandom', 'user/login', 'misc/ping'])
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[1].method, 'POST')
  assert.equal(seen[1].headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8')
  // 禅道按这个头决定回 HTML 还是回 JSON 回执，浏览器里 `$.post` 同样带它。
  assert.equal(seen[1].headers['X-Requested-With'], 'XMLHttpRequest')
  // 绝不用 `redirect: follow`：网页入口没登录时就是 302，那正是要看见的信号。
  assert.equal(seen[1].redirect, 'manual')

  const form = new URLSearchParams(seen[1].body)
  assert.equal(form.get('account'), 'wyk')
  assert.equal(form.get('verifyRand'), '1944840631')
  assert.equal(form.get('referer'), '/')
  assert.equal(form.get('keepLogin'), '1')
  // md5(md5('secret') + '1944840631')
  const expected = createHash('md5').update(createHash('md5').update('secret').digest('hex') + '1944840631').digest('hex')
  assert.equal(form.get('password'), expected)
  assert.notEqual(form.get('password'), 'secret', '明文密码绝不能原样发出去')
  // 'secret' 全是小写字母：复杂度 4，既不是 7 也不是 15 → 强度 0（与登录页脚本一致）。
  assert.equal(form.get('passwordStrength'), '0')
})

test('网页登录：两步必须共用同一个会话 Cookie（rand 存在会话里）', async () => {
  const { fetchImpl, seen } = webStub({ setCookie: ['zentaosid=session-1; path=/; HttpOnly'] })
  await client(fetchImpl, {}).loginWebSession('wyk', 'secret')
  // 第一次请求还没有 Cookie；取回 rand 的同时拿到会话，POST 时必须带上同一个。
  assert.equal(seen[0].headers.Cookie, undefined)
  assert.equal(seen[1].headers.Cookie, 'zentaosid=session-1')
  assert.equal(seen[2].headers.Cookie, 'zentaosid=session-1')
})

test('网页登录：必须带同源 Referer（禅道 22.1 的 CSRF 校验会挡掉没有来源的提交）', async () => {
  /*
   * 这个坑踩过：登录 POST 不带 Referer 时，禅道**不处理这次提交**，而是把登录页原样渲染回来
   * （HTTP 200 + 一整页 HTML）。现象和「登录成功了但会话没建立」一模一样，极难猜。
   * 实测：本站根 / 登录页地址 / 裸 index.php 都放行，站外与空值都被挡。
   */
  const { fetchImpl, seen } = webStub({})
  await client(fetchImpl, {}).loginWebSession('wyk', 'secret')
  for (const entry of seen) {
    assert.equal(entry.headers.Referer, 'https://zt.example.com/', '每个网页请求都要带同源 Referer：' + entry.action)
  }
})

test('网页登录：禅道说 fail 就把它的原话端出来，不吞掉原因', async () => {
  const { fetchImpl } = webStub({ loginBody: { result: 'fail', message: '用户名或密码错误' } })
  await assert.rejects(
    () => client(fetchImpl, {}).loginWebSession('wyk', 'bad'),
    (error) => {
      assert.equal(error.code, 'E_LOGIN_FAILED')
      assert.match(error.message, /用户名或密码错误/)
      return true
    },
  )
})

test('网页登录：探针异常不否定禅道明说的成功（假阴性会让截图整轮都修不好）', async () => {
  /*
   * 探针（`misc&f=ping` 未登录 302）是我们推断出来的信号，回执才是禅道的原话。
   * 判错的代价不对称：把成功判成失败 → 额度用掉、`webLoggedIn` 永远为假，
   * 这一轮进程里截图再也好不了；把失败判成成功 → 用户在详情里看到一句图片打不开。
   * 所以回执明说 success 时就认它。
   */
  const { fetchImpl } = webStub({ loginBody: { result: 'success' }, pingStatus: 302 })
  await assert.doesNotReject(() => client(fetchImpl, {}).loginWebSession('wyk', 'secret'))
})

test('网页登录：回执没明说成功、探针又说没登录 → 不冒充成功', async () => {
  const { fetchImpl } = webStub({ loginBody: { message: '请稍后再试' }, pingStatus: 302 })
  await assert.rejects(
    () => client(fetchImpl, {}).loginWebSession('wyk', 'secret'),
    (error) => {
      assert.equal(error.code, 'E_NEED_LOGIN')
      assert.match(error.message, /仍然把需要登录的地址送去登录页/)
      assert.match(error.message, /请稍后再试/, '禅道给的原因要带上')
      return true
    },
  )
})

test('网页登录：回执没有可识别的字段，但探针说已登录 → 算成功', async () => {
  // 禅道各版本回执格式不一，所以判定以探针为准而不是读字段。
  const { fetchImpl } = webStub({ loginBody: { ok: 1 }, pingStatus: 200 })
  await assert.doesNotReject(() => client(fetchImpl, {}).loginWebSession('wyk', 'secret'))
})

test('网页登录：refreshRandom 没给出数字就明确报错，不去拼一个瞎猜的密码', async () => {
  const { fetchImpl, seen } = webStub({ rand: '<html>登录页</html>' })
  await assert.rejects(
    () => client(fetchImpl, {}).loginWebSession('wyk', 'secret'),
    (error) => {
      assert.equal(error.code, 'E_LOGIN_FAILED')
      assert.match(error.message, /随机数/)
      return true
    },
  )
  assert.equal(seen.length, 1, '拿不到 rand 就不该继续发登录请求')
})
