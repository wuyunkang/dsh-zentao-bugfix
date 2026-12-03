/**
 * 禅道 API v2 的最小客户端。
 *
 * 零依赖：只用 node 内置 fetch，端点是照着禅道官方 SDK（zentao-api）的生成式注册表
 * 一条条核过的，不凭记忆写：
 *
 *   登录          POST {api}/users/login            { account, password } → { status, token }
 *   项目列表      GET  {api}/projects
 *   项目下执行    GET  {api}/projects/{id}/executions
 *   Bug 列表      GET  {api}/{projects|products|executions}/{id}/bugs
 *   Bug 详情      GET  {api}/bugs/{id}
 *   确认 / 解决 / 关闭  PUT {api}/bugs/{id}/confirm|resolve|close
 *   站点配置      GET  {site}/?mode=getconfig       → { version, edition }
 *
 * 鉴权走 `Token` 头（不是 Bearer）。两个约定：
 * - 业务失败（HTTP 200 但 `status: "fail"`）绝不当作成功；
 * - 错误统一成 AppError（`E_*` 码），面板与日志共用一套说法。
 */
import { createHash } from 'node:crypto'
import { AppError, httpStatusForZentaoCode, zentaoHint } from './errors.js'
import { apiBaseUrl, normalizeSiteUrl, serverConfigUrl, webEntryUrl } from './zentao-urls.js'

/** Bug 列表允许的三个范围（禅道路径字面量）。 */
const SCOPES = Object.freeze(['projects', 'products', 'executions'])

/** 取图片时最多自己跟几次同站重定向（禅道常见的是「一次跳转给静态文件地址」）。 */
const BINARY_MAX_REDIRECTS = 3

/** 网页入口（`index.php`）用到的三条路径：`m` / `f` 是禅道默认的 moduleVar / methodVar。 */
const WEB_RANDOM = 'm=user&f=refreshRandom'
const WEB_LOGIN = 'm=user&f=login'
/**
 * 探针：`misc&f=ping` 是禅道自己的会话保活端点 —— 未登录 302 到登录页，已登录 200。
 * 「会话到底通没通」以它为准，而不是读登录响应里的字段（那个格式随版本变）。
 */
const WEB_PING = 'm=misc&f=ping'

/** 十六进制小写 md5 —— 禅道登录页用的就是同一套（`js/md5.js`）。 */
function md5Hex(text) {
  return createHash('md5').update(String(text), 'utf8').digest('hex')
}

/**
 * 密码强度，照抄禅道登录页内联脚本里的 `computePasswordStrength`。
 *
 * 抄而不是自己编：这个值会作为表单字段发给禅道，编一个对不上的值等于在赌服务端不校验它。
 */
function passwordStrength(password) {
  const text = String(password)
  if (text.length === 0) return 0
  const complexity = new Set()
  for (const letter of text) {
    const code = letter.charCodeAt(0)
    if (code >= 48 && code <= 57) complexity.add(1)
    else if (code >= 65 && code <= 90) complexity.add(2)
    else if (code >= 97 && code <= 122) complexity.add(4)
    else complexity.add(8)
  }
  let sum = 0
  for (const value of complexity) sum += value
  let strength = 0
  if ((sum === 7 || sum === 15) && text.length >= 6) strength = 1
  if (sum === 15 && text.length >= 10) strength = 2
  return strength
}

/** 把错误码包成 AppError：HTTP 状态由码推出来，hint 查表。 */
function apiError(code, message, detail) {
  return new AppError(code, message, { httpStatus: httpStatusForZentaoCode(code), hint: zentaoHint(code), detail })
}

/** 去掉空值后的查询串。 */
function buildQuery(query) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const text = params.toString()
  return text === '' ? '' : '?' + text
}

/**
 * 把禅道的失败响应变成一句能读的话。
 *
 * 禅道 `status: "fail"` 时 `error` 的**形态不止一种**：有时是字符串，
 * 有时是 `{message: "..."}`，更常见的是字段级对象
 * `{resolvedBuild: ["『解决版本』不能为空。"]}`。
 * 早先这里直接 `String(body.error)` —— 对象会被转成 `"[object Object]"`，
 * 于是用户在面板上只看到「完成 Bug 失败：[object Object]」，真正的原因被吞掉了。
 */

