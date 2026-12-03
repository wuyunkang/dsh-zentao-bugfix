/**
 * 面板前端：右侧栏 iframe 里的禅道 Bug 修复界面。
 *
 * ## 与 `lib/router.js` 的契约（唯一权威）
 *
 * 本文件只跟同源 HTTP 路由说话，且**一律用相对路径**（`./api/...`）：
 * 面板页的挂载前缀由宿主决定（`{mountPath}/panel`），写死任何绝对路径都会在
 * 换个挂载名之后整体失效。请求/响应的形状见 `lib/router.js`：
 *
 * - 成功 `{ ok: true, value }`；失败 `{ ok: false, error: { code, message, hint? } }`，
 *   HTTP 状态码同时被设置（400/401/403/409/502…）。
 * - 用到的端点：`GET ./api/state`、`POST ./api/config`、`POST ./api/login`、
 *   `POST ./api/logout`、`GET ./api/projects`、`GET ./api/projects/:id/executions`、
 *   `GET ./api/session?sessionId=`、`GET ./api/bugs?scope=&scopeId=&status=&assignedTo=&keyword=&page=`、
 *   `POST ./api/bugs/:id/dispatch|confirm|resolve`。
 * - 已经删掉的端点不要再用：`GET ./api/sessions`、`POST/DELETE ./api/bindings`。
 *   投递目标固定是**当前会话**（外壳把会话 id 放在面板地址的 `?session=` 上），
 *   面板既不列会话、也不记绑定 ——「在哪个会话里点的，就发给哪个会话」。
 * - 错误码决定面板该怎么办（见下面 `HINTS`）：`not-configured` / `not-logged-in` 回到顶部配置区，
 *   `no-session` / `session-not-found` 写进操作日志并挂在「填入输入框」按钮的提示上，
 *   `duplicate` / `session-busy` 只是等一下再点。
 *
 * ## 两个 `scope` 的口径不一样（踩过一次）
 *
 * `GET ./api/bugs` 的 `scope` 进的是禅道客户端，取值是**复数** `projects` / `executions`；
 * `POST ./api/bugs/:id/dispatch` 的 `scope` 进的是 `router.js` 的 `scopeOf`，取值是**单数**
 * `project` / `execution`。两边各写各的，别互相抄。
 *
 * ## 几处刻意的取舍
 *
 * - **不用模块系统**：静态白名单把本文件当普通 `<script>` 送给浏览器（`lib/static.js` 里
 *   `/web/panel.js` 的类型就是 `text/javascript`），所以本文件没有 `import` / `export`。
 * - **不用 `innerHTML` 拼数据**：禅道标题/备注可能带 HTML，全部走 `textContent` 与
 *   `createElement`，否则一个 Bug 标题就能在面板里执行脚本。
 * - **不改 DSH 主题**：配色只用 `currentColor` / `inherit` / `rgba(127,127,127,…)`
 *   这类中性色，深浅色主题下都能看清；`--panel-*` 是给宿主覆写的钩子，都有兜底值。
 * - **一轮请求只刷新一次**：所有加载都过 `state.loadToken`，晚到的旧响应直接丢掉，
 *   否则连点几下之后表格里会显示上一次的范围。
 * - **部分结果要看得见**：筛选是在插件里做的（原因见 `lib/bug-filter.js`），后端会如实回报
 *   扫了多少页；`scanned.truncated` 为真时面板**必须显眼**说明「结果可能不全」。
 */
