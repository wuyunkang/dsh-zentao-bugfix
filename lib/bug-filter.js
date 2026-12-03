/**
 * Bug 列表筛选：默认「指派给我 + 未解决」。
 *
 * 为什么在插件里筛，而不是交给禅道的 `filters` 参数：REST 的 `filters` 是 deepObject 数组，
 * 它的 `operator` 取值随禅道版本与服务端搜索配置走，官方 SDK 与 CLI 都没给出确定的字面量；
 * 猜错的结果是**静默返回没筛过的列表**（用户以为在看自己的未解决 Bug，其实不是）。
 * 禅道的字段值与状态枚举是确定的（status: active/resolved/closed，assignedTo 是账号），
 * 所以这里按禅道自己的分页把当前范围读全，再按确定的条件筛。
 *
 * 代价与对策：范围很大时要多发几次请求，所以有 perPage/maxPages 上限，
 * 并把「扫了多少页、是否还有没扫到的」如实回报给面板 —— 部分结果必须看得见。
 */

/** 状态筛选：面板上的选项就是这几个。 */
export const BUG_STATUS_FILTERS = Object.freeze({
  active: '未解决',
  resolved: '已解决',
  closed: '已关闭',
  all: '全部',
})

/** 默认值：未解决（禅道的 active 就是「激活/未解决」）。 */
export const DEFAULT_STATUS = 'active'

/** 拉取上限：100 条/页 × 20 页 = 2000 条，够覆盖一个项目/执行的常见规模。 */
export const DEFAULT_PER_PAGE = 100
export const DEFAULT_MAX_PAGES = 20

export const STATUS_VALUES = Object.freeze(Object.keys(BUG_STATUS_FILTERS))

/** 去掉首尾空白的字符串。 */
function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 归一化筛选条件。
 * @param {{ status?: unknown, assignedTo?: unknown, keyword?: unknown }} raw - 面板传来的原始值
 * @param {{ account?: string }} [defaults] - 缺省指派人（当前登录的禅道账号）
 * @returns {{ status: string, assignedTo: string, keyword: string }} `assignedTo` 为空串表示不筛
 */
export function normalizeBugFilter(raw = {}, defaults = {}) {
  const rawStatus = asText(raw.status)
  const status = STATUS_VALUES.includes(rawStatus) ? rawStatus : DEFAULT_STATUS

  const rawAssigned = raw.assignedTo
  const assigned = rawAssigned === undefined || rawAssigned === null
    ? asText(defaults.account)
    : asText(rawAssigned)
  // `all` 是面板上「不限指派人」的显式写法；空串同理（但默认值走的是当前账号）。
  const assignedTo = assigned === 'all' ? '' : assigned

  return { status, assignedTo, keyword: asText(raw.keyword) }
}

/** 单条 Bug 是否命中筛选。 */
export function matchesBugFilter(bug, filter) {
  if (filter.status !== 'all' && asText(bug.status) !== filter.status) return false
  if (filter.assignedTo !== '' && asText(bug.assignedTo) !== filter.assignedTo) return false
  if (filter.keyword !== '') {
    const needle = filter.keyword.toLowerCase()
    // id 在禅道响应里是数字：这里必须 String() 归一，否则「按编号搜」会静默搜不到。
    const haystack = (String(bug.id ?? '') + ' ' + asText(bug.title)).toLowerCase()
    if (!haystack.includes(needle)) return false
  }
  return true
}

/** 从禅道 pager 里读总数（字段名随版本走，认不出来就返回 null）。 */
function totalOf(pager) {
  if (pager === null || typeof pager !== 'object') return null
  for (const key of ['recTotal', 'total', 'count', 'totalCount']) {
    const value = Number(pager[key])
    if (Number.isFinite(value) && value >= 0) return value
  }
  return null
}

/**
 * 把某个范围（项目/执行）下的 Bug 读全（受 perPage × maxPages 限制）。
 *
 * @param {{ listBugs: Function }} client - 已登录的禅道客户端
 * @param {{ scope: string, scopeId: number|string, perPage?: number, maxPages?: number }} options
 * @returns {Promise<{ items: object[], pages: number, total: number|null, truncated: boolean }>}
 *   `truncated` 为真表示还有没读到的页 —— 面板必须把它显示出来。
 */
export async function collectBugs(client, options = {}) {
  const perPage = Number.isFinite(options.perPage) && options.perPage > 0 ? Math.floor(options.perPage) : DEFAULT_PER_PAGE
  const maxPages = Number.isFinite(options.maxPages) && options.maxPages > 0 ? Math.floor(options.maxPages) : DEFAULT_MAX_PAGES
  const scope = options.scope
  const scopeId = options.scopeId

  const items = []
  let pages = 0
  let total = null
  let truncated = false

  for (let page = 1; page <= maxPages; page += 1) {
    const result = await client.listBugs({ scope, scopeId, page, recPerPage: perPage })
    const batch = Array.isArray(result?.items) ? result.items : []
    items.push(...batch)
    pages = page
    if (total === null) total = totalOf(result?.pager)
    if (batch.length < perPage) break
    if (page === maxPages) truncated = true
  }

  return { items, pages, total, truncated }
}

/**
 * 读全 + 筛选 + 分页，一步到位给面板。
 *
 * @param {{ client: object, scope: string, scopeId: number|string, filter: object,
 *   page?: number, pageSize?: number, perPage?: number, maxPages?: number }} options
 * @returns {Promise<{ items: object[], total: number, page: number, pageSize: number,
 *   matched: number, scanned: { pages: number, count: number, truncated: boolean } }>}
 */
export async function queryBugs(options) {
  const pageSize = Number.isFinite(options.pageSize) && options.pageSize > 0 ? Math.floor(options.pageSize) : 50
  const page = Number.isFinite(options.page) && options.page > 0 ? Math.floor(options.page) : 1
  const collected = await collectBugs(options.client, {
    scope: options.scope,
    scopeId: options.scopeId,
    perPage: options.perPage,
    maxPages: options.maxPages,
  })

  const matched = collected.items.filter((bug) => matchesBugFilter(bug, options.filter))
  const start = (page - 1) * pageSize
  return {
    items: matched.slice(start, start + pageSize),
    total: matched.length,
    page,
    pageSize,
    matched: matched.length,
    scanned: {
      pages: collected.pages,
      count: collected.items.length,
      truncated: collected.truncated,
      total: collected.total,
    },
  }
}
