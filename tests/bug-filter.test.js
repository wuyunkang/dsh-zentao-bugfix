import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BUG_STATUS_FILTERS, normalizeBugFilter, matchesBugFilter, collectBugs, queryBugs,
} from '../lib/bug-filter.js'

test('默认筛选：未解决 + 当前账号（用户要的「默认查自己未解决的 Bug」）', () => {
  const filter = normalizeBugFilter({}, { account: 'dev1' })
  assert.equal(filter.status, 'active')
  assert.equal(filter.assignedTo, 'dev1')
  assert.equal(filter.keyword, '')
})

test('状态：只认已知值，写错回落到默认（未解决）而不是静默查全部', () => {
  assert.equal(normalizeBugFilter({ status: 'resolved' }).status, 'resolved')
  assert.equal(normalizeBugFilter({ status: 'all' }).status, 'all')
  assert.equal(normalizeBugFilter({ status: 'closed' }).status, 'closed')
  assert.equal(normalizeBugFilter({ status: '乱写' }).status, 'active')
  assert.equal(normalizeBugFilter({ status: '' }).status, 'active')
  assert.deepEqual(Object.keys(BUG_STATUS_FILTERS).sort(), ['active', 'all', 'closed', 'resolved'])
  assert.equal(BUG_STATUS_FILTERS.active, '未解决')
})

test('指派人：all / 空串表示不筛，未给时用当前账号', () => {
  assert.equal(normalizeBugFilter({ assignedTo: 'all' }).assignedTo, '')
  assert.equal(normalizeBugFilter({ assignedTo: '' }).assignedTo, '')
  assert.equal(normalizeBugFilter({ assignedTo: '  qa2  ' }).assignedTo, 'qa2')
  assert.equal(normalizeBugFilter({}, { account: '  dev1 ' }).assignedTo, 'dev1')
  assert.equal(normalizeBugFilter({ assignedTo: null }, { account: 'dev1' }).assignedTo, 'dev1')
})

test('关键字：去空白，大小写不敏感，匹配编号或标题', () => {
  const filter = normalizeBugFilter({ keyword: '  登录  ', status: 'all', assignedTo: 'all' })
  assert.equal(filter.keyword, '登录')
  assert.equal(matchesBugFilter({ id: 101, title: '登录按钮点不动' }, filter), true)
  assert.equal(matchesBugFilter({ id: 101, title: '别的' }, filter), false)
  assert.equal(matchesBugFilter({ id: 101, title: 'AAA' }, normalizeBugFilter({ keyword: 'aaa', status: 'all', assignedTo: 'all' })), true)
  // 编号也能搜
  assert.equal(matchesBugFilter({ id: 1101, title: 'x' }, normalizeBugFilter({ keyword: '110', status: 'all', assignedTo: 'all' })), true)
})

test('matchesBugFilter：状态与指派人逐项生效', () => {
  const filter = normalizeBugFilter({ status: 'active', assignedTo: 'dev1' })
  assert.equal(matchesBugFilter({ status: 'active', assignedTo: 'dev1' }, filter), true)
  assert.equal(matchesBugFilter({ status: 'resolved', assignedTo: 'dev1' }, filter), false)
  assert.equal(matchesBugFilter({ status: 'active', assignedTo: 'dev2' }, filter), false)
  // 「全部」两个维度都不筛
  const wide = normalizeBugFilter({ status: 'all', assignedTo: 'all' })
  assert.equal(matchesBugFilter({ status: 'closed', assignedTo: '谁' }, wide), true)
})

/** 假禅道客户端：按 pages 数组逐页返回。 */
function pagingClient(pages, { pager } = {}) {
  const calls = []
  return {
    calls,
    async listBugs(query) {
      calls.push(query)
      const items = pages[query.page - 1] ?? []
      return { items, pager: pager ?? {} }
    },
  }
}

