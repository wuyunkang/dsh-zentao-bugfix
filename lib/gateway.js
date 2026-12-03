/**
 * 禅道登录网关：把「站点 / 账号 / 密码 / Token / 会话 Cookie」这几样东西的生命周期收在一处。
 *
 * 三条规则：
 * 1. Token 与会话 Cookie **只在内存里**，绝不落盘 —— 重启后靠凭据层里的密码自动登录；
 * 2. 两者都认站点：面板上换了地址，旧 Token 与旧 Cookie 立刻失效（它们只对登录时的那个站点有效）；
 * 3. 登录失败不留半截状态：账号不落盘、Token 不缓存。
 *
 * 为什么 Token 之外还要留 Cookie：Token 走 `api.php`，Cookie 走 `index.php`，
 * 而 Bug 截图（`index.php?m=file&f=read`）只有网页入口 —— 详见 `ensureWebSession()`。
 */
import { AppError, badRequest, notConfigured, notLoggedIn } from './errors.js'
import { normalizeSiteUrl } from './zentao-urls.js'
import { createZentaoClient } from './zentao-client.js'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * @param {{ store: object, secrets: object, logger?: object, requestTimeoutMs?: number,
 *   createClient?: Function }} options
 */
export function createZentaoGateway(options = {}) {
  const store = options.store
  if (store === null || typeof store !== 'object') throw new Error('网关需要状态存储')
  const secrets = options.secrets ?? null
  const logger = options.logger ?? {}
  const requestTimeoutMs = options.requestTimeoutMs
  const createClient = typeof options.createClient === 'function' ? options.createClient : createZentaoClient

  let token = null
  /** Token 属于哪个站点：站点一变就必须重新登录。 */
  let tokenSite = null
  let tokenAccount = null
  let identityGeneration = 0
  /**
   * 网页会话 Cookie（`zentaosid`）。
   *
   * 和 Token **不是一回事**：Token 走 `api.php`，Cookie 走 `index.php`，而 Bug 截图
   * （`index.php?m=file&f=read`）只有 Cookie 那条路 —— 缺了它禅道 302 到登录页，
   * 面板上就是一张打不开的图。生命周期与 Token 完全一致：只在内存、按站点认、退出即清。
   */
  let cookieJar = Object.create(null)
  /**
   * 「为取图片补一次网页登录」这个动作每个进程最多做两次（一次常规、一次 force）。
   *
   * 为什么必须设上限：补登录用的是用户的密码，失败会**计入禅道的失败登录次数**，
   * 连着试几次就有把账号锁掉的风险。而拿不到会话基本不是「再试一次就好」的事
   * （要么密码不对，要么站点配置不对），所以试过就不再试，把原因交给用户。
   */
  let webSessionAttempted = false
  let webSessionForced = false
  /**
   * 网页入口（`index.php`）认不认我们 —— 也就是 Bug 截图能不能通过插件打开。
   *
   * 与 Cookie 罐是两回事：API 登录**也会**下发 `zentaosid`，但网页入口不认它
   * （实测：带着 API 登录的 Cookie 请求图片，照样 302 到登录页）。所以这里记的是
   * 「网页表单登录成功过」，只有它为真，截图才有戏。
   */
  let webLoggedIn = false
  /** 上一次网页登录失败的原因（给面板显示「为什么截图不可用」）。绝不含密码。 */
  let webSessionError = ''

  function siteOf() {
    return asText(store.getState().site)
  }

  function accountOf() {
    return asText(store.getState().account)
  }

  function makeClient(site, withToken, jar) {
    return createClient({
      siteUrl: site,
      token: withToken ? token : null,
      timeoutMs: requestTimeoutMs,
      logger,
      cookieJar: jar,
    })
  }

  /**
   * 登录。站点 / 账号 / 密码都可以省略，按「本次请求 → 已保存的值」依次回退。
   * @returns {{ site: string, account: string, loggedIn: true }}
   */
  async function login(request = {}) {
    identityGeneration += 1
    const rawSite = asText(request.site) !== '' ? asText(request.site) : siteOf()
    if (rawSite === '') {
      throw badRequest('还没有填禅道站点地址，例如 https://zentao.example.com 或 http://192.168.1.10/zentao', 'not-configured')
    }
    // 地址在登录这一步就规范化并落盘：状态文件里不该出现两种写法。
    const site = normalizeSiteUrl(rawSite)

    const account = asText(request.account) !== '' ? asText(request.account) : accountOf()
    if (account === '') throw badRequest('还没有填禅道账号', 'bad-request')

    const givenPassword = typeof request.password === 'string' && request.password !== '' ? request.password : ''
    const password = givenPassword !== '' ? givenPassword : await secrets?.get?.() ?? null
    if (typeof password !== 'string' || password === '') {
      throw badRequest('还没有填禅道密码', 'bad-request')
    }

    // 用一份**新的** Cookie 罐去登录：旧站点的会话不该跟着新站点走。
    const jar = Object.create(null)
    const probe = makeClient(site, false, jar)
    let fresh
    try {
      fresh = await probe.login(account, password)
    } catch (error) {
      logger.warn?.('[dsh-zentao-bugfix] 禅道登录失败：' + String(error?.message ?? error))
      throw error
    }
    if (typeof fresh !== 'string' || fresh === '') {
      throw new AppError('E_LOGIN_FAILED', '禅道没有返回 Token', { httpStatus: 401 })
    }

    // 走到这里才算登录成功：先落盘，再换内存里的 Token 与会话 Cookie。
    await store.setSite(site)
    await store.setAccount(account)
    if (givenPassword !== '') await secrets?.set?.(givenPassword)
    token = fresh
    tokenSite = site
    tokenAccount = account
    cookieJar = jar
    /** 显式登录（用户点「登录」或自动登录）是一次新的开始：网页会话与补登录额度都重置。 */
    webSessionAttempted = false
    webSessionForced = false
    webLoggedIn = false
    webSessionError = ''
    // `webSession` = 禅道这次登录有没有下发会话 Cookie。取 Bug 截图（`index.php` 网页入口）
    // 全靠它，没有就只能靠「在新窗口打开原图」——面板据此提前提示，而不是等图裂了才发现。
    return { site, account, loggedIn: true, webSession: Object.keys(cookieJar).length > 0 }
  }

  return {
    /** 面板要的登录态（**不含 Token、密码与会话 Cookie 的值**）。 */
    getStatus() {
      const site = siteOf()
      const loggedIn = site !== '' && token !== null && tokenSite === site && tokenAccount === accountOf()
      return {
        site,
        account: accountOf(),
        loggedIn,
        /** 网页入口（`index.php`）认不认我们 —— 决定 Bug 截图能不能通过插件代理打开。 */
        webSession: loggedIn && webLoggedIn,
        /** 网页登录失败的原因（没有失败时是空串）。 */
        webSessionError: loggedIn ? webSessionError : '',
      }
    },

    /**
     * 取一个已登录的客户端。
     * @throws {AppError} `not-configured` / `not-logged-in`
     */
    async client() {
      const site = siteOf()
      if (site === '') throw notConfigured()
      if (token === null || tokenSite !== site || tokenAccount !== accountOf()) throw notLoggedIn()
      // 传的是网关自己那份罐：任何一个请求刷新到的 Cookie，后面的请求都能用上。
      return makeClient(site, true, cookieJar)
    },

    /**
     * 登录。站点 / 账号 / 密码都可以省略，按「本次请求 → 已保存的值」依次回退。
     * 成功后 Token 与会话 Cookie 一起换新。
     */
    login,
    /** 仅用于绑定批次授权，不包含凭据；切换/重登/退出都会失效。 */
    getIdentityGeneration() { return identityGeneration },

    /**
     * 确保**网页入口**认我们（取 Bug 截图的前提）。
     *
     * 为什么需要它：Bug 截图走 `index.php?m=file&f=read`，那条路只认网页会话，而
     * API 登录（`/api/users/login`）**不写网页会话** —— 实测带着 API 登录下发的
     * `zentaosid` 请求图片仍然 302 到登录页。所以这里做的是**网页表单登录**
     * （`client.loginWebSession`，口径照抄禅道登录页的 `safeSubmit`）。
     *
     * 失败不抛：图片打不开不该让整个「看详情」失败，调用方按降级处理。
     *
     * @param {{ force?: boolean }} [options] `force` = 丢掉手里的 Cookie 重新登录一次
     *   （用于「会话还在但禅道已经不认了」：禅道重启、会话过期）。
     * @returns {Promise<boolean>} 网页入口是否已可用
     */
    async ensureWebSession(options = {}) {
      const forced = options.force === true
      if (forced) {
        // 每个进程只允许 force 一次（见 webSessionForced 的说明）。
        if (webSessionForced) return false
        webSessionForced = true
        cookieJar = Object.create(null)
        webLoggedIn = false
      } else {
        if (webLoggedIn) return true
        if (webSessionAttempted) return false
      }
      const site = siteOf()
      if (site === '' || token === null || tokenSite !== site || tokenAccount !== accountOf()) return false
      const account = accountOf()
      const password = await secrets?.get?.() ?? null
      if (account === '' || typeof password !== 'string' || password === '') return false
      try {
        await makeClient(site, true, cookieJar).loginWebSession(account, password)
        webLoggedIn = true
        webSessionError = ''
      } catch (error) {
        const reason = String(error?.message ?? error)
        logger.warn?.('[dsh-zentao-bugfix] 网页登录失败（Bug 截图会打不开）：' + reason)
        // 失败同样计入额度：不然每次请求都会再试一次，正好把账号试到锁掉。
        webLoggedIn = false
        // 原因要能到面板上：只说「截图不可用」而不说为什么，用户只能来问。
        webSessionError = reason
      }
      /*
       * 额度标记在**尝试之后**无条件盖上。
       *
       * 显式登录 / 退出会重置这两个标记（那是一次新的开始），而 `loginWebSession` 不走
       * 网关的 `login()`，所以这里不会自己把额度解开 —— 必须由这里显式盖上。
       */
      webSessionAttempted = true
      if (forced) webSessionForced = true
      return webLoggedIn
    },

    /** 丢 Token 与会话 Cookie，保留站点 / 账号 / 密码。 */
    logout() {
      identityGeneration += 1
      token = null
      tokenSite = null
      tokenAccount = null
      cookieJar = Object.create(null)
      // 重新登录是一次新的开始：网页会话与补登录额度都跟着重置。
      webLoggedIn = false
      webSessionError = ''
      webSessionAttempted = false
      webSessionForced = false
    },
  }
}
