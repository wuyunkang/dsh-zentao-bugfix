/**
 * `<mountPath>/*` 下的全部 HTTP 处理：面板页、静态资源与面板调用的 API。
 *
 * 安全默认姿态（与 dsh-ship-models / dsh-ship-segment 一致）：未显式打开 `allowRemote`
 * 时只服务回环地址；带 Origin 的跨站请求一律拒绝；配置了 `token` 时要求 Bearer 或查询参数令牌。
 *
 * 响应统一 `{ ok: true, value } | { ok: false, error: { code, message, hint? } }`：
 * 面板按 `code` 分支（去登录 / 认会话），按 `message` 给人看。
 */
import { buildPrompt, bugRowOf, normalizeBug } from './bugs.js'
import { collectBugImages, mediaTypeOf } from './bug-images.js'
import { BUG_STATUS_FILTERS, normalizeBugFilter, queryBugs } from './bug-filter.js'
import {
  AppError, badRequest, duplicate, forbidden, notFound, respondError,
} from './errors.js'
import { normalizeSiteUrl } from './zentao-urls.js'
import { createWorklogRoutes } from './worklogs/routes.js'

/** 请求体上限：面板只会发几十字节的 JSON，超过这个数就是有问题。 */
const MAX_BODY_BYTES = 128 * 1024

/** 同一次投递在这个窗口内重复提交视为重复（面板按钮也会禁用，这是第二道闸）。 */
const WRITE_WINDOW_MS = 5000

/** 面板里预览图片时代理取回的单张上限：比投递时宽松一点（只为了看一眼）。 */
const ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024

/** 各写操作允许从请求体里透传给禅道的字段白名单。 */
const CONFIRM_FIELDS = ['assignedTo', 'type', 'pri', 'deadline', 'status', 'mailto', 'comment']
const RESOLVE_FIELDS = ['resolution', 'resolvedBuild', 'resolvedDate', 'assignedTo', 'comment']

/** 请求是否来自本机回环地址。 */
export function isLoopbackRequest(request) {
  const address = request?.socket?.remoteAddress
  if (typeof address !== 'string' || address === '') return false
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
  if (address.startsWith('::ffff:')) return address.slice(7).startsWith('127.')
  return address.startsWith('127.')
}

/** 同源校验：带 Origin 的请求必须与 Host 一致，否则拒绝（防跨站提交）。 */
export function isTrustedOrigin(request) {
  const origin = request?.headers?.origin
  if (origin === undefined || origin === '') return true
  if (origin === 'null') return false
  const host = request?.headers?.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** JSON 内联到 `<script>` 时转义 `<`，避免插件控制的字符串冲出 script 元素。 */
export function inlineJson(value) {
  return JSON.stringify(value ?? null).replace(/</g, '\\u003c')
}

function send(response, status, contentType, body) {
  if (response.headersSent || response.writableEnded) return
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  response.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  })
  response.end(payload)
}

const sendJson = (response, status, body) =>
  send(response, status, 'application/json;charset=UTF-8', JSON.stringify(body))
const sendHtml = (response, status, body) => send(response, status, 'text/html;charset=UTF-8', body)
const sendJs = (response, status, body) => send(response, status, 'text/javascript;charset=UTF-8', body)

/** 只挑白名单里的字段；空值不传（禅道对空字符串的处理和「不传」不一样）。 */
function pickFields(source, fields) {
  const picked = {}
  for (const field of fields) {
    const value = source?.[field]
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value === '') continue
    picked[field] = value
  }
  return picked
}

/**
 * 这次投递失败是不是「图片不被接受」——只有这种失败才值得降级重发纯文本。
 * 别的失败（会话不存在、忙、网络）重发只会重复出错。
 */
function isImageRejection(error) {
  const detail = error?.detail ?? {}
  const haystack = [
    error?.code, error?.message, detail?.code, detail?.message,
  ].map((part) => String(part ?? '')).join(' ').toLowerCase()
  return haystack.includes('attachment-invalid')
    || haystack.includes('model_does_not_support_images')
    || haystack.includes('does not support image')
}