;(function () {
  'use strict'

  var boot = globalThis.__DSH_ZENTAO_BUGFIX__ ?? {}
  var BOOT = {
    mountPath: typeof boot.mountPath === 'string' ? boot.mountPath : '',
    tabLabel: typeof boot.tabLabel === 'string' && boot.tabLabel !== '' ? boot.tabLabel : '禅道 Bug 修复',
    pageSize: Number(boot.pageSize) > 0 ? Number(boot.pageSize) : 20,
    promptTemplate: typeof boot.promptTemplate === 'string' ? boot.promptTemplate : '',
  }

  /**
   * 面板可用的插件令牌（插件没配 `token` 时是空串）。
   *
   * 为什么要在这里找：`GET /api/attachment` 是唯一一个由**浏览器**发起的、
   * 又必须过 `guard` 的请求（`<img>` 带不了 `Authorization` 头），所以没有令牌时
   * 它必然 403、图片必成破图。三个来源按可靠程度排：boot 载荷（服务端主动给的）→
   * 面板地址上的 `?token=`（宿主就是用它开的这个面板，所以对面板地址有效，
   * 相对路径请求自然会带上）→ 宿主自己的 boot 载荷（不同版本字段名可能不同，读到就用）。
   */
  var AUTH_TOKEN = (function () {
    var fromBoot = typeof boot.token === 'string' ? boot.token.trim() : ''
    if (fromBoot !== '') return fromBoot
    try {
      var fromUrl = new URLSearchParams(globalThis.location?.search ?? '').get('token')
      if (typeof fromUrl === 'string' && fromUrl.trim() !== '') return fromUrl.trim()
    } catch {
      // 读地址失败就当没有令牌：后面拼 URL 时会跳过，不影响面板其它功能。
    }
    var hostBoot = globalThis.__DSH_BOOT__
    var fromHost = hostBoot !== null && typeof hostBoot === 'object' && typeof hostBoot.token === 'string'
      ? hostBoot.token.trim()
      : ''
    return fromHost
  })()

  /**
   * 当前会话 id：外壳把 `sidebar.right.pane.tab` 挂成 session scope，地址就成了
   * `{mountPath}/panel?session=<会话id>`。拿不到就是「没从会话里打开」，
   * 这时候所有「填入输入框」按钮必须禁用 —— 猜一个会话去填比不填更糟。
   */
  var SESSION_ID = (function () {
    try {
      return (new URLSearchParams(globalThis.location?.search ?? '').get('session') ?? '').trim()
    } catch {
      return ''
    }
  })()

  /**
   * 面板 ↔ 外壳（client.js）之间的 postMessage 频道名，两边必须一致。
   *
   * 「填入输入框」这件事面板自己做不了：输入框是外壳的 React 状态，
   * 只能 postMessage 请 client.js 用 `inputActions.setDraft/insertText` 写进去。
   */
  var BRIDGE_CHANNEL = 'dsh-zentao-bugfix'

  /** 相对接口地址：相对的是文档地址（`{mountPath}/panel`），所以 `./api/x` 落在 `{mountPath}/api/x`。 */
  function apiPath(path) {
    var text = String(path ?? '')
    if (text.charAt(0) !== '/') text = '/' + text
    return '.' + text
  }

  /**
   * 统一请求：解析 `{ ok, value, error }`，失败抛一个带 `code/message/hint/status` 的错误。
   *
   * 非 2xx 也去读响应体：router 的错误响应是合法 JSON（`errorBody`），只看状态码会把
   * `no-session` 这类「面板该做点什么」的码丢成一句「HTTP 400」。
   */
  async function api(path, options) {
    var init = options ?? {}
    var request = {
      method: init.method ?? 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    }
    if (init.body !== undefined) {
      request.headers['Content-Type'] = 'application/json'
      request.body = JSON.stringify(init.body)
    }

    if (AUTH_TOKEN !== '') request.headers.Authorization = 'Bearer ' + AUTH_TOKEN
    var response
    try {
      response = await fetch(apiPath(path), request)
    } catch (cause) {
      throw makeApiError('network-error', '连不上插件服务，请确认 DSH 还在运行', {
        hint: '若 DSH 刚重启，刷新这个面板即可',
        status: 0,
        cause: cause,
      })
    }

    var bodyText = await response.text()
    var payload = null
    if (bodyText !== '') {
      try {
        payload = JSON.parse(bodyText)
      } catch (cause) {
        payload = null
      }
    }

    if (payload !== null && payload !== undefined && payload.ok === true) return payload.value
    if (payload !== null && payload !== undefined && payload.ok === false) {
      var error = payload.error ?? {}
      throw makeApiError(
        typeof error.code === 'string' && error.code !== '' ? error.code : 'unknown',
        typeof error.message === 'string' && error.message !== '' ? error.message : '请求被拒绝',
        { hint: error.hint, status: response.status },
      )
    }
    throw makeApiError('bad-response', '接口返回了无法解析的内容（HTTP ' + response.status + '）', {
      hint: '多半是插件路由没接住这个地址，检查 mountPath 与面板地址',
      status: response.status,
    })
  }

  function makeApiError(code, message, extras) {
    var more = extras ?? {}
    var error = new Error(message)
    error.code = code
    error.hint = typeof more.hint === 'string' && more.hint !== '' ? more.hint : null
    error.status = Number(more.status) || 0
    if (more.cause !== undefined) error.cause = more.cause
    return error
  }

  /**
   * 错误码 → 面板的动作提示。
   *
   * 这里不重复 router/errors.js 的 `message`（那句已经够给人看了），只补「所以现在该干什么」；
   * 禅道的 `E_*` 码同理，服务端已经带了 `hint`，`failLog` 会优先用服务端那句。
   */
  var HINTS = {
    'not-configured': '到顶部把站点地址与账号填好并按「保存」。',
    'not-logged-in': '点顶部的「登录」。',
    'unauthorized': '登录态已经失效，重新登录一次。',
    'no-session': '没有识别到当前会话，请从会话里打开这个面板',
    'invalid-session-id': '没有识别到当前会话，请从会话里打开这个面板',
    'session-not-found': '当前会话已经不存在了，刷新页面重开面板',
    'session-busy': '会话正忙，这次没投进去，等它跑完再点',
    'session-model-unavailable': '当前会话选的模型不可用，先切回会话换一个可用模型',
    'session-prompt-failed': '没能把内容写进输入框，看一眼下面 DSH 给的原文说明。',
    'session-unavailable': '这台 DSH 没有加载会话服务，无法投递。',
    'duplicate': '刚刚已经提交过，等几秒再点（按钮在请求期间会禁用）。',
    'forbidden': '本插件的接口默认只对本机开放；跨站请求也会被拒。',
    'not-ready': '插件还在初始化，过几秒再刷新。',
    'not-found': '对象不存在，先刷新一下列表。',
    'bad-request': '请求参数不对，多半是范围和当前选择没对上，刷新后重试。',
    'internal': '插件内部出错了，详情见 DSH 服务端日志。',
    'network-error': '检查 DSH 是否还在运行，然后刷新面板。',
    'bad-response': '这个地址没有对应的接口，检查插件挂载前缀。',
    'E_LOGIN_FAILED': '核对账号密码后重新登录。',
    'E_HTTP_401': '重新登录一次。',
    'E_HTTP_403': '换一个有权限的禅道账号。',
    'E_HTTP_404': '对象在禅道里已经不在了，刷新 Bug 列表。',
    'E_TIMEOUT': '禅道响应太慢，检查网络。',
    'E_NETWORK': '检查禅道地址、网络与证书。',
    'E_API_FAILED': '禅道拒绝了这次请求，看上面的原文说明。',
    'E_VERSION_UNSUPPORTED': '当前禅道版本不支持这个动作。',
    /** Bug 截图走禅道网页入口，需要网页登录态（服务端会用保存的密码自动建立）。 */
    'need-login': '点面板顶部的「同步」重试；一直失败就重新保存一次禅道密码。',
  }

  /** 动作成功后的下一步提示：禅道的状态流转还没走完，别让用户以为点完就没事了。 */
  var ACTION_NOTES = {
    done: '禅道里的状态已经变了，可以在禅道页面上复核这条 Bug。',
    filled: '内容只是填进了输入框，**没有自动发送**：看一眼、按需改一改，再按回车发出去。',
  }

  /** 常用节点工厂：`el('div', { class: 'card' }, [child])`。 */
  function el(tag, attrs, children) {
    var node = document.createElement(tag)
    var map = attrs ?? {}
    Object.keys(map).forEach(function (key) {
      var value = map[key]
      if (value === null || value === undefined || value === false) return
      if (key === 'text') {
        node.textContent = String(value)
        return
      }
      if (key === 'class') {
        node.className = String(value)
        return
      }
      if (key === 'dataset') {
        // 按 key 逐个写，不能用 `node.dataset[key]` —— 那样只会得到 `data-dataset="[object Object]"`。
        Object.keys(value).forEach(function (dataKey) {
          node.dataset[dataKey] = String(value[dataKey])
        })
        return
      }
      if (key === 'on') {
        Object.keys(value).forEach(function (eventName) {
          node.addEventListener(eventName, value[eventName])
        })
        return
      }
      if (key === 'disabled' || key === 'hidden') {
        node[key] = value === true
        return
      }
      if (value === true) {
        // 其余布尔属性（例如 `<details open>`）走 setAttribute：赋真值而不是字符串 "true"。
        node.setAttribute(key, key)
        return
      }
      if (key === 'value') {
        node.value = String(value)
        return
      }
      node.setAttribute(key, String(value))
    })
    var list = children === undefined || children === null ? [] : children
    ;(Array.isArray(list) ? list : [list]).forEach(function (child) {
      if (child === null || child === undefined || child === false) return
      node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
    })
    return node
  }

  /** 文本节点：一律不走 `innerHTML`，禅道字段里的尖括号就只是字符。 */
  function text(tag, className, value) {
    return el(tag, { class: className, text: value === null || value === undefined ? '' : String(value) })
  }

  function clear(node) {
    node.replaceChildren()
  }

  function asText(value) {
    return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  }

  /** 数字 id：拿不到合法正整数就返回 null（别把 NaN 拼进 URL）。 */
  function asId(value) {
    var number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : null
  }

  function pad2(value) {
    return value < 10 ? '0' + value : String(value)
  }

  function clockTime(date) {
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds())
  }

  /** 只要日期：日志摘要写「09-12 14:03」比只写时间更容易和「今天还是昨天」对上。 */
  function monthDay(date) {
    return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
  }

  // ------------------------------------------------------------------ 状态与 DOM 句柄

  var state = {
    version: '',
    site: '',
    account: '',
    password: { stored: false, source: 'none', writable: true, note: '' },
    loggedIn: false,
    /** 服务端有没有建立起禅道的网页会话（Bug 截图走网页入口，只认它）。 */
    webSession: false,
    /** 网页登录失败时服务端给的原因（没有失败时是空串）。 */
    webSessionError: '',
    /** 已经写进日志的那条网页登录原因：同一个原因只写一次。 */
    webSessionProblem: '',
    initialized: false,

    projectId: null,
    projectName: '',
    executionId: null,
    executionName: '',

    projects: [],
    executions: [],
    bugs: [],
    pager: { total: null, page: 1, pageSize: 0, totalPages: null, hasNext: false },
    /** 后端如实回报的扫描范围：`{pages, count, truncated, total}`，为 null 表示还没查过。 */
    scanned: null,

    /**
     * 当前会话：`null` = 还没读到，`{available, found, ...}` = `GET ./api/session` 的原样结果。
     *
     * 面板上**没有**会话卡片了：这个状态只用来决定「填入」按钮能不能点、以及点不了时
     * `title` 上写什么。`sessionProblem` 记住上一次已经写进日志的那句原因，
     * 同一个原因只记一次 —— 每次刷新都刷屏比不写还糟。
     */
    session: null,
    sessionProblem: '',

    /**
     * 生效中的筛选条件。
     * - `status` 初始取服务端的 `bugFilter.defaultStatus`；
     * - `assignedTo` 初始取 `bugFilter.defaultAssignedTo`（当前登录的禅道账号），空串或 `all` 表示不筛；
     * - 项目/执行切换、翻页都**保持**这组条件，只有「重置」才回到默认。
     */
    filter: { status: 'active', assignedTo: '', keyword: '' },
    /** 服务端下发的状态选项（`[{value,label}]`）：面板不自己写死一份，免得两边漂移。 */
    statusOptions: [],
    filterDefaults: { status: 'active', assignedTo: '' },
    /** 用户是否主动改过筛选条件：改过就不再被「登录账号」自动覆盖。 */
    filterDirty: false,

    busy: [],
    /** Bug 列表正在查询；保留旧结果但降低强调，避免刷新瞬间整块内容跳空。 */
    loadingBugs: false,
    /** 顶部「同步全部状态」正在执行，防止重复触发整条刷新链。 */
    refreshing: false,
    /** 递增的加载令牌：晚到的旧响应一律丢弃，避免连点后显示上一次范围的数据。 */
    loadToken: 0,
    executionLoadToken: 0,
    loadingExecutions: false,

    /**
     * 「禅道配置」卡片是否折叠。
     *
     * `null` = 还没定过，交给 `syncConfigCard` 按当前状态决定（已登录就折叠、否则展开）；
     * `true` / `false` = 用户点过标题栏，从此按用户的选择走 —— 折叠态是**用户的选择**，
     * 不能被后面任何一次自动同步（自动登录成功、刷新状态）覆盖掉。
     */
    configCollapsed: null,
    /** 自动登录只试一次：这个标记一置上就不再试，失败后把原因留在日志里等用户处理。 */
    autoLoginTried: false,
    /** 自动登录请求正在飞（期间配置卡片上要显示「正在自动登录…」）。 */
    autoLoggingIn: false,

    /** 「操作日志」卡片是否折叠。默认折叠：日志是排查时才看的东西，不该占掉半个侧边栏。 */
    logCollapsed: true,
    /** 折叠期间新增的日志条数：展开时清零（角标只提示「你没看到的那些」）。 */
    unreadLogs: 0,
  }

  var ui = {
    overviewLogin: null,
    overviewSession: null,
    overviewSync: null,

    configCard: null,
    configBody: null,
    configSummary: null,
    configToggle: null,
    autoLoginNote: null,
    configState: null,
    passwordHint: null,
    passwordInput: null,
    passwordNote: null,
    saveButton: null,
    loginButton: null,
    logoutButton: null,
    clearPasswordButton: null,

    projectSelect: null,
    executionSelect: null,
    statusSelect: null,
    assignedInput: null,
    keywordInput: null,
    queryButton: null,
    resetButton: null,
    scopeSummary: null,

    bugCard: null,
    bugBody: null,
    bugCount: null,
    bugStatus: null,
    scannedNote: null,
    tableScroll: null,
    refreshButton: null,
    pagePrev: null,
    pageInfo: null,
    pageNext: null,
    pagerRow: null,
    actionBar: null,
    actionTitle: null,
    actionMeta: null,
    actionNote: null,
    actionSubmit: null,
    actionFeedback: null,

    logCard: null,
    logBody: null,
    logSummary: null,
    logToggle: null,
    logBadge: null,
    logList: null,
  }

  // ------------------------------------------------------------------ 操作日志

  var LOG_LIMIT = 200

  /**
   * 就地记一条操作结果。
   *
   * 不用 `alert`：面板在 iframe 里，弹窗会打断整个 DSH 界面，而且报错信息一会儿就没了。
   * `details` 用来放「到底发了什么」（投递用的 prompt），失败原因与 `hint` 都进日志。
   */
  function log(level, message, details) {
    if (ui.logList === null) return
    var more = details ?? {}
    var now = new Date()
    var item = el('li', { class: 'log-item log-' + level })
    item.append(text('span', 'log-time', clockTime(now)))
    item.append(text('span', 'log-level', more.tag !== undefined ? more.tag : levelLabel(level)))
    item.append(text('span', 'log-message', message))
    if (typeof more.hint === 'string' && more.hint !== '') {
      item.append(text('span', 'log-hint', '→ ' + more.hint))
    }
    if (typeof more.preview === 'string' && more.preview !== '') {
      var detailsNode = el('details', { class: 'log-preview' })
      detailsNode.append(text('summary', null, '查看原文'))
      detailsNode.append(text('pre', null, more.preview))
      item.append(detailsNode)
    }

    ui.logList.append(item)
    while (ui.logList.childElementCount > LOG_LIMIT) ui.logList.firstElementChild?.remove()
    // 滚动只在展开时才做：折叠时 `.log-list` 是 `display: none`，scrollIntoView 无效且会白算一次布局。
    if (state.logCollapsed !== true) item.scrollIntoView({ block: 'nearest' })

    // 标题栏的「最近一条」摘要：折叠时它就是用户唯一能看到的日志内容。
    if (ui.logSummary !== null) {
      ui.logSummary.textContent = monthDay(now) + ' ' + clockTime(now) + ' · ' + levelLabel(level) + ' · ' + message
    }
    // 折叠期间的条目算未读：展开后清零（见 toggleLogCard）。
    if (state.logCollapsed === true) {
      state.unreadLogs += 1
      syncLogBadge()
    }
    noteAction(level, message)
  }

  /**
   * 动作就近反馈。
   *
   * 日志卡片默认折叠在底部，用户点完一行按钮后视线还在列表中间 —— 只看日志等于没反馈。
   * 所以成功的 / 需要处理的结论同时写一行到列表上方（`role="status"`，读屏也会念）。
   * 纯信息类（`info`）不镜像：那是过程记录，不是结果。
   */
  var actionFeedbackTimer = null

  function noteAction(level, message) {
    if (ui.actionFeedback === null) return
    if (level === 'info') return
    ui.actionFeedback.textContent = message
    ui.actionFeedback.dataset.tone = level
    ui.actionFeedback.hidden = false
    if (actionFeedbackTimer !== null) globalThis.clearTimeout(actionFeedbackTimer)
    // 成功类几秒后自动收掉；失败 / 提醒留着，等用户处理（下一条反馈来时再替换）。
    actionFeedbackTimer = level === 'ok'
      ? globalThis.setTimeout(function () {
        if (ui.actionFeedback !== null) ui.actionFeedback.hidden = true
      }, 6000)
      : null
  }

  /** 未读角标：只在折叠时有意义，展开即清零，所以角标只在折叠态出现。 */
  function syncLogBadge() {
    if (ui.logBadge === null) return
    var count = state.unreadLogs
    ui.logBadge.textContent = count > 0 ? String(count) : ''
    ui.logBadge.hidden = count === 0 || state.logCollapsed !== true
    if (ui.logToggle !== null) {
      ui.logToggle.textContent = '操作日志' + (count > 0 && state.logCollapsed === true ? '（' + count + '）' : '')
    }
  }

  function levelLabel(level) {
    if (level === 'ok') return '成功'
    if (level === 'warn') return '提醒'
    if (level === 'error') return '失败'
    return '信息'
  }

  /** 把一次失败变成「一句人话 + 该做什么」。服务端的 `hint` 优先，其次本地表。 */
  function failLog(message, error) {
    var code = typeof error?.code === 'string' ? error.code : ''
    var hint = typeof error?.hint === 'string' && error.hint !== '' ? error.hint : HINTS[code] ?? null
    var detail = typeof error?.message === 'string' && error.message !== '' ? error.message : String(error)
    log('error', message + '：' + detail, { hint: hint })
  }

  /** 需要用户去某个区域操作时闪一下：只写日志的话用户不知道去哪儿补。 */
  function flash(node) {
    if (node === null) return
    node.classList.remove('flash')
    void node.offsetWidth
    node.classList.add('flash')
    node.scrollIntoView({ block: 'nearest' })
    globalThis.setTimeout(function () {
      node.classList.remove('flash')
    }, 2400)
  }

  // ------------------------------------------------------------------ 忙碌标记（按钮禁用）

  /** 有请求在飞就必须禁用按钮：重复提交会被 router 的幂等窗口判成 `duplicate`。 */
  function markBusy(key, busy) {
    if (busy) {
      if (state.busy.indexOf(key) === -1) state.busy.push(key)
    } else {
      state.busy = state.busy.filter(function (item) {
        return item !== key
      })
    }
    syncListButtons()
  }

  /**
   * 表格按钮的禁用态 = 「正在忙」或「根本没有会话可投递」。
   *
   * 第二次渲染也要看会话状态：投递按钮在会话还没读回来之前就画好了，
   * 所以不能只在建按钮时决定一次；`title` 也一起重算，否则会话恢复可用后
   * 鼠标悬停看到的仍是「不可投递」的原因。
   */
  function syncListButtons() {
    if (ui.bugBody === null) return
    var buttons = ui.bugBody.querySelectorAll('button[data-busy-key]')
    Array.prototype.forEach.call(buttons, function (button) {
      var busy = state.busy.indexOf(button.dataset.busyKey) !== -1
      var blocked = button.dataset.needsSession === '1' && !sessionReady()
      button.disabled = busy || blocked
      if (button.dataset.needsSession === '1') button.title = dispatchTitle()
    })
    // 顶部胶囊讲的是同一件事（能不能投递），跟着一起刷新，免得两处说法对不上。
    syncOverview()
  }

  /** 「填入输入框」按钮的 `title`：能填就说明填给谁，不能填就说清为什么。 */
  function dispatchTitle() {
    return sessionReady() ? '把 Bug 内容填进当前会话「' + sessionLabel() + '」的输入框' : sessionBlockReason()
  }


  /** 包一层：请求期间禁用按钮，结束后恢复（无论成败）。 */
  async function withBusy(key, task) {
    markBusy(key, true)
    try {
      return await task()
    } finally {
      markBusy(key, false)
    }
  }

  // ------------------------------------------------------------------ 当前会话

  /** 面板有没有拿到可用的当前会话。假的时候所有「填入输入框」按钮都必须禁用。 */
  function sessionReady() {
    var current = state.session
    return SESSION_ID !== '' && current !== null && current.available === true && current.found === true
  }

  /** 不能填时写清楚为什么 —— 这个原因会挂在按钮的 `title` 上。 */
  function sessionBlockReason() {
    var current = state.session
    if (SESSION_ID === '') return '没有识别到当前会话：请从会话里打开这个面板的右侧栏，内容要填进的就是打开它的那个会话。'
    if (current === null) return '正在确认当前会话，读到结果前不能填。'
    if (current.available !== true) {
      return 'DSH 会话服务不可用，无法确认当前会话：' + (asText(current.error) || '未给出原因')
    }
    if (current.found !== true) return '当前会话已经不存在了（可能被删除或归档），刷新页面重开面板。'
    return '填入当前会话的输入框'
  }

  function sessionLabel() {
    var current = state.session
    if (current !== null && current.found === true) {
      return asText(current.title) || asText(current.sessionId) || '（无标题会话）'
    }
    return '当前会话'
  }

  /**
   * 会话不可用时把原因写进日志 —— 面板上没有会话卡片，日志是唯一说得出
   * 「为什么「填入输入框」是灰的」的地方。
   *
   * 只在原因**变化**时记一次：`loadSession` 每次刷新都会跑，同一个原因反复写会把
   * 日志刷满，反而看不到真正的新消息。
   */
  function noteSessionProblem() {
    var problem = sessionReady() ? '' : sessionBlockReason()
    if (problem === state.sessionProblem) return
    state.sessionProblem = problem
    if (problem === '') return
    log('warn', '暂时不能把内容填进输入框：' + problem)
  }

  /**
   * 网页登录失败（= Bug 截图打不开）时把原因写进日志。
   *
   * 和 `noteSessionProblem` 一个套路：只在原因**变化**时记一次。这个原因只有服务端知道
   * （密码不对 / 要验证码 / 取不到随机数 / 站点地址不对），不写出来用户只能看到
   * 「图片打不开」，然后来问「为什么」。
   */
  function noteWebSessionProblem() {
    var problem = state.loggedIn && state.webSession !== true ? asText(state.webSessionError) : ''
    if (problem === state.webSessionProblem) return
    state.webSessionProblem = problem
    if (problem === '') return
    log('warn', '网页会话没建立起来，Bug 里的截图打不开：' + problem, {
      hint: HINTS['need-login'],
    })
  }

  // ------------------------------------------------------------------ 筛选条件

  /** 输入框 → state.filter（读之前先 trim；`all` 与空串在下游都表示不筛）。 */
  function readFilterInputs() {
    var status = ui.statusSelect === null ? state.filter.status : asText(ui.statusSelect.value)
    var assignedTo = ui.assignedInput === null ? state.filter.assignedTo : ui.assignedInput.value.trim()
    var keyword = ui.keywordInput === null ? state.filter.keyword : ui.keywordInput.value.trim()
    return { status: status === '' ? state.filterDefaults.status : status, assignedTo: assignedTo, keyword: keyword }
  }

  /** 把 state.filter 回填到控件上（只在不聚焦时回填输入框，免得用户正在敲字被覆盖）。 */
  function syncFilterInputs() {
    if (ui.statusSelect !== null) ui.statusSelect.value = state.filter.status
    if (ui.assignedInput !== null && document.activeElement !== ui.assignedInput) {
      ui.assignedInput.value = state.filter.assignedTo
    }
    if (ui.keywordInput !== null && document.activeElement !== ui.keywordInput) {
      ui.keywordInput.value = state.filter.keyword
    }
  }

  function renderStatusOptions() {
    if (ui.statusSelect === null) return
    var options = state.statusOptions.length === 0
      ? [{ value: 'active', label: '未解决' }]
      : state.statusOptions
    ui.statusSelect.replaceChildren.apply(ui.statusSelect, options.map(function (item) {
      return el('option', { value: asText(item.value), text: asText(item.label) || asText(item.value) })
    }))
    ui.statusSelect.value = state.filter.status
    // 服务端给的选项里没有当前值（版本变了 / 老状态残留）时退回默认，避免下拉显示 A、请求却发 B。
    if (ui.statusSelect.value !== state.filter.status) {
      ui.statusSelect.value = state.filterDefaults.status
      state.filter.status = state.filterDefaults.status
    }
  }

  /** 当前生效的筛选条件，给用户看的一行字（例如「未解决 · 指派给 dev1」）。 */
  function filterSummary() {
    var parts = []
    var statusLabel = ''
    state.statusOptions.forEach(function (item) {
      if (asText(item.value) === state.filter.status) statusLabel = asText(item.label)
    })
    parts.push('状态 ' + (statusLabel === '' ? state.filter.status : statusLabel))
    parts.push(state.filter.assignedTo === '' ? '指派人不限' : '指派给 ' + state.filter.assignedTo)
    if (state.filter.keyword !== '') parts.push('关键字「' + state.filter.keyword + '」')
    return parts.join(' · ')
  }

  // ------------------------------------------------------------------ 卡片折叠

  /** 折叠 = 只留标题栏那一行；`.card-body` 由 CSS 在 `.is-collapsed` 下隐藏。 */
  function setCardCollapsed(card, body, collapsed, toggle) {
    if (card === null || body === null) return
    card.classList.toggle('is-collapsed', collapsed)
    body.hidden = collapsed
    if (toggle !== null) {
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      toggle.title = collapsed ? '点击展开' : '点击收起'
    }
  }

  /** 用户点了标题栏：这一次之后由用户说了算，自动同步不再改它。 */
  function toggleConfigCard() {
    state.configCollapsed = !(state.configCollapsed === true)
    syncConfigCard()
  }

  /** 展开日志 = 用户看过这些条目了，未读清零。 */
  function toggleLogCard() {
    state.logCollapsed = !(state.logCollapsed === true)
    if (state.logCollapsed === false) state.unreadLogs = 0
    setCardCollapsed(ui.logCard, ui.logBody, state.logCollapsed, ui.logToggle)
    syncLogBadge()
  }

  /** 展开配置卡片（自动登录失败、用户点了某个写操作提示时用）。 */
  function expandConfigCard() {
    state.configCollapsed = false
    syncConfigCard()
  }

  /**
   * 配置卡片的折叠状态 + 那一行摘要。
   *
   * 默认口径：**能干活就收起**。已登录时收起成 `禅道 · <站点> · <账号> · 已登录`，
   * 未登录 / 没配站点时展开 —— 那正是用户一进来就要填的东西。
   * 用户手动点过之后（`configCollapsed` 不为 `null`）就只认用户的选择。
   */
  function syncConfigCard() {
    if (ui.configCard === null) return
    // 用户手动点过（configCollapsed 不为 null）就听用户的；否则按「能干活就收起」：
    // 已登录收起成一行摘要，未登录 / 没配站点展开 —— 那正是用户一进来就要填的东西。
    //
    // 注意这里**不能**把算出来的值写回 `configCollapsed`：那样第一次渲染就把「默认」
    // 固化成「用户意图」，之后登录成功也再收不起来（这正是之前配置卡片不收起的根因）。
    var collapsed = state.configCollapsed === null ? state.loggedIn === true : state.configCollapsed === true
    setCardCollapsed(ui.configCard, ui.configBody, collapsed, ui.configToggle)

    if (ui.configSummary !== null) {
      ui.configSummary.textContent = (state.site === '' ? '未配置站点' : state.site)
        + ' · ' + (state.account === '' ? '未配置账号' : state.account)
        + ' · ' + (state.loggedIn ? '已登录' : '未登录')
    }
    if (ui.autoLoginNote !== null) {
      // 摘要行里也要能看出「正在自动登录…」，否则看起来像是卡住了。
      ui.autoLoginNote.textContent = state.autoLoggingIn ? '正在自动登录…' : ''
      ui.autoLoginNote.hidden = state.autoLoggingIn !== true
    }
  }

  // ------------------------------------------------------------------ 工作台总览

  /**
   * 顶部只放两个影响核心动作的状态：禅道能否查询、当前会话能否接收投递。
   * 它们原先分散在配置摘要、按钮 title 和日志里，用户必须先「试一下」才知道哪里没就绪。
   */
  function syncOverview() {
    if (ui.overviewLogin !== null) {
      var loginReady = state.loggedIn === true
      // 登录了但网页入口不认我们：Bug 截图（走网页入口）必然打不开。
      // 这是「图裂」的根因，直接写在胶囊上，别让用户点开详情才发现。
      var noWebSession = loginReady && state.webSession !== true && state.initialized === true
      ui.overviewLogin.textContent = state.initialized === false
        ? '禅道 · 连接中'
        : !loginReady ? '禅道 · 未登录'
          : noWebSession ? '禅道 · 已登录（截图不可用）' : '禅道 · 已登录'
      ui.overviewLogin.dataset.tone = loginReady ? (noWebSession ? 'warn' : 'ok') : 'muted'
      ui.overviewLogin.title = !loginReady
        ? '展开「禅道配置」完成登录'
        : noWebSession
          ? '已登录账号：' + state.account + '；但网页会话没建立起来，Bug 里的截图打不开。'
            + (state.webSessionError === '' ? '' : '原因：' + state.webSessionError + '。')
            + '点「同步」重试，或重新保存一次密码'
          : (state.account === '' ? '禅道已登录' : '已登录账号：' + state.account)
    }

    if (ui.overviewSession !== null) {
      // 三态：还没读到 = 检查中。直接把「读到结果前不能填」写成「不可投递」会吓人一跳。
      var pending = SESSION_ID !== '' && state.session === null
      var ready = sessionReady()
      ui.overviewSession.textContent = pending
        ? '会话 · 检查中'
        : ready ? '会话 · 可投递' : '会话 · 不可投递'
      ui.overviewSession.dataset.tone = pending ? 'muted' : ready ? 'ok' : 'warn'
      ui.overviewSession.title = ready
        ? '投递目标：' + sessionLabel()
        : sessionBlockReason()
    }

    if (ui.overviewSync !== null) {
      ui.overviewSync.disabled = state.refreshing === true
      ui.overviewSync.textContent = state.refreshing === true ? '同步中…' : '同步'
      ui.overviewSync.setAttribute('aria-busy', state.refreshing === true ? 'true' : 'false')
    }

    if (ui.bugCard !== null) ui.bugCard.setAttribute('aria-busy', state.loadingBugs === true ? 'true' : 'false')
    if (ui.bugCount !== null) {
      var total = state.pager.total
      var count = Number.isFinite(Number(total)) && Number(total) >= 0 ? Number(total) : state.bugs.length
      ui.bugCount.textContent = state.loadingBugs === true ? '查询中' : count + ' 条'
      ui.bugCount.dataset.tone = state.bugs.length > 0 ? 'accent' : 'muted'
    }
  }

  /** 顶部「同步」比列表「刷新」更完整：会重读登录态、会话、项目、执行和 Bug。 */
  async function onSyncOverview() {
    if (state.refreshing === true) return
    state.refreshing = true
    syncOverview()
    try {
      await refreshAll('手动同步')
    } finally {
      state.refreshing = false
      syncOverview()
    }
  }

  // ------------------------------------------------------------------ 页面骨架

  function buildShell() {
    var app = document.getElementById('app')
    if (app === null) return
    clear(app)

    ui.overviewLogin = el('span', { class: 'status-chip', text: '禅道 · 连接中' })
    ui.overviewSession = el('span', { class: 'status-chip', text: '会话 · 检查中' })
    ui.overviewSync = el('button', {
      type: 'button',
      class: 'btn btn-small btn-sync',
      text: '同步',
      title: '重新读取登录态、当前会话、项目、执行与 Bug',
    })
    ui.overviewSync.addEventListener('click', function () {
      void onSyncOverview()
    })
    var overview = el('header', { class: 'workspace-head' }, [
      text('h1', 'workspace-title', BOOT.tabLabel),
      el('div', { class: 'workspace-tools' }, [
        el('div', { class: 'status-strip', role: 'status', 'aria-live': 'polite' }, [
          ui.overviewLogin,
          ui.overviewSession,
        ]),
        ui.overviewSync,
      ]),
    ])

    ui.configState = el('p', { class: 'config-state' })
    ui.passwordHint = el('span', { class: 'field-hint' })
    ui.passwordNote = el('p', { class: 'field-note' })

    var siteInput = el('input', { id: 'z-site', type: 'text', autocomplete: 'off', placeholder: 'https://zentao.example.com' })
    siteInput.addEventListener('change', function () {
      state.site = siteInput.value.trim()
      syncConfigArea()
    })

    var accountInput = el('input', { id: 'z-account', type: 'text', autocomplete: 'off', placeholder: '禅道账号' })
    accountInput.addEventListener('change', function () {
      state.account = accountInput.value.trim()
      syncConfigArea()
    })

    ui.passwordInput = el('input', { id: 'z-password', type: 'password', autocomplete: 'new-password', placeholder: '禅道密码' })

    // 摘要行：折叠时它是配置卡片唯一露出来的东西，所以站点/账号/登录态都要在上面。
    ui.configSummary = el('p', { class: 'card-summary' })
    ui.autoLoginNote = el('span', { class: 'card-summary-note', hidden: true })
    ui.configToggle = el('button', {
      type: 'button',
      class: 'card-toggle',
      text: '禅道配置',
      'aria-expanded': 'true',
      title: '点击收起',
    })
    // 标题栏可点 = 展开/收起；`aria-expanded` 让读屏也知道当前是哪种状态。
    ui.configToggle.addEventListener('click', toggleConfigCard)

    ui.saveButton = el('button', { type: 'button', class: 'btn', text: '保存' })
    ui.saveButton.addEventListener('click', function () {
      void onSaveConfig()
    })
    ui.loginButton = el('button', { type: 'button', class: 'btn btn-primary', text: '登录' })
    ui.loginButton.addEventListener('click', function () {
      void onLogin()
    })
    ui.logoutButton = el('button', { type: 'button', class: 'btn', text: '退出' })
    ui.logoutButton.addEventListener('click', function () {
      void onLogout()
    })
    ui.clearPasswordButton = el('button', { type: 'button', class: 'btn btn-quiet', text: '清除密码' })
    ui.clearPasswordButton.addEventListener('click', function () {
      void onClearPassword()
    })

    ui.configCard = el('section', { class: 'card', id: 'config-card' }, [
      el('div', { class: 'card-head' }, [ui.configToggle]),
      el('div', { class: 'card-summary-row' }, [ui.configSummary, ui.autoLoginNote]),
    ])
    // 卡片正文单独一层：折叠时整块 `hidden`（不是改 `display`），里面的输入框不会抢到焦点。
    ui.configBody = el('div', { class: 'card-body' }, [
      el('div', { class: 'row row-config' }, [
        el('label', { class: 'field' }, [text('span', 'field-label', '站点地址'), siteInput]),
        el('label', { class: 'field' }, [text('span', 'field-label', '账号'), accountInput]),
        el('label', { class: 'field' }, [text('span', 'field-label', '密码'), ui.passwordInput, ui.passwordHint]),
      ]),
      el('div', { class: 'row row-actions' }, [
        ui.saveButton, ui.loginButton, ui.logoutButton, ui.clearPasswordButton,
      ]),
      ui.passwordNote,
      ui.configState,
    ])
    ui.configCard.append(ui.configBody)

    // ---- 范围与筛选 ----
    ui.projectSelect = el('select', { class: 'select' })
    ui.projectSelect.addEventListener('change', function () {
      void onProjectChange(ui.projectSelect.value)
    })
    ui.executionSelect = el('select', { class: 'select' })
    ui.executionSelect.addEventListener('change', function () {
      void onExecutionChange(ui.executionSelect.value)
    })

    ui.statusSelect = el('select', { class: 'select' })
    ui.assignedInput = el('input', { type: 'text', autocomplete: 'off', placeholder: '留空 = 不限' })
    ui.keywordInput = el('input', { type: 'search', autocomplete: 'off', placeholder: '编号或标题' })

    ui.queryButton = el('button', { type: 'button', class: 'btn btn-primary', text: '查询' })
    ui.queryButton.addEventListener('click', function () {
      onQuery()
    })
    ui.resetButton = el('button', { type: 'button', class: 'btn', text: '重置' })
    ui.resetButton.addEventListener('click', function () {
      onResetFilter()
    })
    // 输入框里回车 = 点「查询」：窄栏里少一次精确点击。
    ;[ui.assignedInput, ui.keywordInput].forEach(function (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault()
          onQuery()
        }
      })
    })

    // 一行状态：当前范围 + 生效中的筛选条件。
    ui.scopeSummary = el('p', { class: 'scope-summary' })

    var scopeCard = el('section', { class: 'card' }, [
      el('div', { class: 'card-head' }, [text('h2', null, '范围与筛选')]),
      el('div', { class: 'row row-scope' }, [
        el('label', { class: 'field' }, [text('span', 'field-label', '项目'), ui.projectSelect]),
        el('label', { class: 'field' }, [text('span', 'field-label', '执行'), ui.executionSelect]),
      ]),
      el('div', { class: 'row row-filter' }, [
        el('label', { class: 'field' }, [text('span', 'field-label', '状态'), ui.statusSelect]),
        el('label', { class: 'field' }, [text('span', 'field-label', '指派给'), ui.assignedInput]),
        el('label', { class: 'field' }, [text('span', 'field-label', '关键字'), ui.keywordInput]),
        el('div', { class: 'field field-buttons' }, [ui.queryButton, ui.resetButton]),
      ]),
      ui.scopeSummary,
    ])

    // ---- Bug 列表 ----
    ui.bugBody = el('tbody')
    ui.bugCount = el('span', { class: 'status-chip bug-count', text: '0 条' })
    ui.bugStatus = el('p', { class: 'table-status', role: 'status', 'aria-live': 'polite' })
    ui.actionFeedback = el('p', {
      class: 'action-feedback',
      role: 'status',
      'aria-live': 'polite',
      hidden: true,
    })
    ui.scannedNote = el('p', { class: 'scanned-note' })
    ui.tableScroll = el('div', { class: 'table-scroll', hidden: true })
    ui.tableScroll.append(el('table', { class: 'bug-table' }, [
      el('thead', null, [el('tr', null, [
        text('th', 'col-id', 'ID'),
        text('th', 'col-title', '标题'),
        text('th', 'col-status', '状态'),
        text('th', 'col-severity', '严重程度'),
        text('th', 'col-pri', '优先级'),
        text('th', 'col-assignee', '指派给'),
        text('th', 'col-actions', '操作'),
      ])]),
      ui.bugBody,
    ]))

    ui.refreshButton = el('button', {
      type: 'button',
      class: 'btn btn-small btn-quiet',
      text: '刷新',
      title: '按当前范围与筛选重新查询',
    })
    ui.refreshButton.addEventListener('click', function () {
      void loadBugs()
    })

    ui.pagePrev = el('button', { type: 'button', class: 'btn btn-small btn-quiet', text: '上一页' })
    ui.pagePrev.addEventListener('click', function () {
      if (state.pager.page <= 1) return
      state.pager.page = state.pager.page - 1
      void loadBugs()
    })
    ui.pageNext = el('button', { type: 'button', class: 'btn btn-small btn-quiet', text: '下一页' })
    ui.pageNext.addEventListener('click', function () {
      if (!state.pager.hasNext) return
      state.pager.page = state.pager.page + 1
      void loadBugs()
    })
    ui.pageInfo = el('span', { class: 'pager-info' })
    ui.pagerRow = el('div', { class: 'pager-row', hidden: true }, [ui.pagePrev, ui.pageInfo, ui.pageNext])

    // ---- 备注条：确认 / 完成要在列表里就地收一句备注（不用浏览器弹窗，见 requestComment）----
    ui.actionTitle = el('span', { class: 'action-bar-title' })
    ui.actionMeta = el('p', { class: 'action-bar-meta', hidden: true })
    ui.actionNote = el('textarea', {
      class: 'action-bar-note',
      rows: '2',
      placeholder: '备注（可留空）',
    })
    ui.actionNote.addEventListener('keydown', function (event) {
      // Esc = 取消（不外传，免得被别的 Esc 处理抢走）；Ctrl / Cmd + Enter = 提交。
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        settleComment(null)
        return
      }
      if (event.key === 'Enter' && (event.ctrlKey === true || event.metaKey === true)) {
        event.preventDefault()
        submitComment()
      }
    })
    ui.actionSubmit = el('button', { type: 'button', class: 'btn btn-small btn-primary', text: '提交' })
    ui.actionSubmit.addEventListener('click', submitComment)
    var actionCancel = el('button', { type: 'button', class: 'btn btn-small btn-quiet', text: '取消' })
    actionCancel.addEventListener('click', function () {
      settleComment(null)
    })
    ui.actionBar = el('div', { class: 'action-bar', hidden: true }, [
      ui.actionTitle,
      ui.actionMeta,
      ui.actionNote,
      el('div', { class: 'action-bar-buttons' }, [ui.actionSubmit, actionCancel]),
    ])

    ui.bugCard = el('section', { class: 'card card-grow', id: 'bug-card' }, [
      el('div', { class: 'card-head card-head-row' }, [
        text('h2', null, 'Bug 列表'),
        ui.bugCount,
        el('div', { class: 'spacer' }),
        ui.refreshButton,
      ]),
      ui.actionBar,
      ui.actionFeedback,
      ui.bugStatus,
      // 分页与扫描范围放在列表**上方**：整页只有一个滚动条（`.stack`），
      // 把翻页按钮压在长列表底下等于逼用户先滚二十行。
      el('div', { class: 'list-meta' }, [
        ui.pagerRow,
        el('div', { class: 'spacer' }),
        ui.scannedNote,
      ]),
      ui.tableScroll,
    ])

    // ---- 操作日志 ----
    ui.logList = el('ol', { class: 'log-list' })
    ui.logSummary = el('span', { class: 'log-summary' })
    ui.logBadge = el('span', { class: 'log-badge', hidden: true })
    ui.logToggle = el('button', {
      type: 'button',
      class: 'card-toggle',
      text: '操作日志',
      'aria-expanded': 'true',
      title: '点击收起',
    })
    ui.logToggle.addEventListener('click', toggleLogCard)
    var clearButton = el('button', { type: 'button', class: 'btn btn-small btn-quiet', text: '清空' })
    clearButton.addEventListener('click', function () {
      clear(ui.logList)
      // 清空了就没有「最近一条」和未读了：摘要不清会显示一条已经不在列表里的记录。
      state.unreadLogs = 0
      if (ui.logSummary !== null) ui.logSummary.textContent = ''
      syncLogBadge()
    })

    ui.logCard = el('section', { class: 'card card-log' }, [
      el('div', { class: 'card-head card-head-row' }, [
        el('div', { class: 'card-head-main' }, [
          ui.logToggle,
          ui.logBadge,
          // 折叠时这一行就是日志的全部内容：时间 + 成功/提醒/失败 + 一句话结果。
          ui.logSummary,
        ]),
        el('div', { class: 'spacer' }),
        clearButton,
      ]),
    ])
    ui.logBody = el('div', { class: 'card-body' }, [ui.logList])
    ui.logCard.append(ui.logBody)

    var bugWorkspace = el('div', { class: 'zt-bug-workspace' }, [scopeCard, ui.bugCard])
    var worklogRoot = el('section', { class: 'zt-worklog-workspace', hidden: true, 'aria-label': '工时登记' })
    var worklogController = null
    var bugTab = el('button', { type: 'button', class: 'btn', text: 'Bug 工作台', 'aria-pressed': 'true' })
    var logTab = el('button', { type: 'button', class: 'btn', text: '工时登记', title: '登记工时或将日志转为任务', 'aria-pressed': 'false' })
    var stay = el('button', { type: 'button', class: 'btn', text: '继续编辑' })
    var discard = el('button', { type: 'button', class: 'btn btn-quiet', text: '放弃修改并切换' })
    var leavePrompt = el('div', { class: 'field-buttons', hidden: true, role: 'group', 'aria-label': '工时表有未保存的修改' }, [
      text('span', null, '工时表有未保存的修改。'), stay, discard,
    ])
    function showBugWorkspace() {
      leavePrompt.hidden = true
      bugWorkspace.hidden = false; worklogRoot.hidden = true
      bugTab.setAttribute('aria-pressed', 'true'); logTab.setAttribute('aria-pressed', 'false')
      if (worklogController) { worklogController.destroy(); worklogController = null }
    }
    bugTab.addEventListener('click', function () {
      if (worklogController?.hasUnsavedChanges()) {
        leavePrompt.hidden = false
        restoreFocus(stay)
      } else showBugWorkspace()
    })
    stay.addEventListener('click', function () {
      leavePrompt.hidden = true
      restoreFocus(logTab)
    })
    discard.addEventListener('click', function () {
      showBugWorkspace()
      restoreFocus(bugTab)
    })
    logTab.addEventListener('click', function () {
      leavePrompt.hidden = true
      bugWorkspace.hidden = true; worklogRoot.hidden = false
      bugTab.setAttribute('aria-pressed', 'false'); logTab.setAttribute('aria-pressed', 'true')
      if (!worklogController && globalThis.DSHWorklogs) worklogController = globalThis.DSHWorklogs.mount(worklogRoot, {
        api: api,
        onError: function (error) { failLog('日志工作区', error) },
        download: async function (path) {
          var headers = {}
          if (AUTH_TOKEN !== '') headers.Authorization = 'Bearer ' + AUTH_TOKEN
          var response = await fetch(apiPath(path), { headers: headers, credentials: 'same-origin', cache: 'no-store' })
          if (!response.ok) {
            var payload = await response.json().catch(function () { return null })
            throw makeApiError(payload?.error?.code ?? 'download-failed', payload?.error?.message ?? '下载失败', { status: response.status })
          }
          var blob = path.includes('format=json')
            ? new Blob([JSON.stringify((await response.json()).value, null, 2)], { type: 'application/json' })
            : await response.blob()
          var url = URL.createObjectURL(blob)
          var anchor = document.createElement('a')
          anchor.href = url; anchor.download = path.includes('format=xlsx') ? '禅道日志回执.xlsx' : '禅道日志回执.json'
          document.body.append(anchor); anchor.click(); anchor.remove()
          setTimeout(function () { URL.revokeObjectURL(url) }, 1000)
        },
      })
    })
    globalThis.addEventListener('pagehide', function () { worklogController?.destroy() }, { once: true })
    var navigation = el('nav', { class: 'field-buttons', 'aria-label': '禅道工作区' }, [bugTab, logTab])
    var main = el('main', { class: 'stack' }, [overview, ui.configCard, navigation, leavePrompt, bugWorkspace, worklogRoot])
    app.append(main, ui.logCard)
    // 日志默认折叠（`state.logCollapsed` 初始为 true）：先把折叠态落到 DOM 上，
    // 之后 bootLog 写进去的第一条日志才会被算成未读。
    setCardCollapsed(ui.logCard, ui.logBody, state.logCollapsed, ui.logToggle)
    syncLogBadge()
    syncOverview()
  }

  // ------------------------------------------------------------------ 渲染

  function render() {
    syncConfigArea()
    syncConfigCard()
    renderScopeOptions()
    renderBugs()
    syncOverview()
  }

  /** 待办范围：选了执行就按执行查，否则按项目查（和 router 里 `scopeOf` 的口径一致）。 */
  function currentScope() {
    if (state.executionId !== null) return { scope: 'execution', scopeId: state.executionId }
    if (state.projectId !== null) return { scope: 'project', scopeId: state.projectId }
    return null
  }

  /** 查 Bug 用的复数 scope（`zentao-client.listBugs` 只认 `projects|products|executions`）。 */
  function bugsScopeOf(target) {
    return { scope: target.scope === 'execution' ? 'executions' : 'projects', scopeId: target.scopeId }
  }

  function selectionLabel() {
    if (state.projectId === null) return '还没选项目'
    var name = state.projectName !== '' ? state.projectName : '项目 #' + state.projectId
    if (state.executionId === null) return '项目「' + name + '」（按项目查）'
    var execution = state.executionName !== '' ? state.executionName : '执行 #' + state.executionId
    return '执行「' + execution + '」 · ' + name
  }

  function renderScopeOptions() {
    if (ui.projectSelect === null) return
    var projectValue = state.projectId === null ? '' : String(state.projectId)
    var projectOptions = []
    if (state.projects.length === 0) {
      projectOptions.push(el('option', {
        value: '',
        text: state.loggedIn ? '（没有读到项目）' : '（登录后加载项目）',
      }))
    } else {
      if (state.projectId === null) projectOptions.push(el('option', { value: '', text: '请选择项目' }))
      state.projects.forEach(function (project) {
        projectOptions.push(el('option', { value: String(project.id), text: asText(project.name) }))
      })
    }
    ui.projectSelect.replaceChildren.apply(ui.projectSelect, projectOptions)
    ui.projectSelect.value = projectValue
    // 拉回来的列表里没有当前选择（项目被删/没加载）时，退回首项，避免下拉显示 A、请求却发 B。
    if (ui.projectSelect.value !== projectValue) ui.projectSelect.value = ''

    var executionValue = state.executionId === null ? '' : String(state.executionId)
    var executionOptions = [el('option', { value: '', text: '不使用执行（按项目查）' })]
    state.executions.forEach(function (execution) {
      executionOptions.push(el('option', { value: String(execution.id), text: asText(execution.name) }))
    })
    ui.executionSelect.replaceChildren.apply(ui.executionSelect, executionOptions)
    ui.executionSelect.value = executionValue
    if (ui.executionSelect.value !== executionValue) ui.executionSelect.value = ''
    ui.executionSelect.disabled = state.projectId === null || state.loadingExecutions === true

    // 一行状态：看的是哪个范围、用的是哪组筛选。只给状态，不给解释。
    if (ui.scopeSummary !== null) {
      ui.scopeSummary.textContent = selectionLabel() + ' · ' + filterSummary()
    }

    var pager = state.pager
    if (ui.pageInfo !== null) {
      var total = pager.total === null ? '命中 ' + state.bugs.length + ' 条' : '命中 ' + pager.total + ' 条'
      var pages = pager.totalPages === null ? '' : ' · 第 ' + pager.page + '/' + pager.totalPages + ' 页'
      ui.pageInfo.textContent = total + pages
    }
    if (ui.pagePrev !== null) ui.pagePrev.disabled = pager.page <= 1
    if (ui.pageNext !== null) ui.pageNext.disabled = !pager.hasNext
  }

  function syncConfigArea() {
    if (ui.configState === null) return
    var siteInput = document.getElementById('z-site')
    var accountInput = document.getElementById('z-account')
    // 只在不聚焦时回填：用户正在敲字的时候被覆盖是最烦人的。
    if (siteInput !== null && document.activeElement !== siteInput) siteInput.value = state.site
    if (accountInput !== null && document.activeElement !== accountInput) accountInput.value = state.account

    ui.configState.textContent = state.initialized
      ? '站点 ' + (state.site === '' ? '未配置' : state.site)
        + ' · 账号 ' + (state.account === '' ? '未配置' : state.account)
        + ' · ' + (state.loggedIn ? '已登录' : '未登录')
      : '正在读取插件状态…'
    ui.configState.classList.toggle('ok', state.loggedIn)

    if (ui.passwordHint !== null) ui.passwordHint.textContent = passwordSourceLabel(state.password.source)

    var writable = state.password.writable !== false
    if (ui.passwordInput !== null) {
      ui.passwordInput.disabled = !writable
      ui.passwordInput.placeholder = writable ? '禅道登录密码' : '这台 DSH 的凭据服务不可写'
    }
    if (ui.passwordNote !== null) {
      var note = typeof state.password.note === 'string' ? state.password.note : ''
      var parts = []
      if (!writable) parts.push('密码框已禁用：凭据服务不可写（' + (note === '' ? '未给出原因' : note) + '）——改用环境变量提供密码，或到 DSH 侧修好凭据服务。')
      else if (note !== '') parts.push(note)
      if (state.password.stored === true) parts.push('插件数据目录里已经有一份密码；再次保存会用新值覆盖它。')
      ui.passwordNote.textContent = parts.join(' ')
      ui.passwordNote.hidden = parts.length === 0
    }

    if (ui.loginButton !== null) ui.loginButton.disabled = state.loggedIn
    if (ui.logoutButton !== null) ui.logoutButton.disabled = !state.loggedIn
    if (ui.saveButton !== null) ui.saveButton.disabled = false
    if (ui.clearPasswordButton !== null) ui.clearPasswordButton.disabled = state.password.stored !== true || !writable

    // 标题栏摘要跟着站点/账号/登录态走：折叠时它就是用户唯一看得到的配置信息。
    syncConfigCard()
    syncOverview()
    noteWebSessionProblem()
  }

  /** `password.source` 的三个取值，含义见 `lib/secrets.js`。 */
  function passwordSourceLabel(source) {
    if (source === 'env') return '密码来源：环境变量'
    if (source === 'file') return '密码来源：插件数据目录'
    if (source === 'none') return '密码来源：尚未保存'
    return '密码来源：' + asText(source)
  }

  function renderBugs() {
    if (ui.bugBody === null) return
    syncOverview()
    // 列表要重建了：挂在旧行上的待办动作当取消处理，否则它的 Promise 永远不会结束。
    cancelPendingComment()
    clear(ui.bugBody)

    if (!state.loggedIn) {
      setTableStatus('还没登录禅道。')
      renderScanned(null)
      return
    }
    if (state.projectId === null) {
      setTableStatus('请先选择项目。')
      renderScanned(null)
      return
    }
    if (state.bugs.length === 0) {
      setTableStatus('当前筛选下没有命中的 Bug。')
      renderScanned(state.scanned)
      return
    }

    ui.bugStatus.hidden = true
    ui.tableScroll.hidden = false
    if (ui.pagerRow !== null) ui.pagerRow.hidden = false
    state.bugs.forEach(function (bug) {
      ui.bugBody.append(buildBugRow(bug))
    })
    renderScanned(state.scanned)
    syncListButtons()
  }

  function setTableStatus(message) {
    ui.tableScroll.hidden = true
    if (ui.pagerRow !== null) ui.pagerRow.hidden = true
    ui.bugStatus.hidden = false
    ui.bugStatus.textContent = message
  }

  /**
   * 「扫了多少」那一行。
   *
   * 筛选是在插件里做的，所以列表**不是**禅道给的全部：后端把扫了多少页/条如实带回来，
   * `truncated` 为真时更要显眼 —— 部分结果被当成全部是最容易误判的一种错。
   */
  function renderScanned(scanned) {
    if (ui.scannedNote === null) return
    if (scanned === null || typeof scanned !== 'object') {
      ui.scannedNote.hidden = true
      ui.scannedNote.textContent = ''
      ui.scannedNote.classList.remove('scanned-warn')
      return
    }

    var pages = Number(scanned.pages) || 0
    var count = Number(scanned.count) || 0
    var total = Number(scanned.total)
    // 只报「这次扫了多大范围」：命中数在下面的分页行里，筛选条件在「范围与筛选」卡片上，
    // 同一句话写三遍只会把真正重要的那半句淹掉。
    var parts = ['已扫描 ' + pages + ' 页 / ' + count + ' 条']
    if (Number.isFinite(total) && total >= 0) parts.push('禅道报告共 ' + total + ' 条')
    ui.scannedNote.textContent = parts.join(' · ')
    ui.scannedNote.hidden = false

    if (scanned.truncated === true) {
      ui.scannedNote.textContent += ' · 只扫了前 ' + pages + ' 页（' + count + ' 条上限），结果可能不全'
      ui.scannedNote.classList.add('scanned-warn')
    } else {
      ui.scannedNote.classList.remove('scanned-warn')
    }
  }

  function buildBugRow(bug) {
    var row = el('tr')
    row.append(el('td', { class: 'col-id mono', dataset: { label: 'ID' }, text: asText(bug.id) }))

    var titleCell = el('td', { class: 'col-title' })
    var url = typeof bug.url === 'string' && bug.url !== '' ? bug.url : null
    // 标题本身就是「看详情」的入口：点进禅道页面要跳出去，看一遍再回来会很烦。
    var titleButton = el('button', {
      type: 'button',
      class: 'link-like',
      text: asText(bug.title),
      title: '点开这条 Bug 的详情（重现步骤 / 期望结果 / 图片 / 投递文案）',
    })
    titleButton.dataset.busyKey = actionKey('detail', bug)
    titleButton.addEventListener('click', function () {
      void withBusy(titleButton.dataset.busyKey, function () {
        return onDetail(bug)
      })
    })
    titleCell.append(titleButton)
    if (url !== null) {
      // target=_blank + noreferrer：iframe 里跳转会把整个面板顶掉，所以一律新窗口打开。
      titleCell.append(el('a', {
        class: 'cell-link',
        href: url,
        target: '_blank',
        rel: 'noreferrer noopener',
        text: '禅道',
        title: '在禅道页面里打开：' + url,
      }))
    } else {
      titleCell.append(text('span', 'cell-note', '（禅道没给出可打开的链接）'))
    }
    row.append(titleCell)

    row.append(el('td', {
      class: 'col-status',
      dataset: { label: '状态' },
      text: asText(bug.statusLabel) || asText(bug.status),
    }))
    row.append(el('td', {
      class: 'col-severity',
      dataset: { label: '严重程度' },
      text: asText(bug.severityLabel) || asText(bug.severity),
    }))
    row.append(el('td', {
      class: 'col-pri',
      dataset: { label: '优先级' },
      text: asText(bug.priLabel) || asText(bug.pri),
    }))
    row.append(el('td', {
      class: 'col-assignee',
      dataset: { label: '指派给' },
      text: asText(bug.assignedTo) || '（未指派）',
    }))

    var actions = el('td', { class: 'col-actions' })
    actions.append(buildDetailButton(bug))
    actions.append(buildActionButton(bug, 'dispatch', '填入输入框', 'btn-primary', onDispatch))
    actions.append(buildActionButton(bug, 'confirm', '确认', '', onConfirm))
    actions.append(buildActionButton(bug, 'resolve', '完成', '', onResolve))
    row.append(actions)
    return row
  }

  /** 按钮上的忙碌标记：`<动作>:<Bug id>`（`syncListButtons` 按它匹配按钮）。 */
  function actionKey(action, bug) {
    return action + ':' + asText(bug.id)
  }

  /** 「详情」按钮：和标题同一个入口，只是给不习惯点标题的人一个明确的按钮。 */
  function buildDetailButton(bug) {
    var key = actionKey('detail', bug)
    var button = el('button', { type: 'button', class: 'btn btn-small btn-quiet', text: '详情' })
    button.dataset.busyKey = key
    button.title = '查看详情：重现步骤、期望结果、图片与投递文案（不跳页）'
    button.addEventListener('click', function () {
      void withBusy(key, function () {
        return onDetail(bug)
      })
    })
    return button
  }

  function buildActionButton(bug, action, label, extraClass, handler) {
    var key = actionKey(action, bug)
    var button = el('button', {
      type: 'button',
      class: 'btn btn-small' + (extraClass === '' ? '' : ' ' + extraClass),
      text: label,
    })
    button.dataset.busyKey = key
    if (action === 'dispatch') {
      // 只有投递需要会话；`data-needs-session` 让 `syncListButtons` 每次都能重算禁用态与 title。
      button.dataset.needsSession = '1'
      button.title = dispatchTitle()
      button.disabled = !sessionReady()
    } else {
      button.title = action === 'confirm'
        ? '在禅道里执行 confirm（确认这个 Bug）'
        : '在禅道里执行 resolve，默认解决方案「已解决 fixed」'
    }
    // 「确认 / 完成」要先收备注，而备注可能等用户很久：这一段时间**不能**算进 busy，
    // 否则按钮在用户思考期间一直显示为禁用，看起来像卡住了。真正的请求阶段由
    // `onConfirm` / `onResolve` 自己用 `withBusy` 包住（见 `actionKey` 的用法）。
    var waitsForUser = action === 'confirm' || action === 'resolve'
    button.addEventListener('click', function () {
      if (waitsForUser) {
        // 把按钮本身传下去：备注条收起后焦点要还给它（见 `restoreFocus`）。
        void handler(bug, button)
        return
      }
      void withBusy(key, function () {
        return handler(bug)
      })
    })
    return button
  }

  // ------------------------------------------------------------------ Bug 详情弹层

  var modal = {
    root: null,
    title: null,
    body: null,
    closeButton: null,
    dialog: null,
    lastFocus: null,
    requestToken: 0,
    previousAppInert: null,
  }

  /**
   * 详情弹层：不跳页、不 alert，全部用 `textContent` / `createElement` 渲染。
   *
   * 用自建节点而不是 `<dialog>`：`showModal()` 在老内核里没有，而面板是嵌在宿主
   * iframe 里的，宁可用一层普通的 overlay，行为各处一致。
   */
  function buildModal() {
    if (modal.root !== null && document.body.contains(modal.root)) return

    modal.title = el('h3', { id: 'zentao-detail-title', class: 'modal-title', text: 'Bug 详情' })
    modal.closeButton = el('button', {
      type: 'button',
      class: 'modal-close',
      text: '✕',
      title: '关闭（Esc）',
      'aria-label': '关闭 Bug 详情（Esc）',
    })
    modal.closeButton.addEventListener('click', closeBugDialog)
    var dialog = el('div', {
      class: 'modal-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'zentao-detail-title',
      tabindex: '-1',
    }, [
      el('div', { class: 'modal-head' }, [modal.title, el('div', { class: 'spacer' }), modal.closeButton]),
      // 正文各自成滚动区：长重现步骤与图片网格都在这里面滚，标题栏保持可见。
      modal.body = el('div', { class: 'modal-body' }),
    ])
    modal.dialog = dialog
    var root = el('div', { class: 'modal-root', hidden: true }, [dialog])
    // 点遮罩空白处关闭：只有点在遮罩**自己**身上才算，点进弹层内部不关。
    root.addEventListener('click', function (event) {
      if (event.target === root) closeBugDialog()
    })
    document.body.append(root)
    modal.root = root
  }

  /** 弹层打开时隔离背景，并把 Tab 限定在当前弹层内。 */
  function onModalKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeBugDialog()
      return
    }
    if (event.key !== 'Tab' || modal.dialog === null) return
    var focusable = Array.from(modal.dialog.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'))
      .filter(function (node) { return !node.hidden && node.getClientRects().length > 0 })
    if (focusable.length === 0) {
      event.preventDefault()
      modal.dialog.focus()
      return
    }
    var first = focusable[0]
    var last = focusable[focusable.length - 1]
    if (event.shiftKey && (document.activeElement === first || !modal.dialog.contains(document.activeElement))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (document.activeElement === last || !modal.dialog.contains(document.activeElement))) {
      event.preventDefault()
      first.focus()
    }
  }

  function openBugDialog(bugId) {
    buildModal()
    if (modal.root.hidden === true) {
      modal.lastFocus = document.activeElement
      var app = document.getElementById('app')
      if (app !== null) {
        modal.previousAppInert = app.inert
        app.inert = true
      }
    }
    modal.root.hidden = false
    document.addEventListener('keydown', onModalKeydown)
    renderDialogLoading(bugId)
    // 焦点给关闭按钮：键盘用户一进来就能 Esc 或回车退出。
    if (modal.closeButton !== null) modal.closeButton.focus()
  }

  function closeBugDialog() {
    if (modal.root === null || modal.root.hidden === true) return
    ++modal.requestToken
    modal.root.hidden = true
    document.removeEventListener('keydown', onModalKeydown)
    var app = document.getElementById('app')
    if (app !== null && modal.previousAppInert !== null) app.inert = modal.previousAppInert
    modal.previousAppInert = null
    // 清掉正文里的 `<img>`：图片请求会继续把带宽吃掉，而且下次打开本来就该重新取。
    if (modal.body !== null) clear(modal.body)
    if (modal.lastFocus !== null && typeof modal.lastFocus.focus === 'function') modal.lastFocus.focus()
    modal.lastFocus = null
  }

  function renderDialogLoading(bugId) {
    if (modal.body === null) return
    if (modal.title !== null) modal.title.textContent = 'Bug #' + asText(bugId)
    clear(modal.body)
    modal.body.append(text('p', 'empty', '正在从禅道读取 Bug #' + asText(bugId) + ' 的详情…'))
  }

  /** 详情读取失败：错误写在弹层里（可关闭的提示），同时进日志区。不让用户只看到一个空白框。 */
  function renderDialogFailure(bugId, error) {
    if (modal.body === null) return
    if (modal.title !== null) modal.title.textContent = 'Bug #' + asText(bugId) + '（读取失败）'
    clear(modal.body)
    var banner = el('p', { class: 'notice notice-error' }, [
      text('span', null, '读取详情失败：' + (asText(error?.message) || '未给出原因')),
    ])
    var retry = el('button', { type: 'button', class: 'btn btn-small', text: '重试' })
    retry.addEventListener('click', function () {
      void withBusy(actionKey('detail', { id: bugId }), function () {
        return onDetail({ id: bugId })
      })
    })
    banner.append(retry)
    modal.body.append(banner)
    var code = typeof error?.code === 'string' ? error.code : ''
    var hint = typeof error?.hint === 'string' && error.hint !== '' ? error.hint : HINTS[code] ?? null
    if (hint !== null) modal.body.append(text('p', 'hint', '→ ' + hint))
    modal.body.append(text('p', 'hint', '也可以点标题右侧的「禅道」链接，到禅道页面上看这条 Bug。'))
  }

  /** 「字段名 + 值」一行；值为空时统一显示 `（禅道未填写）`，不留空白让人猜。 */
  function fieldRow(label, value) {
    var shown = asText(value)
    var node = el('div', { class: 'field-row' })
    node.append(text('span', 'field-name', label))
    if (shown === '') node.append(text('span', 'field-value-muted', '（禅道未填写）'))
    else node.append(text('span', 'field-value', shown))
    return node
  }

  function sectionOf(title, body) {
    var section = el('section', { class: 'detail-section' })
    section.append(text('h4', 'detail-title', title))
    section.append(body)
    return section
  }

  /** 长文本块（重现步骤 / 期望结果）：`white-space: pre-wrap` 保留换行。 */
  function blockOf(title, value, emptyNote) {
    var shown = asText(value)
    if (shown === '') return sectionOf(title, text('p', 'empty', emptyNote))
    return sectionOf(title, text('pre', 'detail-pre', shown))
  }

  /**
   * 图片网格。
   *
   * 站内图片必须走 `./api/attachment` 代理：禅道图片要登录态，而 Token 只活在插件
   * 服务端，浏览器直接取必然破图。代理需要令牌，所以这里把面板自己的令牌一并拼上
   * （面板地址里有就带上，没有就只发 url）。
   */
  function imageSectionOf(bug) {
    var images = Array.isArray(bug.images) ? bug.images : []
    var total = Number(bug.imagesTotal)
    var section = el('section', { class: 'detail-section' })
    section.append(text('h4', 'detail-title', '图片' + (Number.isFinite(total) && total > images.length ? '（共 ' + total + ' 张，这里显示前 ' + images.length + ' 张）' : '')))

    if (images.length === 0) {
      section.append(text('p', 'empty', '这条 Bug 的重现步骤里没有图片。'))
      return section
    }

    var grid = el('div', { class: 'image-grid' })
    images.forEach(function (image, index) {
      var kind = image !== null && typeof image === 'object' ? asText(image.kind) : ''
      var alt = image !== null && typeof image === 'object' ? asText(image.alt) : ''
      var remoteUrl = kind === 'remote' ? asText(image.url) : ''
      var label = alt !== '' ? alt : '图片 ' + String(index + 1)
      var cell = el('figure', { class: 'image-cell' })
      var failureNote = null

      // 两段式取图：**先让浏览器直连原图**（它可能带着禅道的登录 cookie，那是服务端拿不到的），
      // 失败再退到插件代理（代理带着 API Token）。两条路都试过才说打不开。
      var sources = []
      if (kind === 'data') {
        var inline = dataImageUrl(image)
        if (inline !== '') sources.push(inline)
      } else if (kind === 'remote' && remoteUrl !== '') {
        sources.push(remoteUrl)
        var proxied = proxyImageUrl(remoteUrl)
        if (proxied !== '') sources.push(proxied)
      }

      if (sources.length === 0) {
        cell.append(text('div', 'image-error', '这张图没法显示：禅道给的不是可用的图片数据。'))
      } else {
        var img = el('img', { class: 'bug-image', alt: label, loading: 'lazy' })
        var stage = 0
        img.addEventListener('load', function () {
          cell.dataset.imageError = ''
          if (failureNote !== null) failureNote.remove()
          failureNote = null
        })
        img.addEventListener('error', function () {
          if (stage + 1 < sources.length) {
            stage += 1
            img.setAttribute('src', sources[stage])
            return
          }
          // `img` 自身留在 DOM 里（不 replaceChildren），否则 error 会反复触发。
          img.removeAttribute('src')
          if (cell.dataset.imageError === '1') return
          cell.dataset.imageError = '1'
          failureNote = renderImageFailure(cell, sources, remoteUrl)
        })
        img.setAttribute('src', sources[0])

        // 点图片 = 在新窗口打开**原图**：代理地址只对本机面板有效，用户要看的是禅道那一张。
        cell.append(el('a', {
          class: 'image-link',
          href: remoteUrl !== '' ? remoteUrl : sources[0],
          target: '_blank',
          rel: 'noreferrer noopener',
          // 面板里图是缩过的；要看清细节就点开原图 —— 说明写在 title 上，不占版面。
          title: remoteUrl !== '' ? '在新窗口打开原图' : label,
        }, [img]))
      }

      // 图注只在**真有说明文字**时才显示。
      var caption = meaningfulImageAlt(alt)
      if (caption !== '') cell.append(text('figcaption', 'image-caption', caption))
      grid.append(cell)
    })
    section.append(grid)

    if (bug.imagesTruncated === true) {
      section.append(text('p', 'hint', '步骤里还有更多图片没列出来（一次最多显示 ' + images.length + ' 张）；文案里带的是前面这几张的地址。'))
    }
    return section
  }

  /** `data:<mediaType>;base64,<base64>`：内嵌图片不用请求，直接就是地址。 */
  function dataImageUrl(image) {
    var mediaType = asText(image?.mediaType)
    var base64 = asText(image?.base64)
    if (mediaType === '' || base64 === '') return ''
    return 'data:' + mediaType + ';base64,' + base64
  }

  /**
   * 图注只在**真有说明文字**时才值得显示。
   *
   * 禅道没填 alt 时，后端会拿地址末段顶上（`index.php?m=file&f=read&t=png&fileID=955`
   * 这种），显示出来既不是说明、又把图片挤小 —— 直接不显示，图片本身就是内容。
   */
  function meaningfulImageAlt(alt) {
    var shown = asText(alt).trim()
    if (shown === '') return ''
    if (/^(https?:)?\/\//i.test(shown)) return '' // 整条地址
    if (/[?&=]/.test(shown)) return '' // 带查询串 = 是地址不是说明
    if (/\.(php|html?|png|jpe?g|gif|webp|bmp|svg)$/i.test(shown)) return '' // 文件名
    return shown
  }

  /** 站内图片 → 代理地址；`url` 必须原样 encode，令牌可选（见 AUTH_TOKEN 的说明）。 */
  function proxyImageUrl(remoteUrl) {
    if (remoteUrl === '') return ''
    var path = './api/attachment?url=' + encodeURIComponent(remoteUrl)
    if (AUTH_TOKEN !== '') path += '&token=' + encodeURIComponent(AUTH_TOKEN)
    return path
  }

  /**
   * 图片两条路都失败时的说明：**把服务端给的原因原样显示出来**，别让用户对着「打不开」猜。
   *
   * `sources` 是尝试过的地址（直连原图 → 插件代理）。最后一个是代理地址时，
   * 再请求一次它拿 JSON 错误（那一次请求本身就是诊断），把 `message` 抄给用户。
   */
  function renderImageFailure(cell, sources, remoteUrl) {
    var note = el('div', { class: 'image-error' })
    note.append(text('p', null, '这张图在面板里打不开（直连禅道与插件代理都试过了）。'))
    var reason = text('p', 'image-reason', '')
    note.append(reason)

    if (remoteUrl !== '') {
      note.append(el('a', {
        class: 'btn btn-small',
        href: remoteUrl,
        target: '_blank',
        rel: 'noreferrer noopener',
        text: '在新窗口打开原图',
      }))
    }
    cell.append(note)

    var last = sources.length === 0 ? '' : sources[sources.length - 1]
    if (last === '' || last === remoteUrl) {
      // 直连就是最后一站：浏览器自己也没拿到图，通常是没登录禅道或网络不通。
      reason.textContent = '浏览器直连也拿不到：确认你在浏览器里登录过这个禅道站点。'
      return note
    }

    reason.textContent = '正在向插件代理询问原因…'
    void fetch(last, { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(function (response) { return response.text() })
      .then(function (payloadText) {
        var parsed = null
        try { parsed = JSON.parse(payloadText) } catch (error) { parsed = null }
        var message = parsed !== null && parsed.error !== null && typeof parsed.error === 'object'
          ? asText(parsed.error.message)
          : ''
        var hint = parsed !== null && parsed.error !== null && typeof parsed.error === 'object'
          ? asText(parsed.error.hint)
          : ''
        if (message !== '') reason.textContent = '插件代理：' + message + (hint !== '' ? '（' + hint + '）' : '')
        else reason.textContent = '插件代理返回了非 JSON 内容（多半是禅道的登录页）：服务端没有你的浏览器登录态。'
      })
      .catch(function () {
        reason.textContent = '连插件代理都没请求通：看 DSH 服务端日志。'
      })
    return note
  }

  function renderBugDialog(bug, promptPreview) {
    if (modal.body === null) return
    if (modal.title !== null) {
      modal.title.textContent = 'Bug #' + asText(bug.id) + ' · ' + (asText(bug.title) || '（没有标题）')
    }
    clear(modal.body)
    var body = modal.body

    if (asText(bug.url) !== '') {
      var head = el('p', { class: 'detail-links' })
      head.append(el('a', { href: asText(bug.url), target: '_blank', rel: 'noreferrer noopener', text: asText(bug.url) }))
      body.append(head)
    }

    var fields = el('div', { class: 'detail-fields' })
    fields.append(fieldRow('状态', asText(bug.statusLabel) || asText(bug.status)))
    fields.append(fieldRow('严重程度', asText(bug.severityLabel) || asText(bug.severity)))
    fields.append(fieldRow('优先级', asText(bug.priLabel) || asText(bug.pri)))
    fields.append(fieldRow('类型', asText(bug.typeLabel) || asText(bug.type)))
    fields.append(fieldRow('指派给', asText(bug.assignedTo)))
    fields.append(fieldRow('创建者', asText(bug.openedBy)))
    fields.append(fieldRow('创建时间', asText(bug.openedDate)))
    fields.append(fieldRow('影响版本', asText(bug.openedBuild)))
    fields.append(fieldRow('操作系统', asText(bug.os)))
    fields.append(fieldRow('浏览器', asText(bug.browser)))
    fields.append(fieldRow('最后修改', asText(bug.lastEditedDate)))
    fields.append(fieldRow('所属', asText(bug.projectName) || asText(bug.executionName) || asText(bug.productName)))
    body.append(fields)

    // 重现步骤与期望结果都可能是空的：空的时候说「禅道未填写」，而不是显示一个空框。
    body.append(blockOf('重现步骤', bug.steps, '禅道没填写重现步骤。'))
    body.append(blockOf('期望结果', bug.expect, '禅道未填写'))

    body.append(imageSectionOf(bug))

    var preview = asText(promptPreview)
    if (preview !== '') body.append(sectionOf('将要填进输入框的文案', text('pre', 'detail-pre', preview)))
  }

  /** 点标题/详情按钮：先开弹层再请求，用户立刻有反馈（慢的是禅道，不是这个面板）。 */
  async function onDetail(bug) {
    var token = ++modal.requestToken
    openBugDialog(bug.id)
    try {
      var value = await api('./api/bugs/' + encodeURIComponent(bug.id))
      if (token !== modal.requestToken || modal.root.hidden === true) return
      renderBugDialog(value.bug, value.promptPreview)
    } catch (error) {
      if (token !== modal.requestToken || modal.root.hidden === true) return
      renderDialogFailure(bug.id, error)
      failLog('读取 Bug #' + asText(bug.id) + ' 详情失败', error)
    }
  }

  // ------------------------------------------------------------------ 配置 / 登录

  function readConfigInputs() {
    return {
      site: document.getElementById('z-site').value.trim(),
      account: document.getElementById('z-account').value.trim(),
      password: ui.passwordInput === null ? '' : ui.passwordInput.value,
    }
  }

  async function onSaveConfig() {
    var input = readConfigInputs()
    // 只发用户真的动过的字段：空串在 router 里等于「不改这个字段」，但显式发空也没意义。
    var body = {}
    if (input.site !== '') body.site = input.site
    if (input.account !== '') body.account = input.account
    if (input.password !== '') body.password = input.password

    if (Object.keys(body).length === 0) {
      log('warn', '没有要保存的内容：站点、账号、密码都是空的。', { hint: '至少填一项再点「保存」。' })
      return
    }

    await withBusy('config-save', async function () {
      try {
        var value = await api('./api/config', { method: 'POST', body: body })
        state.site = asText(value.site)
        state.account = asText(value.account)
        state.password = normalizePassword(value.password)
        // 密码保存成功后立刻清空输入框：它不该以明文留在 DOM 里被后续脚本或截图带走。
        if (ui.passwordInput !== null) ui.passwordInput.value = ''
        log('ok', '配置已保存：站点 ' + (state.site === '' ? '（未配置）' : state.site)
          + '，账号 ' + (state.account === '' ? '（未配置）' : state.account)
          + '，密码' + (state.password.stored === true ? '已存入凭据服务' : '未保存') + '。')
        syncConfigArea()
      } catch (error) {
        failLog('保存配置失败', error)
      }
    })
  }

  async function onClearPassword() {
    await withBusy('config-clear', async function () {
      try {
        var value = await api('./api/config', { method: 'POST', body: { clearPassword: true } })
        state.password = normalizePassword(value.password)
        if (ui.passwordInput !== null) ui.passwordInput.value = ''
        log('ok', '已清除插件数据目录里的密码。', { hint: '之后要么重新填密码，要么用环境变量提供。' })
        syncConfigArea()
      } catch (error) {
        failLog('清除密码失败', error)
      }
    })
  }

  function normalizePassword(raw) {
    var value = raw !== null && typeof raw === 'object' ? raw : {}
    return {
      stored: value.stored === true,
      source: asText(value.source) || 'none',
      writable: value.writable !== false,
      note: asText(value.note),
    }
  }

  async function onLogin() {
    var input = readConfigInputs()
    var body = {}
    if (input.site !== '') body.site = input.site
    if (input.account !== '') body.account = input.account
    if (input.password !== '') body.password = input.password

    await withBusy('login', async function () {
      try {
        var value = await api('./api/login', { method: 'POST', body: body })
        state.site = asText(value.site)
        state.account = asText(value.account)
        state.loggedIn = value.loggedIn === true
        if (ui.passwordInput !== null) ui.passwordInput.value = ''
        log('ok', '登录成功：' + state.site + ' / ' + state.account)
        // 登录成功就把「用户意图」清掉：让默认口径（已登录 = 收起）生效，
        // 这样哪怕之前因为登录失败被展开过，这一次也能自动收成一行摘要。
        state.configCollapsed = null
        syncConfigArea()
        await refreshAll('登录')
      } catch (error) {
        state.loggedIn = false
        // 手动登录失败 = 用户现在就要处理：把配置卡片展开，别让它缩成一行摘要。
        expandConfigCard()
        syncConfigArea()
        failLog('登录失败', error)
      }
    })
  }

  async function onLogout() {
    await withBusy('logout', async function () {
      try {
        await api('./api/logout', { method: 'POST', body: {} })
        state.loggedIn = false
        // 退出后要把配置卡片摊开：用户接下来多半是要改账号或密码。
        state.configCollapsed = null
        state.projects = []
        state.executions = []
        state.bugs = []
        state.scanned = null
        log('ok', '已退出登录。')
        syncConfigArea()
        renderScopeOptions()
        renderBugs()
      } catch (error) {
        failLog('退出登录失败', error)
      }
    })
  }

  // ------------------------------------------------------------------ 加载

  async function loadState(options) {
    var more = options ?? {}
    var value = await api('./api/state')
    state.version = asText(value.version)
    state.site = asText(value.site)
    state.account = asText(value.account)
    state.loggedIn = value.loggedIn === true
    // 登录了但网页入口不认我们 = Bug 截图过不了插件代理。这是「图裂」的根因，
    // 提前说一句，别让用户点开详情才发现，也别让他去猜是不是网络问题。
    state.webSession = value.webSession === true
    state.webSessionError = asText(value.webSessionError)
    state.password = normalizePassword(value.password)
    state.initialized = true

    // 筛选选项与默认值都由服务端下发：面板不自己写死状态列表，免得两边漂移。
    var bugFilter = value.bugFilter !== null && typeof value.bugFilter === 'object' ? value.bugFilter : {}
    var statuses = Array.isArray(bugFilter.statuses) ? bugFilter.statuses : []
    state.statusOptions = statuses
      .filter(function (item) {
        return item !== null && typeof item === 'object' && asText(item.value) !== ''
      })
      .map(function (item) {
        return { value: asText(item.value), label: asText(item.label) }
      })
    state.filterDefaults = {
      status: asText(bugFilter.defaultStatus) || 'active',
      // 服务端给的默认指派人就是当前登录的禅道账号；读不到就退回 `state.account`。
      assignedTo: asText(bugFilter.defaultAssignedTo) || state.account,
    }

    // 页面内状态优先（用户刚切过的选择与筛选），首次加载才用服务端记住的值当初始值。
    if (more.useServerSelection === true) {
      var selection = value.selection !== null && typeof value.selection === 'object' ? value.selection : {}
      var projectId = asId(selection.projectId)
      var executionId = asId(selection.executionId)
      state.projectId = projectId
      state.projectName = asText(selection.projectName)
      state.executionId = projectId === null ? null : executionId
      state.executionName = projectId === null ? '' : asText(selection.executionName)
      state.filter.status = state.filterDefaults.status
      state.filter.assignedTo = state.filterDefaults.assignedTo
      state.filter.keyword = ''
    }
  }

  /**
   * 把当前登录账号同步成筛选默认值（登录态变化时调用）。
   *
   * 默认「自己 + 未解决」里的「自己」= 当前登录的禅道账号，所以换了账号默认值就得跟着换；
   * 但只在用户没有主动改过指派人（`filterDirty`）时改，免得把一句「留空 = 不限」的手动选择抹掉。
   */
  function syncFilterDefaults() {
    if (state.filterDirty === true) return
    state.filter.assignedTo = state.filterDefaults.assignedTo
  }

  async function loadProjects() {
    var value = await api('./api/projects')
    state.projects = Array.isArray(value.items) ? value.items : []
    if (state.projectId !== null) {
      var found = state.projects.filter(function (project) {
        return Number(project.id) === state.projectId
      })[0]
      if (found !== undefined) state.projectName = asText(found.name)
    }
  }

  async function loadExecutions() {
    var projectId = state.projectId
    var token = ++state.executionLoadToken
    if (projectId === null) {
      state.executions = []
      state.loadingExecutions = false
      return
    }
    state.loadingExecutions = true
    if (ui.executionSelect !== null) ui.executionSelect.disabled = true
    try {
      var value = await api('./api/projects/' + projectId + '/executions')
      // 项目切换后的旧响应（或旧报错）不能污染新项目的选项。
      if (token !== state.executionLoadToken || projectId !== state.projectId) return
      state.executions = Array.isArray(value.items) ? value.items : []
      if (state.executionId !== null) {
        var found = state.executions.filter(function (execution) {
          return Number(execution.id) === state.executionId
        })[0]
        if (found !== undefined) state.executionName = asText(found.name)
      }
    } finally {
      if (token === state.executionLoadToken && projectId === state.projectId) {
        state.loadingExecutions = false
        renderScopeOptions()
      }
    }
  }

  /**
   * 认一认「当前会话」。地址里没有 `session` 时不发请求（后端也只会回 found: false）。
   *
   * 结果只落在 `state.session` 上：面板不画会话卡片，它决定「填入」按钮的可用性与提示
   * （`syncListButtons`），出问题时由 `noteSessionProblem` 往日志里写一句。
   */
  async function loadSession(interactive) {
    if (SESSION_ID === '') {
      state.session = null
      noteSessionProblem()
      syncListButtons()
      return
    }
    try {
      var value = await api('./api/session?sessionId=' + encodeURIComponent(SESSION_ID))
      state.session = {
        available: value.available === true,
        found: value.found === true,
        sessionId: asText(value.sessionId) || SESSION_ID,
        title: asText(value.title),
        cwd: asText(value.cwd),
        running: value.running === true,
        error: asText(value.error),
      }
      if (interactive === true && state.session.found) {
        log('info', '当前会话：' + sessionLabel() + (state.session.cwd === '' ? '' : '（' + state.session.cwd + '）'))
      }
    } catch (error) {
      // 读不到就当「查不了」，绝不当成「没有会话」——否则会把一次网络抖动说成会话被删。
      state.session = {
        available: false,
        found: false,
        sessionId: SESSION_ID,
        title: '',
        cwd: '',
        running: false,
        error: asText(error?.message),
      }
      failLog('读取当前会话失败', error)
    }
    noteSessionProblem()
    syncListButtons()
  }

  async function loadBugs() {
    var target = currentScope()
    if (target === null) {
      ++state.loadToken
      state.loadingBugs = false
      state.bugs = []
      state.scanned = null
      renderBugs()
      renderScopeOptions()
      return
    }
    var token = ++state.loadToken
    state.loadingBugs = true
    ui.bugStatus.hidden = false
    ui.bugStatus.textContent = '正在更新列表…旧结果仅供参考'
    syncOverview()
    try {
      var scope = bugsScopeOf(target)
      var query = new URLSearchParams()
      // 注意这里是复数（`projects` / `executions`）：这个 scope 直接进禅道客户端，见文件头。
      query.set('scope', scope.scope)
      query.set('scopeId', String(scope.scopeId))
      query.set('status', state.filter.status)
      // `assignedTo` 不管空不空都显式发：缺省在服务端等于「当前账号」，而面板上「留空」是「不限」。
      query.set('assignedTo', state.filter.assignedTo)
      if (state.filter.keyword !== '') query.set('keyword', state.filter.keyword)
      query.set('page', String(state.pager.page))
      var value = await api('./api/bugs?' + query.toString())
      if (token !== state.loadToken) return // 晚到的旧响应：新的那次请求已经接管了表格
      state.loadingBugs = false
      state.bugs = Array.isArray(value.items) ? value.items : []
      state.scanned = value.scanned !== null && typeof value.scanned === 'object' ? value.scanned : null
      state.pager = pagerOf(value, state.pager.page)
      renderBugs()
      renderScopeOptions()
    } catch (error) {
      if (token !== state.loadToken) return
      state.loadingBugs = false
      state.bugs = []
      state.scanned = null
      renderBugs()
      renderScopeOptions()
      setTableStatus('列表更新失败，请点「刷新」重试；原因详见操作日志。')
      failLog('加载 Bug 列表失败', error)
    }
  }

  /**
   * 分页器归一化。
   *
   * `GET ./api/bugs` 直接给 `{ total, page, pageSize }`（不是禅道那种 `pager`），
   * 所以这里只按这个形状算；缺字段就退化成「单页、没有下一页」——
   * 猜错只是不显示翻页，不会显示错页数。
   */
  function pagerOf(value, fallbackPage) {
    var raw = value !== null && typeof value === 'object' ? value : {}
    var total = Number(raw.total)
    if (!Number.isFinite(total) || total < 0) total = null
    var size = Number(raw.pageSize)
    if (!Number.isFinite(size) || size <= 0) size = BOOT.pageSize
    var current = Number(raw.page)
    if (!Number.isFinite(current) || current <= 0) current = fallbackPage
    var totalPages = total === null ? null : Math.max(1, Math.ceil(total / size))
    var hasNext = totalPages === null ? false : current < totalPages
    return { total: total, page: current, pageSize: size, totalPages: totalPages, hasNext: hasNext }
  }

  /** 全量刷新：状态 → 会话 → 项目 → 执行 → Bug。登录成功和首次进入都走这里。 */
  async function refreshAll(reason) {
    try {
      await loadState(reason === '首次加载' ? { useServerSelection: true } : undefined)
      // 登录态可能刚变过（刚登录 / 刚退出）：默认指派人跟着当前账号走。
      syncFilterDefaults()
      syncConfigArea()
      renderStatusOptions()
      syncFilterInputs()
    } catch (error) {
      failLog('读取插件状态失败', error)
      return
    }

    // 会话与禅道登录态无关：没登录也要先确认会话，否则「填入」按钮的禁用原因说不清楚。
    await loadSession(false)

    if (!state.loggedIn) {
      renderScopeOptions()
      renderBugs()
      log('warn', '还没登录禅道，登录后才会加载项目与 Bug。')
      return
    }

    try {
      await loadProjects()
      if (state.projectId !== null) {
        await loadExecutions()
      } else {
        state.executions = []
      }
    } catch (error) {
      failLog('加载项目/执行失败', error)
    }
    renderScopeOptions()
    await loadBugs()
  }

  // ------------------------------------------------------------------ 筛选动作

  /** 「查询」：把当前控件值变成生效条件，回到第一页再查。 */
  function onQuery() {
    state.filter = readFilterInputs()
    state.filterDirty = true
    state.pager.page = 1
    syncFilterInputs()
    void loadBugs()
  }

  /** 「重置」：回到默认（未解决 + 当前账号 + 空关键字），别让用户自己回忆默认值是什么。 */
  function onResetFilter() {
    state.filter = {
      status: state.filterDefaults.status,
      assignedTo: state.filterDefaults.assignedTo,
      keyword: '',
    }
    // 重置 = 回到「默认」，所以取消「用户改过」的标记：之后换账号默认值仍会自动跟上。
    state.filterDirty = false
    state.pager.page = 1
    syncFilterInputs()
    log('info', '筛选已重置为默认：' + filterSummary() + '。')
    void loadBugs()
  }

  async function onProjectChange(rawValue) {
    var projectId = asId(rawValue)
    ++state.executionLoadToken
    ++state.loadToken
    state.loadingExecutions = projectId !== null
    state.projectId = projectId
    state.projectName = ''
    // 项目换了，执行一定也得换：留着上一条项目的执行会查出莫名其妙的 Bug。
    state.executionId = null
    state.executionName = ''
    state.executions = []
    state.pager.page = 1

    if (projectId !== null) {
      var found = state.projects.filter(function (project) {
        return Number(project.id) === projectId
      })[0]
      if (found !== undefined) state.projectName = asText(found.name)
    } else {
      state.bugs = []
      state.scanned = null
    }

    renderScopeOptions()
    if (projectId === null) {
      renderBugs()
      return
    }
    try {
      await loadExecutions()
    } catch (error) {
      failLog('加载执行列表失败', error)
    }
    renderScopeOptions()
    // 切换范围后按**当前筛选条件**重查（`state.filter` 没动过）。
    await loadBugs()
  }

  async function onExecutionChange(rawValue) {
    var executionId = asId(rawValue)
    state.executionId = executionId
    state.executionName = ''
    state.pager.page = 1
    if (executionId !== null) {
      var found = state.executions.filter(function (execution) {
        return Number(execution.id) === executionId
      })[0]
      if (found !== undefined) state.executionName = asText(found.name)
    }
    renderScopeOptions()
    await loadBugs()
  }

  // ------------------------------------------------------------------ Bug 动作

  /**
   * 「确认 / 完成」要收一句备注 —— 但**不用**浏览器弹窗。
   *
   * `window.prompt()` 在 DSH 桌面版（Electron）里没有实现：调用要么抛错、要么直接返回 null，
   * 于是这两个按钮在桌面版上等于「点了没反应」。所以改成面板内联的备注条：
   * 点哪一行的动作，就在列表上方出现一条「确认 Bug #101：[备注] [提交确认] [取消]」，
   * 全程不开任何浏览器窗口，网页版与桌面版行为一致。
   */
  var pendingComment = { settle: null, idle: true, trigger: null, title: '' }

  /**
   * 请用户补一句备注；返回 Promise：备注文本 / `null`（取消，取消不是失败）。
   *
   * 同一时刻只保留一个待办动作：点第二个动作时，前一个按「取消」结束 ——
   * 它的 Promise 立刻以 `null` 收尾，不会留下永远等下去的 `await`。
   */
  function requestComment(options) {
    var more = options ?? {}
    return new Promise(function (resolve) {
      if (ui.actionBar === null) {
        resolve(null)
        return
      }
      // 换一条 Bug 操作时，前一个待办动作会被静默取消 —— 说一句，别让用户以为刚才那条已经提交了。
      if (!pendingComment.idle && asText(pendingComment.title) !== asText(more.title)) {
        log('warn', '已切换到「' + asText(more.title) + '」，上一个待办动作（'
          + asText(pendingComment.title) + '）已取消，没有提交。')
      }
      cancelPendingComment()
      pendingComment.settle = resolve
      pendingComment.idle = false
      pendingComment.title = asText(more.title)
      // 记下触发按钮：取消 / 提交后焦点要还回去，否则键盘用户会掉到页面开头。
      pendingComment.trigger = more.trigger ?? null
      if (ui.actionTitle !== null) ui.actionTitle.textContent = asText(more.title)
      if (ui.actionMeta !== null) {
        // 写操作要说清「对哪一条、会变成什么」：只给一个编号，用户不敢点。
        var meta = asText(more.meta)
        ui.actionMeta.textContent = meta
        ui.actionMeta.hidden = meta === ''
      }
      if (ui.actionNote !== null) {
        ui.actionNote.value = ''
        ui.actionNote.placeholder = asText(more.placeholder)
      }
      if (ui.actionSubmit !== null) ui.actionSubmit.textContent = asText(more.submitText) || '提交'
      ui.actionBar.hidden = false
      flash(ui.actionBar)
      if (ui.actionNote !== null && typeof ui.actionNote.focus === 'function') ui.actionNote.focus()
    })
  }

  /** 提交按钮 / Ctrl+Enter：备注可以为空（空串表示「不带备注继续」）。 */
  function submitComment() {
    settleComment(ui.actionNote === null ? '' : asText(ui.actionNote.value).trim())
  }

  /** 结束待办动作：`value` 是备注（可空串），`null` 表示取消。 */
  function settleComment(value) {
    if (pendingComment.idle) return
    var settle = pendingComment.settle
    var trigger = pendingComment.trigger
    pendingComment.settle = null
    pendingComment.trigger = null
    pendingComment.idle = true
    if (ui.actionBar !== null) ui.actionBar.hidden = true
    if (ui.actionMeta !== null) {
      ui.actionMeta.textContent = ''
      ui.actionMeta.hidden = true
    }
    restoreFocus(trigger)
    if (settle !== null) settle(value)
  }

  /**
   * 把焦点还给「点下去的那个按钮」。
   *
   * 列表刷新会把那一行整个换掉（`renderBugs` 先 `cancelPendingComment`），所以按钮可能已经
   * 不在文档里 —— 那时候退到 Bug 列表卡片本身，键盘用户至少还落在原来的区域，
   * 而不是被弹回面板顶部。
   */
  function restoreFocus(node) {
    if (node !== null && node.isConnected && typeof node.focus === 'function' && node.disabled !== true) {
      node.focus()
      return
    }
    if (ui.bugCard !== null && typeof ui.bugCard.focus === 'function') {
      ui.bugCard.setAttribute('tabindex', '-1')
      ui.bugCard.focus()
    }
  }

  /** 列表要重建时把待办动作当取消处理：那一行马上就没了，留着只会让 `await` 永远等下去。 */
  function cancelPendingComment() {
    if (!pendingComment.idle) settleComment(null)
  }

  /**
   * 投递前的本地闸门：没确认到会话就一个字节都不发（后端也会拒，但没必要白跑一趟）。
   *
   * 说明只进日志：面板上没有会话卡片，`flash(ui.bugCard)` 把注意力引到那排按钮上就够了。
   */
  function guardDispatch() {
    if (SESSION_ID === '') {
      log('error', '没有识别到当前会话，请从会话里打开这个面板。', { hint: HINTS['no-session'] })
      flash(ui.bugCard)
      return false
    }
    var current = state.session
    // `null` = 还没读到结果：此时「不知道会话在不在」，宁可先填不了，也不猜一个目标。
    if (current === null) {
      log('warn', '还没确认到当前会话，稍等一下再点「填入输入框」。')
      flash(ui.bugCard)
      return false
    }
    if (current.available !== true) {
      log('error', 'DSH 会话服务不可用，没法确认输入框在哪个会话里。', {
        hint: asText(current.error) || HINTS['session-unavailable'],
      })
      flash(ui.bugCard)
      return false
    }
    if (current.found !== true) {
      log('error', '当前会话已经不存在了，刷新页面重开面板。', { hint: HINTS['session-not-found'] })
      flash(ui.bugCard)
      return false
    }
    return true
  }

  /**
   * 把 Bug 的文案填进**当前会话的输入框**（不发送）。
   *
   * 链路：面板 → `postMessage` → 客户端半边 → `inputActions.setDraft/insertText`。
   * 面板碰不到输入框（那是外壳的 React 状态），所以只能这样请求。
   *
   * 为什么必须等回执：填失败（草稿刚变过、面板不在会话里）要让用户知道，
   * 否则他会以为内容已经在那里了。4 秒没回执就报「外壳没回应」。
   */
  function fillSessionInput(text) {
    return new Promise(function (resolve) {
      if (globalThis.parent === null || globalThis.parent === globalThis) {
        resolve({ ok: false, mode: '', reason: '这个页面不在 DSH 外壳里，没有可填的输入框' })
        return
      }
      var requestId = 'fill-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      var settled = false
      var timer = globalThis.setTimeout(function () {
        finish({ ok: false, mode: '', reason: '外壳没有回应（面板可能不在会话里）' })
      }, 4000)

      function onMessage(event) {
        if (event === null || typeof event !== 'object') return
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin) return
        var data = event.data
        if (data === null || typeof data !== 'object') return
        if (data.channel !== BRIDGE_CHANNEL || data.type !== 'fill-input-result') return
        if (data.requestId !== requestId || data.sessionId !== SESSION_ID) return
        finish({ ok: data.ok === true, mode: asText(data.mode), reason: asText(data.reason) })
      }

      function finish(result) {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        globalThis.removeEventListener('message', onMessage)
        resolve(result)
      }

      globalThis.addEventListener('message', onMessage)
      try {
        // 桌面 custom scheme 的 origin 可能是 'null'，它不能作为 targetOrigin。
        // 只给 parent 发；回执仍须同时通过 parent、origin、请求和会话四项校验。
        globalThis.parent.postMessage({
          channel: BRIDGE_CHANNEL,
          type: 'fill-input',
          requestId: requestId,
          sessionId: SESSION_ID,
          text: text,
        }, globalThis.location.origin === 'null' ? '*' : globalThis.location.origin)
      } catch (error) {
        finish({ ok: false, mode: '', reason: asText(error?.message) || '外壳没有回应（面板可能不在会话里）' })
      }
    })
  }

  async function onDispatch(bug) {
    if (!guardDispatch()) return

    await withBusy('fill:' + asText(bug.id), async function () {
      try {
        // 只取「将要填进去的那段文案」：详情端点已经把它算好了（含重现步骤与期望结果）。
        // 这里不发任何东西给禅道，也不碰会话的收件箱 —— 发送由用户按回车决定。
        var detail = await api('./api/bugs/' + encodeURIComponent(bug.id))
        var body = asText(detail !== null && detail !== undefined ? detail.promptPreview : '')
        if (body === '') {
          log('warn', '服务端没有给出这段文案，没法填进输入框。', {
            hint: '刷新 Bug 列表后重试；如果一直这样，看 DSH 服务端日志。',
          })
          return
        }

        var result = await fillSessionInput(body)
        if (result.ok) {
          log('ok', '已把 Bug #' + asText(bug.id) + ' 的内容填进输入框'
            + (result.mode === 'append' ? '（追加在原有内容后面）' : ''), {
            hint: ACTION_NOTES.filled,
            preview: body,
          })
        } else {
          log('error', '没有填进输入框：' + (result.reason === '' ? '外壳没给原因' : result.reason), {
            hint: HINTS['no-session'],
          })
          flash(ui.bugCard)
        }
      } catch (error) {
        failLog('生成 Bug #' + asText(bug.id) + ' 的内容失败', error)
      }
    })
  }

  /**
   * 备注条上那句「这条 Bug 是谁、点了会变成什么」。
   *
   * 写操作不能只给一个编号就执行：用户需要确认自己点的是哪一条、后果是什么。
   * 标题截断是为了窄栏 —— 一行放不下就会把备注框挤到看不见。
   */
  function bugMeta(bug, target) {
    var title = asText(bug.title)
    if (title.length > 60) title = title.slice(0, 60) + '…'
    var current = asText(bug.statusLabel) || asText(bug.status)
    var transition = current === '' ? target : current + ' → ' + target
    return (title === '' ? '' : title + '　') + '（' + transition + '）'
  }

  async function onConfirm(bug, trigger) {
    var comment = await requestComment({
      title: '确认 Bug #' + asText(bug.id),
      meta: bugMeta(bug, '已确认'),
      placeholder: '确认备注（可留空，留空也会立即执行）',
      submitText: '提交确认',
      trigger: trigger,
    })
    // `null` = 用户取消（取消不是失败，什么都不做）。
    if (comment === null) return
    var body = comment === '' ? {} : { comment: comment }
    await withBusy(actionKey('confirm', bug), async function () {
      try {
        await api('./api/bugs/' + encodeURIComponent(bug.id) + '/confirm', { method: 'POST', body: body })
        log('ok', '已在禅道确认 Bug #' + asText(bug.id) + '（禅道动作 confirm）。', { hint: ACTION_NOTES.done })
        await loadBugs()
      } catch (error) {
        failLog('确认 Bug #' + asText(bug.id) + ' 失败', error)
      }
    })
  }

  async function onResolve(bug, trigger) {
    var comment = await requestComment({
      title: '完成 Bug #' + asText(bug.id) + '（解决方案 fixed）',
      meta: bugMeta(bug, '已解决（fixed）'),
      placeholder: '完成备注（可留空，留空也会立即执行）',
      submitText: '提交完成',
      trigger: trigger,
    })
    if (comment === null) return
    var body = { resolution: 'fixed' }
    if (comment !== '') body.comment = comment
    await withBusy(actionKey('resolve', bug), async function () {
      try {
        // 不传 resolvedBuild：服务端会补上（优先这个 Bug 的影响版本，拿不到用 trunk）——
        // 禅道要求「解决版本」必填，但面板上没必要逼用户每次填一遍。
        var value = await api('./api/bugs/' + encodeURIComponent(bug.id) + '/resolve', { method: 'POST', body: body })
        var usedBuild = asText(value !== null && value !== undefined && value.payload !== null
          && typeof value.payload === 'object' ? value.payload.resolvedBuild : '')
        log('ok', '已在禅道完成 Bug #' + asText(bug.id) + '：解决方案 fixed（已解决）'
          + (usedBuild === '' ? '' : '，解决版本 ' + usedBuild) + '。', { hint: ACTION_NOTES.done })
        // 默认筛选是「未解决」：刚完成的这条会从列表里消失，这是预期行为。
        await loadBugs()
      } catch (error) {
        failLog('完成 Bug #' + asText(bug.id) + ' 失败', error)
      }
    })
  }

  // ------------------------------------------------------------------ 启动

  /**
   * 开机只留一条日志（挂载前缀用于排查「改动没生效」）。
   *
   * 会话是否可用由 `loadSession` → `noteSessionProblem` 负责按需报；文案模板之类的
   * 说明属于「看一眼就忘」的东西，不该在每次打开面板时都写进日志。
   */
  function bootLog() {
    log('info', '面板已就绪：' + BOOT.tabLabel + (BOOT.mountPath === '' ? '' : '（' + BOOT.mountPath + '）'))
  }

  /**
   * 打开面板时自动登录一次。
   *
   * 三条纪律：
   * 1. **只试一次** —— `state.autoLoginTried` 一置上就不再进来，登录失败绝不重试：
   *    密码不对时循环重试只会把禅道账号锁掉，而且用户根本看不到失败原因；
   * 2. 失败就把配置卡片展开 + 日志写明原因，剩下的交给用户手动处理；
   * 3. 用的是服务端存好的密码（body 传 `{}`，见 router 的 `handleLogin`），
   *    面板不碰明文密码，所以不存在「把密码写进日志」这种事。
   */
  async function autoLoginOnce() {
    if (state.autoLoginTried) return
    if (state.version === '') return // 状态都没读回来（网络问题），这时候点登录只是白试一次
    if (state.loggedIn) return
    if (state.site === '') return // 没配站点：展开配置卡片，让用户先填
    if (state.password.stored !== true) return // 没有存过密码：自动登录无从谈起

    state.autoLoginTried = true
    state.autoLoggingIn = true
    syncConfigCard()

    await withBusy('auto-login', async function () {
      try {
        log('info', '检测到已保存的密码与站点，正在自动登录…')
        // 空 body：站点/账号/密码全部由服务端从已保存的配置里取。
        var value = await api('./api/login', { method: 'POST', body: {} })
        state.site = asText(value.site) || state.site
        state.account = asText(value.account) || state.account
        state.loggedIn = value.loggedIn === true
        state.autoLoggingIn = false
        if (state.loggedIn) state.configCollapsed = null
        syncConfigArea()
        if (state.loggedIn) {
          log('ok', '自动登录成功：' + state.site + ' / ' + state.account)
          syncFilterDefaults()
          await refreshAll()
        } else {
          expandConfigCard()
          log('warn', '服务端没有把这次登录算作成功：请点「登录」手动试一次。', {
            hint: '核对站点与账号；密码可在顶部重新填写后保存。',
          })
        }
      } catch (error) {
        state.autoLoggingIn = false
        state.loggedIn = false
        // 失败就摊开给用户看：展开配置卡片 + 日志里写清原因与下一步。
        expandConfigCard()
        failLog('自动登录失败（不会再自动重试，请手动处理）', error)
      }
    })
  }

  async function main() {
    buildShell()
    bootLog()
    await refreshAll('首次加载')
    render()
    // 首屏渲染完再自动登录：先把界面给出来，别让用户对着空白等禅道的响应。
    await autoLoginOnce()
  }

  main().catch(function (error) {
    log('error', '面板初始化失败：' + String(error?.message ?? error), {
      hint: '刷新页面；如果一直失败，看 DSH 服务端日志。',
    })
  })
})()
