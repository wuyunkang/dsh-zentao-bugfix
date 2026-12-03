import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createZentaoClient } from '../lib/zentao-client.js'
import { createRequestHandler } from '../lib/router.js'
import { readWorklogBody } from '../lib/worklogs/routes.js'

const jsonResponse = body => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
test('22.1日志契约：全局执行、全量任务、用户字段最小化及创建/完成白名单', async () => {
  const calls = []
  const client = createZentaoClient({ siteUrl: 'https://zt.test/zentao', token: 'test-token', fetchImpl: async (url, init) => {
    calls.push({ url: new URL(url), init })
    const path = new URL(url).pathname
    if (path.endsWith('/executions')) return jsonResponse({ data: { executions: [{ id: 2, project: 1 }], pager: { total: 1 } } })
    if (path.endsWith('/users')) return jsonResponse({ data: { users: [{ account: 'u', realname: '人', deleted: '0', mobile: '不得出现在工作区' }], pager: { total: 1 } } })
    if (path.endsWith('/executions/2/tasks')) return jsonResponse({ data: { tasks: [{ id: 3 }], pager: { total: 1 } } })
    if (path.endsWith('/tasks/3') || path.endsWith('/tasks')) return jsonResponse({ data: { task: { id: 3 } } })
    return jsonResponse({ status: 'success' })
  } })
  assert.deepEqual((await client.listAllExecutions({ page: 1, recPerPage: 200 })).items, [{ id: 2, project: 1 }])
  assert.equal(calls.at(-1).url.searchParams.get('browseType'), 'all')
  assert.deepEqual((await client.listUsers()).items, [{ account: 'u', realname: '人', deleted: '0' }])
  await client.listTasks(2, { page: 2, recPerPage: 100 })
  assert.equal(calls.at(-1).url.searchParams.get('browseType'), 'all'); assert.equal(calls.at(-1).url.searchParams.get('pageID'), '2')
  await client.createTask({ name: '2026-09-15 工作', executionID: 2, estimate: 4, estStarted: '2026-09-15', deadline: '2026-09-15', status: 'done', token: 'not-forwarded' })
  assert.equal(calls.at(-1).init.method, 'POST'); assert.ok(calls.at(-1).url.pathname.endsWith('/tasks'))
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { name: '2026-09-15 工作', executionID: 2, estimate: 4, estStarted: '2026-09-15', deadline: '2026-09-15' })
  await client.finishTask(3, { currentConsumed: 4, consumed: 4, realStarted: '2026-09-15 09:00:00', finishedDate: '2026-09-15 14:00:00', status: 'closed' })
  assert.equal(calls.at(-1).init.method, 'PUT'); assert.ok(calls.at(-1).url.pathname.endsWith('/tasks/3/finish'))
  assert.equal(JSON.parse(calls.at(-1).init.body).status, undefined)
  assert.equal((await client.getTask(3)).id, 3)
  await assert.rejects(() => client.listTasks('bad'), /正整数/)
})

function response() { return { headersSent: false, writableEnded: false, writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true }, end(body) { this.body = body; this.writableEnded = true } } }
const config = { mountPath: '/z', allowRemote: false, token: '', pageSize: 20 }
test('日志路由沿用认证同源闸，导入和恢复不绕过授权服务', async () => {
  const calls = []
  const worklogs = {
    list: async () => ({ batches: [] }),
    importDraft: async b => { calls.push(['import', b]); return { id: 'b1' } },
    submit: async (id, b) => { calls.push(['submit', id, b]); return { id, state: 'running' } },
    receipt: async (id, format) => format === 'xlsx' ? Buffer.from('mock-xlsx') : { tasks: [] },
  }
  const handler = createRequestHandler({ config, ready: true, worklogs })
  const invoke = async (method, path, body = {}, more = {}) => {
    const res = response(); await handler({ method, url: '/z/api/worklogs' + path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'local.test', origin: 'http://local.test' }, body, ...more }, res); return res
  }
  assert.equal((await invoke('POST', '/import', { text: '日期\t工作' })).status, 200)
  await invoke('POST', '/b1/resume', { revision: 3, confirmWrite: true })
  assert.deepEqual(calls[1], ['submit', 'b1', { revision: 3, confirmWrite: true }])
  const forbidden = await invoke('POST', '/import', {}, { headers: { host: 'local.test', origin: 'https://evil.test' } })
  assert.equal(forbidden.status, 403); assert.equal(calls.length, 2)
  const remote = await invoke('POST', '/import', {}, { socket: { remoteAddress: '192.168.0.2' } })
  assert.equal(remote.status, 403)
  assert.equal((await invoke('GET', '/b1/submit')).status, 405)
  const xlsx = await invoke('GET', '/b1/receipt?format=xlsx')
  assert.match(xlsx.headers['Content-Type'], /spreadsheetml/); assert.equal(xlsx.body.toString(), 'mock-xlsx')
  const json = await invoke('GET', '/b1/receipt?format=json')
  assert.deepEqual(JSON.parse(json.body.toString()).value, { tasks: [] })
})

test('保存导入规则接口沿用同源保护并只接受 PUT', async () => {
  const calls = []
  const handler = createRequestHandler({ config, ready: true, worklogs: { saveRules: async rules => { calls.push(rules); return rules } } })
  const request = (method, origin) => ({ method, url: '/z/api/worklogs/rules', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'local.test', origin }, body: { rules: { dailyHours: 6 } } })
  let res = response(); await handler(request('PUT', 'http://local.test'), res)
  assert.equal(res.status, 200); assert.deepEqual(calls, [{ dailyHours: 6 }])
  res = response(); await handler(request('POST', 'http://local.test'), res); assert.equal(res.status, 405)
  res = response(); await handler(request('PUT', 'https://evil.test'), res); assert.equal(res.status, 403)
  assert.equal(calls.length, 1)
})

test('日志新上传路由限流/限大小，不放宽原Bug JSON限制', async () => {
  const handler = createRequestHandler({ config, ready: true, worklogs: { importDraft: async () => ({ id: 'b' }) } })
  let res
  for (let i = 0; i < 11; i++) { res = response(); await handler({ method: 'POST', url: '/z/api/worklogs/import', socket: { remoteAddress: '127.0.0.1' }, headers: {}, body: {} }, res) }
  assert.equal(res.status, 429)
  await assert.rejects(() => readWorklogBody({ body: { text: '123456' } }, 4), e => e.httpStatus === 413)
  await assert.rejects(() => readWorklogBody({ body: '[]' }), /对象/)
  const tooLarge = { async *[Symbol.asyncIterator]() { yield Buffer.alloc(5); yield Buffer.alloc(5) } }
  await assert.rejects(() => readWorklogBody(tooLarge, 8), e => e.httpStatus === 413)
})