/** 读并解析 JSON 请求体；空体算 `{}`，畸形体报 400。 */
export async function readJsonBody(request) {
  let raw = ''
  if (typeof request?.[Symbol.asyncIterator] === 'function') {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buffer.length
      if (size > MAX_BODY_BYTES) throw badRequest('请求体太大', 'body-too-large')
      chunks.push(buffer)
    }
    raw = Buffer.concat(chunks).toString('utf8')
  } else if (typeof request?.body === 'string') {
    raw = request.body
  } else if (Buffer.isBuffer(request?.body)) {
    raw = request.body.toString('utf8')
  } else if (request?.body !== null && typeof request?.body === 'object') {
    return { ...request.body }
  }
  if (raw.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw badRequest('请求体不是合法 JSON', 'bad-request')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('请求体必须是一个 JSON 对象', 'bad-request')
  }
  return parsed
}

/**
 * @param {object} state - 运行时状态（config / store / secrets / gateway / sessions / logger / ready）
 */
export function createRequestHandler(state) {
  const mountPath = state.config.mountPath
  /** 写操作幂等窗口：键 → 上次执行时刻。 */
  const recentWrites = new Map()
  const worklogRoutes = state.worklogs ? createWorklogRoutes(state.worklogs) : null

  function requireReady() {
    if (state.ready !== true) {
      throw new AppError('not-ready', '插件正在初始化，请稍后重试', { httpStatus: 503 })
    }
  }

  function guard(request) {
    if (!state.config.allowRemote && !isLoopbackRequest(request)) {
      throw forbidden('本插件的接口默认只允许本机访问（如需远程访问请开启 allowRemote 并设置 token）')
    }
    if (!isTrustedOrigin(request)) throw forbidden('跨站请求被拒绝')
    if (state.config.token !== '') {
      const header = request.headers?.authorization ?? ''
      const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
      const url = new URL(String(request.url ?? '/'), 'http://localhost')
      const query = url.searchParams.get('token') ?? ''
      if (bearer !== state.config.token && query !== state.config.token) throw forbidden('令牌无效')
    }
  }

  /** 写操作的幂等闸：同一件事在这个窗口内重复提交直接拒掉。 */
  function guardWriteOnce(key) {
    const now = typeof state.now === 'function' ? state.now() : Date.now()
    const last = recentWrites.get(key)
    // 用「有没有记录」判断首投，而不是拿 0 当哨兵：注入的时钟（测试）可能从一个很小的数开始，
    // 那样 `now - 0 < 窗口` 会把第一次投递就判成重复。
    if (last !== undefined && now - last < WRITE_WINDOW_MS) throw duplicate(WRITE_WINDOW_MS)
    recentWrites.set(key, now)
    // 顺手清理过期项：面板长开一天也不该攒出一张无界的表。
    if (recentWrites.size > 200) {
      for (const [entry, at] of recentWrites) {
        if (now - at >= WRITE_WINDOW_MS) recentWrites.delete(entry)
      }
    }
    return now
  }

  /** 找出这次请求指向的「范围」（项目或执行），body 优先、其次上次选择。 */
  function scopeOf(body) {
    const selection = state.store.getState().selection
    let scope = typeof body.scope === 'string' ? body.scope.trim() : ''
    let scopeId = body.scopeId
    if (scopeId === undefined || scopeId === null || scopeId === '') {
      if (scope === 'execution') scopeId = selection.executionId
      else if (scope === 'project') scopeId = selection.projectId
      else {
        scope = selection.executionId !== null ? 'execution' : 'project'
        scopeId = selection.executionId !== null ? selection.executionId : selection.projectId
      }
    }
    const id = Number(scopeId)
    if (scope === '' || !Number.isFinite(id) || id <= 0) return null
    return { scope, scopeId: id }
  }

  async function authenticatedClient() {
    return state.gateway.client()
  }

  /** GET /api/state */
  async function handleState() {
    let status = state.gateway.getStatus()
    /*
     * 面板每次读状态时就顺手把网页会话补齐。
     *
     * 为什么放在这里而不是只放在取图那一步：Token 可能在「插件开始收会话 Cookie」之前
     * 就登录好了（例如这次改动之后 DSH 还没重启过），这时 Token 有效、Cookie 是空的，
     * 面板上会一直显示「截图不可用」。在这里补一次，状态就与真实能力一致了。
     * 只有 Cookie 为空时才会真的发登录请求，补上之后不再重复。
     */
    if (status.loggedIn && status.webSession !== true && typeof state.gateway.ensureWebSession === 'function') {
      await state.gateway.ensureWebSession()
      status = state.gateway.getStatus()
    }
    const snapshot = state.store.getState()
    const password = typeof state.secrets?.describe === 'function'
      ? await state.secrets.describe()
      : { stored: false, source: 'none', writable: false, note: '凭据服务不可用' }
    return {
      version: state.version,
      mountPath,
      tabLabel: state.config.tabLabel,
      pageSize: state.config.pageSize,
      promptTemplate: state.config.promptTemplate,
      site: status.site,
      account: status.account,
      loggedIn: status.loggedIn,
      /** 有没有网页会话 Cookie：没有的话 Bug 截图过不了代理，面板要提前说一声。 */
      webSession: status.webSession === true,
      /** 网页登录失败的原因（没有失败时是空串）——面板据此说「为什么截图不可用」。 */
      webSessionError: typeof status.webSessionError === 'string' ? status.webSessionError : '',
      password,
      selection: snapshot.selection,
      /** 面板用来渲染筛选下拉：状态选项与默认值都由服务端给，避免两边各写一套。 */
      bugFilter: {
        statuses: Object.entries(BUG_STATUS_FILTERS).map(([value, label]) => ({ value, label })),
        defaultStatus: 'active',
        defaultAssignedTo: status.account,
      },
    }
  }

  /** POST /api/config */
  async function handleConfig(request) {
    const body = await readJsonBody(request)
    const snapshot = state.store.getState()

    let site = snapshot.site
    if (typeof body.site === 'string' && body.site.trim() !== '') {
      site = normalizeSiteUrl(body.site)
      await state.store.setSite(site)
    }
    let account = snapshot.account
    if (typeof body.account === 'string') {
      account = body.account.trim()
      await state.store.setAccount(account)
    }

    let passwordResult = null
    if (body.clearPassword === true) {
      await state.secrets?.clear?.()
      passwordResult = { stored: false, source: 'none', writable: true, note: '' }
    } else if (typeof body.password === 'string' && body.password !== '') {
      passwordResult = await state.secrets.set(body.password)
    }
    const password = passwordResult ?? (typeof state.secrets?.describe === 'function'
      ? await state.secrets.describe()
      : { stored: false, source: 'none', writable: false, note: '凭据服务不可用' })

    return { site, account, password }
  }

  /** GET /api/projects、/api/projects/:id/executions */
  async function handleProjects() {
    const client = await authenticatedClient()
    const page = await client.listProjects({ page: 1, recPerPage: state.config.pageSize })
    return { items: page.items, pager: page.pager ?? {} }
  }

  async function handleExecutions(projectId) {
    const client = await authenticatedClient()
    const page = await client.listExecutions(projectId, { page: 1, recPerPage: state.config.pageSize })
    return { items: page.items, pager: page.pager ?? {} }
  }

  /**
   * GET /api/bugs —— 按项目/执行范围 + 筛选条件列 Bug。
   *
   * 筛选默认「指派给我 + 未解决」：`assignedTo` 缺省取当前登录的禅道账号，
   * `status` 缺省 `active`。筛在插件里做（原因见 lib/bug-filter.js），
   * 所以响应里必须带上「扫了多少、是不是还有没扫到的」。
   */
  async function handleBugs(url) {
    const scope = (url.searchParams.get('scope') ?? '').trim()
    const rawScopeId = url.searchParams.get('scopeId') ?? ''
    if (scope === '' || rawScopeId === '') {
      throw badRequest('缺少 scope / scopeId：要查哪个项目或执行下的 Bug？', 'bad-request')
    }
    const scopeId = Number(rawScopeId)
    if (!Number.isFinite(scopeId) || scopeId <= 0) throw badRequest('scopeId 必须是正整数', 'bad-request')

    const account = state.gateway.getStatus().account
    const filter = normalizeBugFilter({
      status: url.searchParams.get('status'),
      assignedTo: url.searchParams.has('assignedTo') ? url.searchParams.get('assignedTo') : undefined,
      keyword: url.searchParams.get('keyword'),
    }, { account })

    const client = await authenticatedClient()
    const result = await queryBugs({
      client,
      scope,
      scopeId,
      filter,
      page: Number(url.searchParams.get('page') ?? '1') || 1,
      pageSize: state.config.pageSize,
    })

    const siteUrl = state.gateway.getStatus().site
    return {
      items: result.items.map((raw) => bugRowOf(normalizeBug(raw, { siteUrl }))),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      scanned: result.scanned,
      filter,
      scope,
      scopeId,
    }
  }

  /** GET /api/bugs/:id */
  async function handleBugDetail(bugId) {
    const client = await authenticatedClient()
    const bug = normalizeBug(await client.getBug(bugId), { siteUrl: state.gateway.getStatus().site })
    return { bug, promptPreview: buildPrompt(bug, { template: state.config.promptTemplate }) }
  }

  /** GET /api/session?sessionId= —— 认一认面板所在的「当前会话」。 */
  async function handleSession(url) {
    const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
    return state.sessions.describeSession(sessionId)
  }

  /**
   * 把「网页登录为什么没成功」拼进图片取不到的错误里。
   *
   * 为什么必须带上：`E_NEED_LOGIN` 本身只说「禅道把请求送去登录页了」，而真正的原因
   * （密码不对 / 要验证码 / 取不到随机数 / 站点地址不对）只有网关知道。不拼进来，
   * 用户和排查的人都只能看到同一句「重定向到登录页」，实际原因躺在服务端日志里。
   */
  function withWebLoginReason(error) {
    const status = typeof state.gateway.getStatus === 'function' ? state.gateway.getStatus() : null
    const reason = status !== null && typeof status.webSessionError === 'string' ? status.webSessionError : ''
    if (reason === '') return error
    return new AppError(error.code, error.message + '（网页登录也没成功：' + reason + '）', {
      httpStatus: error.httpStatus,
      hint: error.hint,
    })
  }

  /**
   * GET /api/attachment?url= —— 给面板预览用的图片代理。
   *
   * 为什么必须代理：禅道的图片要登录态，而 Token 只活在插件服务端 ——
   * 直接 `<img src="禅道地址">` 在浏览器里必然是个破图。
   *
   * 只允许当前站点的地址：否则这个端点就成了一个「带着你的禅道 Token 打内网」的跳板。
   */
  async function handleAttachment(response, url) {
    const raw = (url.searchParams.get('url') ?? '').trim()
    if (raw === '') throw badRequest('缺少 url：要取哪张图？', 'bad-request')

    let target
    try {
      target = new URL(raw)
    } catch {
      throw badRequest('url 不是合法地址', 'bad-request')
    }

    const status = state.gateway.getStatus()
    if (status.site === '') throw badRequest('还没有配置禅道站点', 'not-configured')
    let base
    try {
      base = new URL(status.site)
    } catch {
      throw badRequest('禅道站点地址不合法', 'bad-request')
    }
    if (target.origin !== base.origin) {
      throw forbidden('只允许取当前禅道站点上的图片')
    }

    const client = await authenticatedClient()
    /*
     * 图片走的是禅道**网页**入口，只认网页会话；而 API 登录不建立网页会话（实测确认），
     * 所以这里确保做过一次网页表单登录（`ensureWebSession` 内部按需做，且有次数上限）。
     */
    if (typeof state.gateway.ensureWebSession === 'function') {
      await state.gateway.ensureWebSession()
    }
    let file
    try {
      file = await client.fetchBinary(target.toString(), { maxBytes: ATTACHMENT_MAX_BYTES })
    } catch (error) {
      /*
       * 网页会话可能已经不被禅道认了（禅道重启、会话过期）：丢掉它重登一次再试**一次**。
       * 只重试一次 —— 再失败就是真的取不到，反复登录会把禅道账号锁掉。
       */
      if (error?.code !== 'E_NEED_LOGIN' || typeof state.gateway.ensureWebSession !== 'function') throw error
      if (!await state.gateway.ensureWebSession({ force: true })) throw withWebLoginReason(error)
      const retried = await authenticatedClient()
      file = await retried.fetchBinary(target.toString(), { maxBytes: ATTACHMENT_MAX_BYTES })
    }
    const mediaType = mediaTypeOf(file.contentType, target.toString())
    if (mediaType === null) {
      // 最常见的一种：禅道把请求重定向到登录页，于是拿到一坨 HTML。
      // 说清这是「登录态问题」，而不是留一句「类型不对」让人猜。
      throw badRequest(
        '禅道返回的不是图片（Content-Type: ' + (String(file.contentType) || '未知') + '）：'
        + '图片地址是禅道的网页入口，需要网页登录态；插件已经用保存的密码建立过会话，'
        + '这一次仍然拿到了网页而不是图片。可以在图片下方用「在新窗口打开原图」看它。',
        'not-an-image',
      )
    }

    response.writeHead(200, {
      'Content-Type': mediaType,
      'Content-Length': file.bytes.length,
      'Cache-Control': 'private, max-age=60',
    })
    response.end(file.bytes)
  }

  /**
   * POST /api/bugs/:id/dispatch —— 把 Bug 投递到**当前会话**。
   *
   * 目标会话由面板带上来（外壳把 `sidebar.right.pane.tab` 挂成 session scope，
   * 所以面板知道自己在哪个会话里），不查也不记任何绑定 ——
   * 「在哪个会话里点的，就发给哪个会话」是用户唯一需要记住的规则。
   */
  async function handleDispatch(request, bugId) {
    const body = await readJsonBody(request)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    if (sessionId === '') {
      throw badRequest('没有拿到当前会话：请从某个会话的右侧栏打开这个面板再投递', 'no-session')
    }
    const target = scopeOf(body)

    guardWriteOnce('dispatch:' + sessionId + ':' + bugId)

    const client = await authenticatedClient()
    const bug = normalizeBug(await client.getBug(bugId), { siteUrl: state.gateway.getStatus().site })
    const text = buildPrompt(bug, { template: state.config.promptTemplate })

    // 重现步骤里的图由服务端带着 Token 取回来（浏览器给不出禅道的登录态）。
    // 单张失败只影响那一张：文案里的链接清单仍然完整。
    const collected = await collectBugImages(client, bug.images)

    let receipt
    let downgraded = null
    try {
      receipt = await state.sessions.sendPrompt(sessionId, { text, images: collected.attachments })
    } catch (error) {
      if (collected.attachments.length === 0 || !isImageRejection(error)) throw error
      // 会话当前选的模型不吃图片：**降级重发一次纯文本**，不能让用户白点一下。
      // 这一步安全的前提是带图那次并没有被接纳（Host 在图片校验处就抛了）。
      receipt = await state.sessions.sendPrompt(sessionId, text)
      downgraded = '当前会话的模型不支持图片输入，已改为只发文字（图片地址仍在文案里）'
    }

    const info = await state.sessions.describeSession(sessionId)
    return {
      ...receipt,
      bugId: bug.id,
      sessionTitle: info.found ? info.title : '',
      scope: target === null ? null : target.scope,
      scopeId: target === null ? null : target.scopeId,
      images: { requested: collected.requested, sent: collected.attachments.length, skipped: collected.skipped },
      downgraded,
      promptPreview: text,
    }
  }

  /** POST /api/bugs/:id/confirm 与 /resolve —— 对应禅道的 confirm / resolve(fixed)。 */
  async function handleBugAction(request, bugId, action) {
    const body = await readJsonBody(request)
    const fields = action === 'confirm' ? CONFIRM_FIELDS : RESOLVE_FIELDS
    const payload = pickFields(body, fields)
    // 「完成」= 禅道 resolve：没指定解决方案时按「已解决（fixed）」提交。
    if (action === 'resolve' && payload.resolution === undefined) payload.resolution = 'fixed'

    guardWriteOnce(action + ':' + bugId + ':' + JSON.stringify(payload))

    const client = await authenticatedClient()
    if (action === 'confirm') {
      await client.confirmBug(bugId, payload)
    } else {
      // 禅道实际要求「解决版本」必填 —— 官方 SDK 的 required 列表里没有它，
      // 但服务端会回 `{resolvedBuild: ["『解决版本』不能为空。"]}`。
      // 没给就用这个 Bug 的影响版本：在哪个版本发现的就在哪个版本修；拿不到就用主干。
      if (payload.resolvedBuild === undefined) {
        payload.resolvedBuild = await resolveBuildFor(client, bugId)
      }
      await client.resolveBug(bugId, payload)
    }
    return { bugId, action, payload }
  }

  /** 「解决版本」的取值：优先这个 Bug 的影响版本，其次禅道默认的主干 trunk。 */
  async function resolveBuildFor(client, bugId) {
    try {
      const bug = await client.getBug(bugId)
      const opened = bug !== null && typeof bug === 'object' && typeof bug.openedBuild === 'string'
        ? bug.openedBuild.trim()
        : ''
      if (opened !== '') return opened
    } catch (error) {
      // 拿不到影响版本不该让「完成」整个失败：退回主干，并留一条日志说明为什么。
      state.logger?.warn?.('[dsh-zentao-bugfix] 读不到 Bug #' + bugId + ' 的影响版本，解决版本退回 trunk：'
        + String(error?.message ?? error))
    }
    return 'trunk'
  }

  return async function handle(request, response) {
    let url
    try {
      url = new URL(String(request?.url ?? '/'), 'http://localhost')
    } catch {
      sendJson(response, 400, { ok: false, error: { code: 'bad-request', message: '非法的请求 URL' } })
      return
    }

    const pathname = url.pathname
    const relative = pathname === mountPath
      ? '/'
      : pathname.startsWith(mountPath + '/')
        ? pathname.slice(mountPath.length)
        : null
    if (relative === null) {
      sendJson(response, 404, { ok: false, error: { code: 'not-found', message: '未知路径：' + pathname } })
      return
    }

    const method = String(request?.method ?? 'GET').toUpperCase()

    try {
      guard(request)
      requireReady()

      // 面板页与它的静态资源
      if (relative === '/' || relative === '/boot.js') {
        if (method !== 'GET' && method !== 'HEAD') throw new AppError('method-not-allowed', '只支持 GET/HEAD', { httpStatus: 405 })
        sendJs(response, 200, 'globalThis.__DSH_ZENTAO_BUGFIX__=' + inlineJson(state.bootPayload()) + ';\n')
        return
      }
      if (relative === '/panel') {
        if (method !== 'GET' && method !== 'HEAD') throw new AppError('method-not-allowed', '只支持 GET/HEAD', { httpStatus: 405 })
        sendHtml(response, 200, state.renderPanel())
        return
      }
      if (relative.startsWith('/web/') || relative.startsWith('/lib/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new AppError('method-not-allowed', '只支持 GET/HEAD', { httpStatus: 405 })
        const asset = await state.readStatic(relative)
        if (request.headers?.['if-none-match'] === asset.etag) {
          response.writeHead(304, { ETag: asset.etag, 'Cache-Control': 'no-cache' })
          response.end()
          return
        }
        response.writeHead(200, {
          'Content-Type': asset.type,
          'Content-Length': asset.bytes.length,
          'Cache-Control': 'no-cache',
          ETag: asset.etag,
        })
        response.end(method === 'HEAD' ? undefined : asset.bytes)
        return
      }

      if (relative.startsWith('/api/worklogs')) {
        if (!worklogRoutes) throw new AppError('not-ready', '日志工作区尚未就绪', { httpStatus: 503 })
        await worklogRoutes(request, response, relative, url)
        return
      }

      // ---- API ----
      if (!relative.startsWith('/api/')) throw notFound('未知接口：' + method + ' ' + relative)

      const expect = (allowed) => {
        if (!allowed.includes(method)) {
          throw new AppError('method-not-allowed', '这个接口只支持 ' + allowed.join(' / '), { httpStatus: 405 })
        }
      }

      let value
      if (relative === '/api/state') {
        expect(['GET'])
        value = await handleState()
      } else if (relative === '/api/config') {
        expect(['POST'])
        value = await handleConfig(request)
      } else if (relative === '/api/login') {
        expect(['POST'])
        value = await state.gateway.login(await readJsonBody(request))
      } else if (relative === '/api/logout') {
        expect(['POST'])
        await readJsonBody(request)
        state.gateway.logout()
        value = { loggedIn: false }
      } else if (relative === '/api/projects') {
        expect(['GET'])
        value = await handleProjects()
      } else if (relative === '/api/session') {
        expect(['GET'])
        value = await handleSession(url)
      } else if (relative === '/api/attachment') {
        expect(['GET'])
        // 自己写响应（二进制），写完就返回 —— 外层的 sendJson 会被 headersSent 挡住。
        await handleAttachment(response, url)
        return
      } else if (relative === '/api/bugs') {
        expect(['GET'])
        value = await handleBugs(url)
      } else {
        const executions = /^\/api\/projects\/(\d+)\/executions$/.exec(relative)
        const bugAction = /^\/api\/bugs\/(\d+)\/(dispatch|confirm|resolve)$/.exec(relative)
        const bugDetail = /^\/api\/bugs\/(\d+)$/.exec(relative)

        if (executions !== null) {
          expect(['GET'])
          value = await handleExecutions(Number(executions[1]))
        } else if (bugAction !== null) {
          expect(['POST'])
          const id = Number(bugAction[1])
          const action = bugAction[2]
          value = action === 'dispatch'
            ? await handleDispatch(request, id)
            : await handleBugAction(request, id, action)
        } else if (bugDetail !== null) {
          expect(['GET'])
          value = await handleBugDetail(Number(bugDetail[1]))
        } else {
          throw notFound('未知接口：' + method + ' ' + relative)
        }
      }

      sendJson(response, 200, { ok: true, value })
    } catch (error) {
      await respondError(response, error, state.logger)
    }
  }
}
