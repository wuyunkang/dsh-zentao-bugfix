/**
 * 站点地址规范化：面板上人写的东西 → 能直接拼 API 的根地址。
 *
 * 禅道有两种「用户会粘进来的地址」：站点根（`https://x.com/zentao`）和 API 文档里的
 * `.../api.php/v2`。两种都要能用，所以剥掉 API 后缀、保留子目录。
 */
import { AppError } from './errors.js'

/** `/api.php/v1`、`/api.php/v2`（大小写与尾斜杠都认）—— 只剥一次。 */
const API_SUFFIX = /\/api\.php\/v[12]\/?$/i

/**
 * @param {unknown} input - 用户填写的站点地址
 * @returns {string} 规范化的站点根地址（无尾斜杠）
 * @throws {AppError} 地址不合法时抛 `E_INVALID_BASE_URL`
 */
export function normalizeSiteUrl(input) {
  if (input === undefined || input === null) {
    throw new AppError('E_INVALID_BASE_URL', '禅道站点地址必须是字符串', { httpStatus: 400 })
  }
  if (typeof input !== 'string') {
    throw new AppError('E_INVALID_BASE_URL', '禅道站点地址必须是字符串', { httpStatus: 400 })
  }
  let raw = input.trim()
  if (raw === '') {
    throw new AppError('E_INVALID_BASE_URL', '禅道站点地址不能为空', { httpStatus: 400 })
  }
  // 没写协议按 http:// 补 —— 内网禅道绝大多数没证书，补 https 会直接连不上。
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = 'http://' + raw

  let url
  try {
    url = new URL(raw)
  } catch {
    throw new AppError('E_INVALID_BASE_URL', '无法解析这个地址：' + input, { httpStatus: 400 })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('E_INVALID_BASE_URL', '只支持 http:// 或 https:// 开头的地址', { httpStatus: 400 })
  }
  if (url.search !== '' || url.hash !== '') {
    throw new AppError('E_INVALID_BASE_URL', '站点地址不要带查询参数或 #', { httpStatus: 400 })
  }
  if (url.hostname === '') {
    throw new AppError('E_INVALID_BASE_URL', '无法解析这个地址：' + input, { httpStatus: 400 })
  }

  const path = url.pathname.replace(API_SUFFIX, '').replace(/\/+$/, '')
  return url.origin + path
}

/** API v2 基地址。 */
export function apiBaseUrl(siteUrl) {
  return normalizeSiteUrl(siteUrl) + '/api.php/v2'
}

/** 禅道页面上的 Bug 详情地址（投递到会话时给 agent 看的那条）。 */
export function bugPageUrl(siteUrl, bugId) {
  return normalizeSiteUrl(siteUrl) + '/bug-view-' + String(bugId) + '.html'
}

/** 站点配置探测地址（不需要登录）。 */
export function serverConfigUrl(siteUrl) {
  return normalizeSiteUrl(siteUrl) + '/?mode=getconfig'
}

/**
 * 网页入口（`index.php`）的地址。
 *
 * 与 `apiBaseUrl` 分开：Bug 截图、网页会话登录都走这条，而它**只认会话 Cookie**，
 * API Token 对它无效（详见 `loginWebSession`）。
 *
 * @param {string} siteUrl
 * @param {string} query - 已经拼好的查询串，例如 `m=user&f=login`
 */
export function webEntryUrl(siteUrl, query) {
  return normalizeSiteUrl(siteUrl) + '/index.php?' + String(query ?? '')
}