test('collectBugs：翻页读到不足一页为止，并如实报告扫了几页', async () => {
  const client = pagingClient([
    Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })),
    Array.from({ length: 100 }, (_, index) => ({ id: index + 101 })),
    Array.from({ length: 30 }, (_, index) => ({ id: index + 201 })),
  ])

  const result = await collectBugs(client, { scope: 'projects', scopeId: 5, perPage: 100, maxPages: 20 })
  assert.equal(result.items.length, 230)
  assert.equal(result.pages, 3)
  assert.equal(result.truncated, false)
  assert.deepEqual(client.calls.map((call) => call.page), [1, 2, 3])
  assert.equal(client.calls[0].recPerPage, 100)
  assert.equal(client.calls[0].scope, 'projects')
  assert.equal(client.calls[0].scopeId, 5)
})

test('collectBugs：达到 maxPages 还有满页时必须标记 truncated（部分结果不能被当成全部）', async () => {
  const full = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }))
  const client = pagingClient([full, full, full])
  const result = await collectBugs(client, { scope: 'projects', scopeId: 5, perPage: 100, maxPages: 2 })
  assert.equal(result.pages, 2)
  assert.equal(result.items.length, 200)
  assert.equal(result.truncated, true)
})

test('collectBugs：禅道 pager 的总数会被带出来（字段名认几种写法）', async () => {
  const client = pagingClient([[]], { pager: { recTotal: 42 } })
  assert.equal((await collectBugs(client, { scope: 'projects', scopeId: 1 })).total, 42)

  const client2 = pagingClient([[]], { pager: { total: 7 } })
  assert.equal((await collectBugs(client2, { scope: 'projects', scopeId: 1 })).total, 7)

  const client3 = pagingClient([[]], { pager: {} })
  assert.equal((await collectBugs(client3, { scope: 'projects', scopeId: 1 })).total, null)
})

test('queryBugs：筛选后再分页，total 是筛完的条数', async () => {
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    status: index % 2 === 0 ? 'active' : 'resolved',
    assignedTo: index % 3 === 0 ? 'dev1' : 'dev2',
  }))
  const client = pagingClient([page1])

  const filter = normalizeBugFilter({ status: 'active', assignedTo: 'dev1' })
  // 期望值由同一份数据算出来，不靠手算
  const expected = page1.filter((bug) => bug.status === 'active' && bug.assignedTo === 'dev1').map((bug) => bug.id)
  assert.ok(expected.length > 10, '用例要能覆盖跨页：期望至少 11 条')

  const first = await queryBugs({ client, scope: 'projects', scopeId: 5, filter, page: 1, pageSize: 10 })
  assert.equal(first.total, expected.length)
  assert.equal(first.items.length, 10)
  assert.equal(first.pageSize, 10)
  assert.deepEqual(first.items.map((bug) => bug.id), expected.slice(0, 10))

  const second = await queryBugs({ client, scope: 'projects', scopeId: 5, filter, page: 2, pageSize: 10 })
  assert.deepEqual(second.items.map((bug) => bug.id), expected.slice(10, 20))

  const beyond = await queryBugs({ client, scope: 'projects', scopeId: 5, filter, page: 9, pageSize: 10 })
  assert.equal(beyond.items.length, 0)
  assert.equal(beyond.total, expected.length)
})

test('queryBugs：把扫描范围一路带到结果里（面板要显示「已扫描 N 条」）', async () => {
  const full = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, status: 'active', assignedTo: 'dev1' }))
  const client = pagingClient([full, full], { pager: { recTotal: 500 } })
  const result = await queryBugs({
    client,
    scope: 'projects',
    scopeId: 5,
    filter: normalizeBugFilter({ status: 'active', assignedTo: 'dev1' }),
    page: 1,
    pageSize: 20,
    maxPages: 2,
  })
  assert.equal(result.scanned.pages, 2)
  assert.equal(result.scanned.count, 200)
  assert.equal(result.scanned.truncated, true)
  assert.equal(result.scanned.total, 500)
})