/** 字段值 → 可读文本：数组用「、」连起来，别把 `["…"]` 原样端出去。 */
function valueText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(valueText).join('、')
  if (value !== null && typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function describeFailure(body) {
  if (body === null || typeof body !== 'object') {
    return typeof body === 'string' && body.trim() !== '' ? body.trim() : '禅道拒绝了这次请求（响应里没有说明）'
  }

  const raw = body.error ?? body.message
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()

  if (Array.isArray(raw) && raw.length > 0) return valueText(raw)

  if (raw !== null && typeof raw === 'object') {
    const message = typeof raw.message === 'string' && raw.message.trim() !== '' ? raw.message.trim() : ''
    if (message !== '') return message
    // 字段级错误：把字段名一起给出来，否则「解决版本不能为空」这种话不知道说的是哪个字段。
    // 嵌套对象也照样列出来 —— 有内容就比一句「没有说明」强。
    const parts = []
    for (const [key, value] of Object.entries(raw)) {
      if (value === null || value === undefined || value === '') continue
      parts.push(key + '：' + valueText(value))
    }
    if (parts.length > 0) return parts.join('；')
  }

  // 连一个可读字段都没有（`{error: {}}`、`{status: 'fail'}`、压根不是对象……）：
  // 老实说「禅道没说原因」，而不是编一句或把 `[object Object]` 端上去。
  return '禅道拒绝了这次请求（响应里没有说明）'
}

/** 从响应体里取列表与分页；禅道把结果放在 `data.<key>`，也容忍直接平铺。 */
function pickList(body, key) {
  const data = body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object'
    ? body.data
    : (body ?? {})
  const items = Array.isArray(data[key]) ? data[key] : []
  const pager = data.pager !== null && typeof data.pager === 'object' ? data.pager : {}
  return { items, pager }
}

function pickObject(body, key) {
  const data = body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object'
    ? body.data
    : (body ?? {})
  const value = data[key]
  if (value !== null && typeof value === 'object') return value
  if (data !== null && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length > 0) return data
  throw apiError('E_API_FAILED', '禅道没有返回' + key + '的内容')
}

/**
 * @param {{ siteUrl: string, token?: string|null, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 * @returns 禅道客户端（凭据留在闭包内，绝不进日志）
 */
export function createZentaoClient(options = {}) {
  // 站点地址在构造期就规范化：地址写错不该等到第一次请求才炸。
  const siteUrl = normalizeSiteUrl(options.siteUrl)
  const base = apiBaseUrl(siteUrl)
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new AppError('E_NETWORK', '当前运行环境没有 fetch，无法访问禅道', { httpStatus: 500 })
  }
  let token = typeof options.token === 'string' && options.token !== '' ? options.token : null

  /**
   * 禅道下发的会话 Cookie（`zentaosid` 等）。
   *
   * 为什么只有 Token 不够：Bug 截图是 `index.php?m=file&f=read&fileID=…` —— **网页**入口，
   * 只认会话 Cookie。没带 Cookie 时禅道直接 302 到登录页，代理于是拿回一坨 HTML
   * （面板上表现为「禅道返回的不是图片」）。所以登录响应里的 `Set-Cookie` 必须留下来，
   * 之后取图片时原样带回去。
   *
   * 这个对象由调用方传进来（网关持有同一份），所以任何一个客户端刷新的 Cookie
   * 下一个客户端就能用上；不传就是本客户端自己的一份。
   */
  const cookieJar = options.cookieJar !== null && typeof options.cookieJar === 'object'
    ? options.cookieJar
    : Object.create(null)
  const siteOrigin = new URL(siteUrl).origin

  /** 只有发往禅道本站的请求才带 Cookie：跟到别处时绝不能把会话带出去。 */
  function isSameSite(url) {
    try {
      return new URL(String(url)).origin === siteOrigin
    } catch {
      return false
    }
  }

  /**
   * 取响应里的 `Set-Cookie`。
   *
   * 优先用标准的 `getSetCookie()`（undici 有）；退回 `get()` 时按「逗号后紧跟 `name=`」
   * 切分 —— 直接 `split(',')` 会把 `Expires=Thu, 29-Oct-2026 …` 从中间切开。
   */
  function setCookieHeaders(response) {
    const headers = response?.headers
    if (headers === null || headers === undefined) return []
    if (typeof headers.getSetCookie === 'function') {
      const all = headers.getSetCookie()
      return Array.isArray(all) ? all : []
    }
    const single = typeof headers.get === 'function' ? headers.get('set-cookie') : null
    return typeof single === 'string' && single !== '' ? single.split(/,\s*(?=[^;=,\s]+=)/) : []
  }

  /**
   * 收下响应里的 Cookie。
   *
   * 只取第一段 `name=value`：`Path` / `HttpOnly` / `Expires` / `SameSite` 是给浏览器看的，
   * 服务端逐条回放反而容易出错（过期时间格式、逗号切分都是坑）。
   */
  function absorbCookies(url, response) {
    if (!isSameSite(url)) return
    for (const raw of setCookieHeaders(response)) {
      const pair = String(raw).split(';')[0].trim()
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      if (name === '') continue
      cookieJar[name] = pair.slice(eq + 1).trim()
    }
  }

  /** 拼 `Cookie` 头；没有或不同站就返回空串。 */
  function cookieHeaderFor(url) {
    if (!isSameSite(url)) return ''
    const pairs = []
    for (const [name, value] of Object.entries(cookieJar)) pairs.push(name + '=' + value)
    return pairs.join('; ')
  }

  /** 3xx 且带 `location` 才算重定向：禅道有时会回 304 这种没有目标的状态码。 */
  function isRedirect(status) {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  }

  /** 禅道的登录页：`index.php?m=user&f=login` 与伪静态的 `user-login.html` 两种写法。 */
  function isLoginUrl(url) {
    const text = String(url)
    if (/[?&]m=user\b/.test(text) && /[?&]f=login\b/.test(text)) return true
    return /\/user-login(?:\.html)?(?:[?#]|$)/.test(text)
  }

  /**
   * 发一次请求并归一化结果。
   * @param {string} path - 相对 API 根的路径
   * @param {{ method?: string, query?: object, body?: unknown, useToken?: boolean, acceptFail?: boolean, absoluteUrl?: string }} request
   */
  async function call(path, request = {}) {
    const method = request.method ?? 'GET'
    const url = request.absoluteUrl ?? base + path + buildQuery(request.query)
    const headers = { Accept: 'application/json' }
    if (request.useToken !== false && token !== null) headers.Token = token
    // 带上会话 Cookie：禅道有些接口按网页会话鉴权，缺了会被 302 到登录页。
    const cookie = cookieHeaderFor(url)
    if (cookie !== '') headers.Cookie = cookie
    const init = { method, headers, redirect: 'manual' }
    if (request.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(request.body)
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    init.signal = controller.signal

    let response
    try {
      response = await fetchImpl(url, init)
    } catch (error) {
      if (timedOut) throw apiError('E_TIMEOUT', '禅道请求超时（' + timeoutMs + 'ms）：' + url, error)
      if (controller.signal.aborted) throw apiError('E_ABORTED', '禅道请求已取消', error)
      throw apiError('E_NETWORK', '连不上禅道：' + url + '（' + String(error?.message ?? error) + '）', error)
    } finally {
      clearTimeout(timer)
    }
    // 收 Cookie 要在读 body 之前：状态码不对时（例如 401 刷新了会话）也要能收下。
    absorbCookies(url, response)

    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    let body
    let parsed = true
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = false
      body = undefined
    }

    const status = Number(response.status)
    if (status < 200 || status >= 300) {
      throw apiError('E_HTTP_' + status, '禅道返回 HTTP ' + status + '：' + method + ' ' + path, { text: text.slice(0, 500) })
    }
    if (!parsed) {
      // 2xx 但不是 JSON：多半是被网关或登录页拦截了，原文截一段进消息帮排查。
      throw apiError('E_API_FAILED', '禅道返回了非 JSON 响应（可能被登录页或网关拦截）：' + text.slice(0, 200))
    }
    if (body !== null && typeof body === 'object' && body.status === 'fail') {
      if (request.acceptFail === true) return body
      throw apiError('E_API_FAILED', describeFailure(body), body)
    }
    return body
  }

  /**
   * 打一次**网页入口**（`index.php`）。
   *
   * 与 `call()` 分开的原因：
   * - 走的是 `index.php`，不是 `api.php`，鉴权靠会话 Cookie；
   * - 响应多半是 HTML 或表单回执，不是统一的 `{status, data}`；
   * - **绝不能自动跟重定向**：网页入口没登录时就是 302 到登录页，那正是要看见的信号。
   *
   * @returns {Promise<{ status: number, text: string, location: string, toLogin: boolean }>}
   */
  async function webRequest(query, options = {}) {
    const url = webEntryUrl(siteUrl, query)
    const headers = {
      Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      // 和浏览器里 `$.post` 一致：禅道按这个头决定回 HTML 还是回 JSON 回执。
      'X-Requested-With': 'XMLHttpRequest',
      /*
       * `Referer` 是**必须**的，不是礼貌：禅道 22.1 对登录 POST 做同源校验，
       * 没有 Referer（或 Referer 指向站外）时它**不处理这次提交**，直接把登录页原样渲染回来
       * （HTTP 200 + 一整页 HTML），看起来就像「登录成功了但会话没建立」。
       * 实测：本站根 / 登录页地址 / 裸 index.php 都放行，站外与空值都被挡。
       * 浏览器里 `$.post` 自带 Referer，所以这一条只有服务端调用才会踩到。
       */
      Referer: siteUrl + '/',
    }
    const cookie = cookieHeaderFor(url)
    if (cookie !== '') headers.Cookie = cookie
    const init = { method: options.method ?? 'GET', headers, redirect: 'manual' }
    if (options.form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
      init.body = options.form.toString()
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    init.signal = controller.signal

    let response
    try {
      response = await fetchImpl(url, init)
    } catch (error) {
      if (timedOut) throw apiError('E_TIMEOUT', '禅道请求超时（' + timeoutMs + 'ms）：' + url, error)
      if (controller.signal.aborted) throw apiError('E_ABORTED', '请求已取消', error)
      throw apiError('E_NETWORK', '连不上禅道：' + url + '（' + String(error?.message ?? error) + '）', error)
    } finally {
      clearTimeout(timer)
    }
    absorbCookies(url, response)
    const status = Number(response.status)
    const location = String(response.headers?.get?.('location') ?? '')
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    return { status, text, location, toLogin: isRedirect(status) && isLoginUrl(new URL(location, url).toString()) }
  }

  return {
    /** 规范化后的站点根地址。 */
    siteUrl,
    /** 当前 Token（面板只回「有没有」，不回值）。 */
    getToken: () => token,
    /**
     * 手里的会话 Cookie **名字**（不回值：值等于登录态，回出去就等于把会话给了别人）。
     * 网关用它判断「要不要补一次登录才能取图片」。
     */
    getCookieNames: () => Object.keys(cookieJar),
    /** 用缓存里的 Token 恢复登录态。 */
    setToken: (value) => {
      token = typeof value === 'string' && value !== '' ? value : null
    },

    /** 账号密码登录；成功返回 Token 并记住，失败抛 `E_LOGIN_FAILED`。 */
    async login(account, password) {
      const body = await call('/users/login', {
        method: 'POST',
        body: { account: String(account ?? ''), password: String(password ?? '') },
        useToken: false,
        acceptFail: true,
      })
      if (body === null || typeof body !== 'object' || body.status !== 'success' || typeof body.token !== 'string' || body.token === '') {
        throw apiError('E_LOGIN_FAILED', '禅道登录失败：账号或密码不对', body)
      }
      token = body.token
      return token
    },

    /** 站点配置（不需要登录）：版本号用来提前拦住不支持的动作用。 */
    async serverConfig() {
      const body = await call('/', { useToken: false, absoluteUrl: serverConfigUrl(siteUrl) })
      if (body === null || typeof body !== 'object' || typeof body.version !== 'string' || body.version.trim() === '') {
        throw apiError('E_INVALID_ZENTAO_CONFIG', '拿到的站点配置里没有版本号，请确认地址指向禅道根地址', body)
      }
      return body
    },

    /**
     * 网页表单登录：建立 **`index.php` 认的那种**会话。
     *
     * ## 为什么 API Token 不够（这是「Bug 截图打不开」的根因）
     *
     * `POST /api.php/v1/users/login` 拿到的是 Token，它只对 `api.php` 有效 —— 实测带着
     * API 登录下发的 `zentaosid` 去请求 `index.php?m=file&f=read`，**照样 302 到登录页**。
     * 也就是说 API 登录不写网页会话，而 Bug 截图恰好走网页入口。
     *
     * ## 口径照抄禅道 22.1 登录页自己的 `window.safeSubmit`
     *
     * 不是猜的，是从现场登录页的内联脚本里读出来的：
     *   1. `GET  index.php?m=user&f=refreshRandom` → 纯数字 `rand`，**同时写进当前会话**；
     *   2. `POST index.php?m=user&f=login`，表单字段
     *      `account`、`password = md5(md5(明文) + rand)`、`passwordStrength`、
     *      `referer`、`verifyRand = rand`、`keepLogin`、`captcha`。
     *
     * 两步必须共用同一个会话 Cookie —— `rand` 存在会话里，换个会话就对不上（实测同一个
     * Cookie 连取两次会拿到两个不同的 rand）。
     *
     * @param {string} account
     * @param {string} password - 明文；只在闭包里参与 md5，绝不进日志或错误消息
     * @returns {Promise<{ ok: true, rand: string }>}
     * @throws {AppError} `E_LOGIN_FAILED`（消息里带禅道给的原因）、`E_NEED_LOGIN`（会话没建立）
     */
    async loginWebSession(account, password) {
      const user = String(account ?? '').trim()
      if (user === '') throw apiError('E_INVALID_PARAM', '网页登录需要账号')
      if (typeof password !== 'string' || password === '') throw apiError('E_INVALID_PARAM', '网页登录需要密码')

      const random = await webRequest(WEB_RANDOM)
      if (random.status < 200 || random.status >= 300) {
        throw apiError('E_LOGIN_FAILED', '网页登录失败：取随机数返回 HTTP ' + random.status + '（这个站点可能不是禅道根地址）')
      }
      const rand = random.text.trim()
      if (!/^\d+$/.test(rand)) {
        throw apiError('E_LOGIN_FAILED', '网页登录失败：拿到的随机数不是数字（' + rand.slice(0, 80) + '）')
      }

      const form = new URLSearchParams()
      form.set('account', user)
      form.set('password', md5Hex(md5Hex(password) + rand))
      form.set('passwordStrength', String(passwordStrength(password)))
      form.set('referer', '/')
      form.set('verifyRand', rand)
      form.set('keepLogin', '1')
      form.set('captcha', '')

      const posted = await webRequest(WEB_LOGIN, { method: 'POST', form })
      if (posted.status < 200 || posted.status >= 300) {
        throw apiError('E_LOGIN_FAILED', '网页登录失败：HTTP ' + posted.status)
      }

      let receipt = null
      try {
        receipt = JSON.parse(posted.text)
      } catch {
        receipt = null
      }
      const declared = receipt !== null && typeof receipt === 'object'
        ? String(receipt.result ?? receipt.status ?? '')
        : ''
      const reason = receipt !== null && typeof receipt === 'object'
        ? String(receipt.message ?? receipt.error ?? '')
        : posted.text.slice(0, 200)
      if (declared === 'fail') {
        throw apiError('E_LOGIN_FAILED', '禅道拒绝了网页登录：' + (reason.trim() || '没有说明'))
      }

      /*
       * 成功与否**以探针为准**，不信回执字段：禅道各版本给的是 `result` 还是 `status`、
       * 甚至只是跳转，都不一定；而「拿一个需要登录的地址，看它还送不送登录页」这件事
       * 在任何版本上都一样确定。
       */
      const probe = await webRequest(WEB_PING)
      if (probe.toLogin || (probe.status >= 300 && probe.status < 400)) {
        // 探针说没登录，而回执也没明确说成功 → 就是失败，别自欺。
        if (declared !== 'success') {
          throw apiError(
            'E_NEED_LOGIN',
            '网页登录没有建立会话：禅道仍然把需要登录的地址送去登录页'
            + (reason.trim() === '' ? '' : '（禅道说：' + reason.trim() + '）'),
          )
        }
      }
      return { ok: true, rand }
    },

    /**
     * 手里这份会话能不能过网页入口（`misc&f=ping`：未登录 302，已登录 200）。
     * 取图失败时用它区分「会话没了」和「这张图本身取不到」。
     */
    async webSessionAlive() {
      const probe = await webRequest(WEB_PING)
      return !probe.toLogin && !(probe.status >= 300 && probe.status < 400)
    },

    /**
     * 取一份二进制内容（Bug 重现步骤里的图片）。
     *
     * 与 `call` 分开的原因：图片不是 JSON，而且**不能无上限地读** ——
     * 先看 `content-length` 拦掉明显过大的，读完再按实际字节数拦一次。
     *
     * @param {string} url - 绝对地址（必须 http/https）
     * @param {{ maxBytes?: number }} [options]
     * @returns {Promise<{ bytes: Buffer, contentType: string }>}
     */
    async fetchBinary(url, options = {}) {
      let target
      try {
        target = new URL(String(url))
      } catch {
        throw apiError('E_INVALID_PARAM', '图片地址不是合法 URL：' + String(url))
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw apiError('E_INVALID_PARAM', '只支持 http/https 的图片地址')
      }
      const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : 4 * 1024 * 1024

      const headers = { Accept: 'image/*' }
      if (token !== null) headers.Token = token
      // 同源 Referer：禅道 22.1 会拦「没有来源」的请求（登录 POST 实测会被直接打回登录页）。
      // 取图是 GET，通常不校验，但带上更像浏览器，也省得以后再踩一次。
      headers.Referer = siteUrl + '/'
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)

      /*
       * 自己跟重定向，不用 `redirect: 'follow'`，两个原因：
       *
       * 1. `follow` 时中间那个 3xx 的 `Set-Cookie` 拿不到 —— 而禅道恰恰是在重定向里
       *    换会话的，跟着跟着就把刚发的 Cookie 丢了；
       * 2. `follow` 会带着我们的头（含 Cookie）跟到**任意**主机上去，等于把会话送出去。
       *    这里只跟同站，跨站直接拒。
       */
      let current = target.toString()
      let response
      try {
        for (let hop = 0; hop <= BINARY_MAX_REDIRECTS; hop += 1) {
          const cookie = cookieHeaderFor(current)
          if (cookie !== '') headers.Cookie = cookie
          else delete headers.Cookie
          try {
            response = await fetchImpl(current, {
              method: 'GET',
              headers,
              redirect: 'manual',
              signal: controller.signal,
            })
          } catch (error) {
            if (timedOut) throw apiError('E_TIMEOUT', '取图片超时（' + timeoutMs + 'ms）：' + current, error)
            if (controller.signal.aborted) throw apiError('E_ABORTED', '取图片已取消', error)
            throw apiError('E_NETWORK', '取图片失败：' + current + '（' + String(error?.message ?? error) + '）', error)
          }
          absorbCookies(current, response)

          const hopStatus = Number(response.status)
          if (!isRedirect(hopStatus)) break
          const location = String(response.headers?.get?.('location') ?? '')
          if (location === '') break
          let next
          try {
            next = new URL(location, current).toString()
          } catch {
            break
          }
          if (!isSameSite(next)) {
            throw apiError('E_INVALID_PARAM', '图片地址被重定向到了站外（' + next + '），已拒绝跟随')
          }
          // 跳到登录页 = 这个地址只认网页登录态。说清楚，别让调用方去猜「为什么是一坨 HTML」。
          if (isLoginUrl(next)) {
            throw apiError(
              'E_NEED_LOGIN',
              '禅道把图片请求重定向到了登录页：这个图片地址走的是网页入口，只认网页登录态（会话 Cookie），API Token 对它无效。',
              { url: next },
            )
          }
          current = next
        }
      } finally {
        clearTimeout(timer)
      }

      const status = Number(response.status)
      if (isRedirect(status)) {
        throw apiError('E_HTTP_' + status, '取图片时重定向次数过多：' + target.toString())
      }
      if (status < 200 || status >= 300) {
        throw apiError('E_HTTP_' + status, '取图片返回 HTTP ' + status + '：' + target.toString())
      }

      const contentType = String(response.headers?.get?.('content-type') ?? '')
      const declared = Number(response.headers?.get?.('content-length'))
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw apiError('E_TOO_LARGE', '图片超过上限（' + declared + ' > ' + maxBytes + ' 字节）')
      }

      let buffer
      try {
        buffer = Buffer.from(await response.arrayBuffer())
      } catch (error) {
        throw apiError('E_NETWORK', '读取图片内容失败：' + String(error?.message ?? error), error)
      }
      if (buffer.length > maxBytes) {
        throw apiError('E_TOO_LARGE', '图片超过上限（' + buffer.length + ' > ' + maxBytes + ' 字节）')
      }
      return { bytes: buffer, contentType }
    },

    /** 项目列表。所有方法都是 async：参数校验失败也走 rejection，调用方只有一条错误路径。 */
    async listProjects(query = {}) {
      const body = await call('/projects', {
        query: { recPerPage: query.recPerPage, pageID: query.page, browseType: query.browseType },
      })
      return pickList(body, 'projects')
    },

    async listExecutions(projectId, query = {}) {
      const id = Number(projectId)
      if (!Number.isFinite(id) || id <= 0) throw apiError('E_INVALID_PARAM', '项目 ID 必须是正整数', { projectId })
      const body = await call('/projects/' + id + '/executions', {
        query: { recPerPage: query.recPerPage, pageID: query.page },
      })
      return pickList(body, 'executions')
    },

    // 日志任务契约核对：本机 zentao-api/dist/modules/generated.js，22.0+。
    // 使用全局执行列表，避免22.5才支持的项目执行入口。
    async listAllExecutions(query = {}) {
      return pickList(await call('/executions', { query: {
        pageID: query.page, recPerPage: query.recPerPage, browseType: 'all',
      } }), 'executions')
    },

    async listUsers(query = {}) {
      const result = pickList(await call('/users', { query: {
        pageID: query.page, recPerPage: query.recPerPage,
      } }), 'users')
      // 用户详情可能含电话等个人信息，日志工作区仅需身份字段。
      return { ...result, items: result.items.map(({ account, realname, deleted }) => ({ account, realname, deleted })) }
    },

    async listTasks(executionId, query = {}) {
      const id = Number(executionId)
      if (!Number.isSafeInteger(id) || id <= 0) throw apiError('E_INVALID_PARAM', '执行ID必须是正整数')
      return pickList(await call('/executions/' + id + '/tasks', { query: {
        browseType: 'all', pageID: query.page, recPerPage: query.recPerPage,
      } }), 'tasks')
    },

    async getTask(taskId) {
      const id = Number(taskId)
      if (!Number.isSafeInteger(id) || id <= 0) throw apiError('E_INVALID_PARAM', '任务ID必须是正整数')
      return pickObject(await call('/tasks/' + id), 'task')
    },

    async createTask(body) {
      const fields = ['executionID', 'name', 'type', 'assignedTo', 'estStarted', 'deadline', 'estimate', 'desc']
      const payload = Object.fromEntries(fields.filter(k => body?.[k] !== undefined).map(k => [k, body[k]]))
      return pickObject(await call('/tasks', { method: 'POST', body: payload }), 'task')
    },

    async finishTask(taskId, body) {
      const id = Number(taskId)
      if (!Number.isSafeInteger(id) || id <= 0) throw apiError('E_INVALID_PARAM', '任务ID必须是正整数')
      const fields = ['currentConsumed', 'consumed', 'assignedTo', 'realStarted', 'finishedDate', 'comment']
      return call('/tasks/' + id + '/finish', { method: 'PUT', body:
        Object.fromEntries(fields.filter(k => body?.[k] !== undefined).map(k => [k, body[k]])) })
    },

    async listBugs(query = {}) {
      const scope = String(query.scope ?? '')
      if (!SCOPES.includes(scope)) {
        throw apiError('E_INVALID_PARAM', 'scope 必须是 ' + SCOPES.join(' / ') + ' 之一', { scope })
      }
      const scopeId = Number(query.scopeId)
      if (!Number.isFinite(scopeId) || scopeId <= 0) {
        throw apiError('E_INVALID_PARAM', 'scopeID 必须是正整数（当前：' + String(query.scopeId ?? '') + '）', { scopeId: query.scopeId })
      }
      const body = await call('/' + scope + '/' + scopeId + '/bugs', {
        query: { browseType: query.browseType, recPerPage: query.recPerPage, pageID: query.page, orderBy: query.orderBy },
      })
      return pickList(body, 'bugs')
    },

    async getBug(bugId) {
      const id = Number(bugId)
      if (!Number.isFinite(id) || id <= 0) throw apiError('E_INVALID_PARAM', 'Bug ID 必须是正整数', { bugId })
      return pickObject(await call('/bugs/' + id), 'bug')
    },

    async confirmBug(bugId, body) {
      return call('/bugs/' + Number(bugId) + '/confirm', { method: 'PUT', body: body ?? {} })
    },

    async resolveBug(bugId, body) {
      const request = { method: 'PUT' }
      if (body !== undefined && body !== null) request.body = body
      return call('/bugs/' + Number(bugId) + '/resolve', request)
    },

    async closeBug(bugId, body) {
      const request = { method: 'PUT' }
      if (body !== undefined && body !== null) request.body = body
      return call('/bugs/' + Number(bugId) + '/close', request)
    },
  }
}

export { SCOPES }
