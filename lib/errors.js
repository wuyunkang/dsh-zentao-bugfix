/**
 * 插件自己的错误类型与 HTTP 错误响应。
 *
 * 两条约定：
 * 1. 面板靠稳定的 `code` 做分支（要不要弹登录、要不要先绑会话），靠 `message` 给人看；
 * 2. `detail` 只进日志，绝不进响应体 —— 禅道的原始报文里可能带着请求参数。
 */

export class AppError extends Error {
  /**
   * @param {string} code - 稳定错误码（面板据此分支）
   * @param {string} message - 面向用户的中文说明
   * @param {{ httpStatus?: number, hint?: string|null, detail?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.httpStatus = Number.isInteger(options.httpStatus) ? options.httpStatus : 500
    this.hint = typeof options.hint === 'string' && options.hint !== '' ? options.hint : null
    this.detail = options.detail ?? null
  }
}

export const badRequest = (message, code = 'bad-request', hint = null) =>
  new AppError(code, message, { httpStatus: 400, hint })

export const unauthorized = (message, code = 'unauthorized') =>
  new AppError(code, message, { httpStatus: 401 })

export const forbidden = (message) => new AppError('forbidden', message, { httpStatus: 403 })

export const notFound = (message, code = 'not-found') =>
  new AppError(code, message, { httpStatus: 404 })

export const conflict = (message, code = 'conflict', hint = null) =>
  new AppError(code, message, { httpStatus: 409, hint })

/** 还没配置禅道站点/账号。 */
export const notConfigured = () => badRequest(
  '还没有配置禅道站点与账号，请先在面板顶部填写并保存',
  'not-configured',
)

/** 没登录（或 token 已失效）。 */
export const notLoggedIn = () => new AppError('not-logged-in', '还没有登录禅道，请先点「登录」', {
  httpStatus: 401,
  hint: '若提示密码错误，请重新填写密码；若禅道侧改过密码，这里也要同步更新',
})

/** 面板所在的会话已经不存在了（被删或归档）。 */
export const sessionNotFound = (sessionId) => new AppError(
  'session-not-found',
  '当前会话已经不存在了（可能被删除或归档）',
  { httpStatus: 409, hint: '刷新页面、从还开着的会话里重新打开这个面板。原会话：' + String(sessionId ?? '') },
)

/** 同一次操作在幂等窗口内重复提交。 */
export const duplicate = (windowMs) => conflict(
  '同样的操作刚刚已经执行过了',
  'duplicate',
  '面板按钮在等待期间会禁用；如果你确实要再来一次，等 ' + Math.round(windowMs / 1000) + ' 秒后再点',
)

/** 禅道侧返回的错误码 → 给人看的提示。 */
const ZENTAO_HINTS = Object.freeze({
  E_LOGIN_FAILED: '禅道认为账号或密码不对，请重新填写',
  E_INVALID_BASE_URL: '禅道站点地址不合法，应以 http:// 或 https:// 开头',
  E_INVALID_ZENTAO_CONFIG: '拿到的站点配置无法识别，请核对地址是否指向禅道根地址',
  E_INVALID_ZENTAO_VERSION: '无法识别禅道版本，请核对站点根地址',
  E_TIMEOUT: '禅道请求超时，请检查网络或调大插件的 requestTimeoutMs',
  E_ABORTED: '请求已取消',
  E_NETWORK: '连不上禅道，请检查地址、网络与证书',
  E_HTTP_401: 'Token 已失效，请重新登录',
  E_HTTP_403: '当前禅道账号没有这个操作的权限',
  E_HTTP_404: '禅道里没有找到这个对象，请刷新列表',
  E_NEED_LOGIN: 'Bug 截图走的是禅道网页入口，需要网页登录态：插件会用已保存的密码自动建立会话。一直失败就点面板顶部的「同步」重试，或重新保存一次密码',
  E_API_FAILED: '禅道按它的业务规则拒绝了：看上面的原文。常见原因：这个 Bug 当前状态不允许该操作、必填字段没给、或当前账号在该项目上没有权限。',
  E_VERSION_UNSUPPORTED: '当前禅道版本不支持这个操作，请升级禅道或改用别的动作',
})

/** @returns {string|null} 未登记的码返回 null（调用方自己决定怎么显示）。 */
export function zentaoHint(code) {
  if (typeof code !== 'string' || code === '') return null
  return ZENTAO_HINTS[code] ?? null
}

/** 禅道错误码 → HTTP 状态：认证类 401/403，版本类 409，超时 504，其余算上游故障 502。 */
export function httpStatusForZentaoCode(code) {
  if (code === 'E_LOGIN_FAILED' || code === 'E_HTTP_401' || code === 'E_NEED_LOGIN') return 401
  if (code === 'E_HTTP_403') return 403
  if (code === 'E_HTTP_404') return 404
  if (code === 'E_VERSION_UNSUPPORTED') return 409
  if (code === 'E_TIMEOUT') return 504
  return 502
}

/** 响应体形状：`hint` 为空时不出现，`detail` 永不出现。 */
export function errorBody(error) {
  const payload = { code: error.code, message: error.message }
  if (typeof error.hint === 'string' && error.hint !== '') payload.hint = error.hint
  return { ok: false, error: payload }
}

/**
 * 从一个任意抛出物造出 AppError。
 *
 * 带 `code` 的普通 Error 也按错误码透传：禅道客户端、Host 服务、以及被替换进来的
 * 假实现都可能抛出「有码但不是本模块类」的错误，把它们一律压成 internal 会丢掉
 * 面板分支所需的错误码。没有码的才落成 internal，避免把内部细节透出去。
 */
export function toAppError(error) {
  if (error instanceof AppError) return error
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code !== '') {
    const hint = typeof error?.hint === 'string' && error.hint !== '' ? error.hint : zentaoHint(code)
    const httpStatus = Number.isInteger(error?.httpStatus) ? error.httpStatus : httpStatusForZentaoCode(code)
    return new AppError(code, error instanceof Error ? error.message : String(error), {
      httpStatus,
      hint,
      detail: error,
    })
  }
  return new AppError('internal', '插件内部出错了，详情见服务端日志', {
    httpStatus: 500,
    detail: error instanceof Error ? error.stack ?? error.message : String(error),
  })
}

/** 把 detail 摘成一段能进日志的文本（截断，别把整份响应刷满屏幕）。 */
function clipDetail(detail) {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail)
  if (typeof text !== 'string') return String(detail)
  return text.length > 600 ? text.slice(0, 600) + '…' : text
}

/** 写一次错误响应；响应已落地时什么都不做。 */
export async function respondError(response, error, logger) {
  const appError = toAppError(error)
  if (appError.code === 'internal') {
    logger?.warn?.('[dsh-zentao-bugfix] ' + String(appError.detail ?? appError.message))
  } else if (appError.detail !== null && appError.detail !== undefined) {
    // 业务失败也留一条服务端痕迹：面板上只显示一句人话，
    // 而排查「禅道到底为什么拒绝」时需要它的原始响应。
    logger?.warn?.('[dsh-zentao-bugfix] ' + appError.code + ' 原始响应：' + clipDetail(appError.detail))
  }
  if (response.headersSent || response.writableEnded) return
  const payload = Buffer.from(JSON.stringify(errorBody(appError)), 'utf8')
  response.writeHead(appError.httpStatus, {
    'Content-Type': 'application/json;charset=UTF-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  })
  response.end(payload)
}
