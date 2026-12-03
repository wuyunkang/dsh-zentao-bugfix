import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogStore } from '../lib/worklogs/store.js'
import { createWorklogService, collectPages, markerOf } from '../lib/worklogs/service.js'

const site = 'http://zentao.test', account = 'wyk'
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-worklog-service-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const store = createWorklogStore({ dataDir: dir }); await store.load()
  const tasks = new Map(), calls = { create: 0, finish: 0, scans: 0 }; let next = 10, status = { site, account, loggedIn: true }
  const page = items => ({ items, pager: { total: items.length, page: 1, recPerPage: 200 } })
  const client = {
    listProjects: async () => page([{ id: 31, name: '船舶下水仿真' }, { id: 16, name: '其他(无项目归属)' }]),
    listAllExecutions: async () => page([{ id: 32, project: 31, name: 'V1', begin: '2026-01-01', end: '2027-01-01', status: 'doing' }, { id: 17, project: 16, name: 'V1', begin: '2026-01-01', end: '2027-01-01', status: 'doing' }]),
    listUsers: async () => page([{ account, realname: '伍云康' }]),
    listTasks: async (eid) => { calls.scans++; return page([...tasks.values()].filter(t => t.execution === eid)) },
    getTask: async id => { if (options.getError?.(id)) throw Object.assign(new Error('read timeout'), { code: 'E_TIMEOUT' }); assert.ok(tasks.has(Number(id))); return structuredClone(tasks.get(Number(id))) },
    createTask: async body => {
      calls.create++
      if (options.createFailure) throw Object.assign(new Error('无权限'), { code: 'E_HTTP_403' })
      if (options.createUnknown) throw Object.assign(new Error('timeout'), { code: 'E_TIMEOUT' })
      const id = next++; tasks.set(id, { ...body, id, project: body.executionID === 32 ? 31 : 16, execution: body.executionID, status: 'wait', consumed: 0, left: body.estimate })
      if (options.onCreate) await options.onCreate(id)
      if (options.createTimeout) throw Object.assign(new Error('timeout after commit'), { code: 'E_TIMEOUT' })
      return { id }
    },
    finishTask: async (id, body) => {
      calls.finish++
      if (options.finishUnknown) throw Object.assign(new Error('timeout before observable commit'), { code: 'E_TIMEOUT' })
      Object.assign(tasks.get(id), { comment: body.comment, consumed: body.consumed, left: 0, realStarted: body.realStarted, finishedDate: body.finishedDate, status: 'done' })
      if (options.finishTimeout) throw Object.assign(new Error('timeout after commit'), { code: 'E_TIMEOUT' })
    },
  }
  let generation = 0
  const gateway = { getStatus: () => status, client: async () => client, getIdentityGeneration: () => generation }
  const service = createWorklogService({ store, gateway })
  const draft = () => service.importDraft({ sourceName: '日报.xlsx', rows: [{ date: '2026-09-15', work: '下水计算', hours: 8, projectId: 31, executionId: 32 }] })
  async function ready(mode = 'complete') {
    let b = await draft()
    b = await service.edit(b.id, { revision: b.revision, rows: b.rows, mode, timeConfirmed: mode === 'complete' })
    const pre = await service.preflight(b.id, b.revision)
    assert.deepEqual(pre.errors, [])
    return pre
  }
  return { dir, store, tasks, calls, client, gateway, service, draft, ready, switchIdentity: s => { generation++; status = { ...status, ...s } } }
}
const permit = p => ({ revision: p.batch.revision, confirmationToken: p.confirmationToken, confirmWrite: true, confirmActual: true })

test('导入规则可独立保存，重启后按站点用于新导入，非法规则不覆盖', async t => {
  const f = await fixture(t)
  const original = await f.draft()
  const rules = { ...original.rules, dailyHours: 6, mappings: [{ keywords: ['下水'], projectName: '船舶下水仿真' }] }
  await f.service.saveRules(rules)
  await assert.rejects(() => f.service.saveRules({ ...rules, dailyHours: -1 }))
  const reloaded = createWorklogStore({ dataDir: f.dir }); await reloaded.load()
  const service = createWorklogService({ store: reloaded, gateway: f.gateway })
  assert.deepEqual((await service.catalog()).rules, rules)
  const imported = await service.importDraft({ rows: [{ date: '2026-09-15', work: '下水计算' }] })
  assert.equal(imported.rules.dailyHours, 6)
  assert.equal(imported.rows[0].hours, 6)
  assert.equal((await service.get(original.id)).rules.dailyHours, 8)
  f.switchIdentity({ site: 'http://other.test' })
  assert.equal((await service.catalog()).rules.dailyHours, 8)
})

test('完整提交创建/完成/回读，同日历史日期与实际工时保持', async t => {
  const f = await fixture(t), pre = await f.ready()
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  const b = await f.service.get(pre.batch.id), row = b.rows[0]
  assert.equal(b.state, 'completed'); assert.equal(row.stage, 'verified'); assert.equal(row.taskId, 10)
  const task = f.tasks.get(10)
  assert.equal(task.estStarted, '2026-09-15'); assert.equal(task.deadline, '2026-09-15')
  assert.equal(task.realStarted, '2026-09-15 09:00:00'); assert.equal(task.finishedDate, '2026-09-15 18:00:00')
  assert.equal(task.consumed, 8); assert.equal(task.left, 0)
  assert.equal(task.comment, '')
  assert.deepEqual(f.calls, { create: 1, finish: 1, scans: 2 })
  await assert.rejects(() => f.service.submit(b.id, permit(pre)), /确认|批次/)
})

test('旧草稿无备注也可提交短班，手填备注随批次保存并提交加班', async t => {
  for (const [hours, comment] of [[3.5, ''], [9.5, '夜班交接']]) {
    const f = await fixture(t)
    let b = await f.draft()
    assert.equal(b.comment, '')
    if (!comment) {
      delete b.comment
      b = await f.store.save(b, b.revision)
    }
    b = await f.service.edit(b.id, { revision: b.revision, rows: [{ ...b.rows[0], hours }], mode: 'complete', ...(comment ? { comment } : {}) })
    b = await f.service.edit(b.id, { revision: b.revision, timeConfirmed: true })
    const pre = await f.service.preflight(b.id, b.revision)
    assert.deepEqual(pre.errors, [])
    assert.equal(pre.summary.totalHours, hours)
    await f.service.submit(b.id, permit(pre)); await f.service.drain()
    assert.equal(f.tasks.get(10).comment, comment)
    assert.equal(f.tasks.get(10).consumed, hours)
    const description = f.tasks.get(10).desc
    assert.ok(description.includes(markerOf(b, b.rows[0])))
    assert.match(description, /工作日期：2026-09-15/)
    assert.match(description, /原事项：下水计算/)
    assert.doesNotMatch(description, /工时为日志规则分配/)
    assert.match(description, /起止时刻.*补录/)
    if (comment) assert.ok(!description.includes(comment))
    assert.equal((await f.service.receipt(b.id, 'json')).comment, comment)
  }
})

test('手工事项可在空草稿增删改，只补齐空工时，保留来源并忽略自报回执', async t => {
  const f = await fixture(t)
  let b = await f.service.importDraft({ sourceName: '手工录入', rows: [] })
  const manual = (work, hours) => ({ newRow: true, date: '2026-09-15', work, hours, projectId: 31, executionId: 32 })
  b = await f.service.edit(b.id, { revision: b.revision, rows: [
    { ...manual('开发', 2), id: '界面临时标识', sourceKey: '自报来源', taskId: 8, stage: 'verified' },
    manual('测试', null),
  ] })
  assert.deepEqual(b.rows.map(r => r.hours), [2, 6])
  const initial = b.rows[0]
  assert.notEqual(initial.id, '界面临时标识'); assert.notEqual(initial.sourceKey, '自报来源')
  assert.equal(initial.stage, undefined); assert.equal(initial.taskId, undefined)
  assert.deepEqual((await f.service.preflight(b.id, b.revision)).errors, [])
  b = await f.service.get(b.id)
  b = await f.service.edit(b.id, { revision: b.revision, rows: [{ ...initial, hours: 9, work: '更新开发' }, manual('联调', '')] })
  assert.deepEqual(b.rows.map(r => r.hours), [9, 0.5])
  assert.equal(b.rows[0].sourceKey, initial.sourceKey)
  assert.equal(b.rows[0].original, '开发')
  assert.equal(b.rows[0].name, '2026-09-15 更新开发')
  b = await f.service.edit(b.id, { revision: b.revision, rows: [{ ...b.rows[0], date: '2026-09-16' }] })
  assert.equal(b.rows[0].name, '2026-09-16 更新开发')
  assert.equal(b.rows[0].submittedDate, '2026-09-15')
  assert.deepEqual(b.rows[0].sourceRecord, { date: '2026-09-15', work: '开发' })
  assert.ok(b.history.some(event => event.changes?.some(change => change.rowId === initial.id && change.before?.date === '2026-09-15' && change.after?.date === '2026-09-16')))
  b = await f.service.edit(b.id, { revision: b.revision, rows: [] })
  assert.equal(b.summary.count, 0)
  const empty = await f.service.preflight(b.id, b.revision)
  assert.ok(empty.errors.some(e => e.code === 'EMPTY_BATCH'))
  assert.equal(empty.confirmationToken, undefined)
})

test('连续两日手工巡检名称按日期区分，修改日期或工作保留自定义名称，清空后恢复自动命名', async t => {
  const f = await fixture(t)
  let b = await f.service.importDraft({ sourceName: '手工录入', rows: [] })
  const rows = ['2026-09-15', '2026-09-16'].map(date => ({ newRow: true, name: '', date, work: '巡检', hours: 1, projectId: 31, executionId: 32 }))
  b = await f.service.edit(b.id, { revision: b.revision, rows })
  assert.deepEqual(b.rows.map(r => r.name), ['2026-09-15 巡检', '2026-09-16 巡检'])
  const pre = await f.service.preflight(b.id, b.revision)
  assert.deepEqual(pre.errors, [])
  const id = b.rows[1].id
  b = await f.service.edit(b.id, { revision: pre.batch.revision, rows: [{ id, name: '甲板检查' }] })
  b = await f.service.edit(b.id, { revision: b.revision, rows: [{ id, work: '轮机巡检', date: '2026-09-17' }] })
  assert.equal(b.rows[0].name, '甲板检查')
  b = await f.service.edit(b.id, { revision: b.revision, rows: [{ id, name: '  ' }, { splitFrom: id, name: '', work: '交接' }] })
  assert.deepEqual(b.rows.map(r => r.name), ['2026-09-17 轮机巡检', '2026-09-17 交接'])
})

test('上传自报verified/taskId/consumed不能成为完成回执', async t => {
  const f = await fixture(t)
  const b = await f.service.importDraft({ rows: [{ date: '2026-09-15', work: '下水计算', hours: 8, projectId: 31, executionId: 32, stage: 'verified', taskId: 999, consumed: 8, finishUncertain: true }] })
  for (const key of ['stage', 'taskId', 'consumed', 'finishUncertain']) assert.equal(b.rows[0][key], undefined)
  assert.equal(f.calls.create, 0)
})

test('手填时刻后编辑其他字段不静默覆盖手填值', async t => {
  const f = await fixture(t); let b = await f.draft()
  const rows = structuredClone(b.rows); rows[0].realStarted = '2026-09-15 10:00:00'; rows[0].finishedDate = '2026-09-15 19:00:00'
  b = await f.service.edit(b.id, { revision: b.revision, rows, mode: 'complete', timeConfirmed: true })
  assert.equal(b.rows[0].manualTime, true)
  b = await f.service.edit(b.id, { revision: b.revision, rules: b.rules })
  assert.equal(b.rows[0].realStarted, '2026-09-15 10:00:00'); assert.equal(b.rows[0].finishedDate, '2026-09-15 19:00:00')
})

test('旧草稿保存工时和备注不覆盖后来保存的站点规则', async t => {
  const f = await fixture(t), old = await f.draft(), recent = await f.draft()
  await f.service.edit(recent.id, { revision: recent.revision, rules: { ...recent.rules, dailyHours: 6 } })
  assert.equal((await f.store.getRules(site)).dailyHours, 6)
  const sameRules = Object.fromEntries(Object.entries(old.rules).reverse())
  const b = await f.service.edit(old.id, { revision: old.revision, rules: sameRules, comment: '已核对', rows: [{ ...old.rows[0], hours: 4 }] })
  assert.equal(b.rules.dailyHours, 8)
  assert.equal((await f.service.importDraft({ rows: [] })).rules.dailyHours, 6)
  const cleared = await f.service.edit(b.id, { revision: b.revision, comment: '' })
  assert.equal(cleared.history.findLast(e => e.action === 'edit').before.comment, '已核对')
  assert.equal((await f.store.getRules(site)).dailyHours, 6)
})

test('默认仅创建不调用finish、不要求实际时间授权', async t => {
  const f = await fixture(t), pre = await f.ready('create')
  await f.service.submit(pre.batch.id, { ...permit(pre), confirmActual: false }); await f.service.drain()
  assert.equal(f.calls.finish, 0); assert.equal(f.tasks.get(10).consumed, 0)
  assert.doesNotMatch(f.tasks.get(10).desc, /提交备注/)
})

test('仅创建任务可选填提交备注，远端描述中的备注按纯文本呈现', async t => {
  const f = await fixture(t), draft = await f.draft()
  const comment = '检查 <焊缝> & <img src=x>'
  const b = await f.service.edit(draft.id, { revision: draft.revision, comment })
  const pre = await f.service.preflight(b.id, b.revision)
  assert.deepEqual(pre.errors, [])
  await f.service.submit(b.id, { ...permit(pre), confirmActual: false }); await f.service.drain()
  assert.equal(f.calls.finish, 0)
  assert.ok(f.tasks.get(10).desc.includes('<p>提交备注：检查 &lt;焊缝&gt; &amp; &lt;img src=x&gt;</p>'))
  assert.ok(!f.tasks.get(10).desc.includes(comment))
})

test('禁止陈旧确认、未确认实际耗时和来源字段伪造', async t => {
  const f = await fixture(t), pre = await f.ready()
  await assert.rejects(() => f.service.submit(pre.batch.id, { ...permit(pre), confirmActual: false }), /确认/)
  const b = await f.service.edit(pre.batch.id, { revision: pre.batch.revision, rows: pre.batch.rows })
  await assert.rejects(() => f.service.submit(b.id, permit(pre)), /确认/)
  await assert.rejects(() => f.service.edit(b.id, { revision: b.revision, rows: [{ ...b.rows[0], id: 'evil', sourceKey: 'stolen' }] }), /splitFrom/)
  assert.equal(f.calls.create, 0)
})

test('创建/完成在提交后超时只回读，不重复写入', async t => {
  const f = await fixture(t, { createTimeout: true, finishTimeout: true }), pre = await f.ready()
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  assert.equal((await f.service.get(pre.batch.id)).state, 'completed')
  assert.equal(f.calls.create, 1); assert.equal(f.calls.finish, 1)
})

test('创建结果不明确时暂停，恢复预检禁止盲目重试', async t => {
  const f = await fixture(t, { createUnknown: true }), pre = await f.ready()
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  const b = await f.service.get(pre.batch.id)
  assert.equal(b.state, 'paused'); assert.equal(b.rows[0].stage, 'uncertain')
  const check = await f.service.preflight(b.id, b.revision)
  assert.ok(check.errors.some(e => e.code === 'worklog-uncertain')); assert.equal(f.calls.create, 1)
})

test('完成结果不明确不重复累计实际耗时', async t => {
  const f = await fixture(t, { finishUnknown: true }), pre = await f.ready()
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  let b = await f.service.get(pre.batch.id)
  assert.equal(b.state, 'paused')
  const check = await f.service.preflight(b.id, b.revision)
  if (!check.errors.length) { await f.service.submit(b.id, permit(check)); await f.service.drain() }
  assert.equal(f.calls.finish, 1)
})

test('两个批次同时预检后依次提交，陈旧列表不能重复创建完成', async t => {
  const f = await fixture(t), first = await f.ready(), second = await f.ready()
  await f.service.submit(first.batch.id, permit(first)); await f.service.drain()
  await f.service.submit(second.batch.id, permit(second)); await f.service.drain()
  assert.equal(f.calls.create, 1); assert.equal(f.calls.finish, 1)
  assert.equal((await f.service.get(second.batch.id)).rows[0].stage, 'skipped')
})

test('本批同来源已完成任务导入新草稿只核验跳过', async t => {
  const f = await fixture(t), pre = await f.ready()
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  const next = await f.ready()
  assert.equal(next.batch.rows[0].stage, 'skipped')
  await f.service.submit(next.batch.id, permit(next)); await f.service.drain()
  assert.equal(f.calls.create, 1); assert.equal(f.calls.finish, 1)
})

test('完成成功但首次回读超时，恢复读旧零耗时不得再finish', async t => {
  const f = await fixture(t), pre = await f.ready()
  const get = f.client.getTask; let failed = false
  f.client.getTask = async id => {
    if (f.calls.finish === 1 && !failed) { failed = true; throw Object.assign(new Error('回读超时'), { code: 'E_TIMEOUT' }) }
    const task = await get(id)
    return failed ? { ...task, status: 'wait', consumed: 0, left: 8, realStarted: null, finishedDate: null } : task
  }
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  const b = await f.service.get(pre.batch.id)
  assert.equal(b.state, 'paused'); assert.equal(b.rows[0].finishUncertain, true)
  const check = await f.service.preflight(b.id, b.revision)
  if (!check.errors.length) { await f.service.submit(b.id, permit(check)); await f.service.drain() }
  assert.equal(f.calls.finish, 1)
})

test('同名来源不一致任务禁止自动覆盖', async t => {
  const f = await fixture(t), b = await f.draft()
  f.tasks.set(99, { id: 99, execution: 32, name: b.rows[0].name, desc: '其他来源' })
  const check = await f.service.preflight(b.id, b.revision)
  assert.ok(check.errors.some(e => e.code === 'worklog-duplicate')); assert.equal(f.calls.create, 0)
})

test('账号切换后停止，本站点多个submit不能并发', async t => {
  let release; const gate = new Promise(r => { release = r })
  const f = await fixture(t, { onCreate: () => gate }), first = await f.ready(), second = await f.ready()
  await f.service.submit(first.batch.id, permit(first))
  await assert.rejects(() => f.service.submit(second.batch.id, permit(second)), /已有批次/)
  f.switchIdentity({ account: 'someone' }); release(); await f.service.drain()
  assert.equal(f.calls.finish, 0)
})

test('意图保存await期间切换账号，紧前身份检查阻止创建', async t => {
  const f = await fixture(t), pre = await f.ready()
  const save = f.store.save
  f.store.save = async (batch, revision) => {
    const result = await save(batch, revision)
    if (batch.rows[0].stage === 'creating') f.switchIdentity({ account: 'other' })
    return result
  }
  await f.service.submit(pre.batch.id, permit(pre)); await f.service.drain()
  assert.equal(f.calls.create, 0); assert.equal(f.calls.finish, 0)
})

test('重新预检失败、同账号重新登录、确认TTL到期都撤销旧授权', async t => {
  const f = await fixture(t), pre = await f.ready()
  const list = f.client.listProjects
  f.client.listProjects = async () => { throw Object.assign(new Error('401'), { code: 'E_HTTP_401' }) }
  await assert.rejects(() => f.service.preflight(pre.batch.id, pre.batch.revision), /401/)
  await assert.rejects(() => f.service.submit(pre.batch.id, permit(pre)), /确认/)
  f.client.listProjects = list
  const logged = await f.service.preflight(pre.batch.id, (await f.service.get(pre.batch.id)).revision)
  f.switchIdentity({ loggedIn: true })
  await assert.rejects(() => f.service.submit(pre.batch.id, permit(logged)), /确认/)
  const expired = await f.service.preflight(pre.batch.id, (await f.service.get(pre.batch.id)).revision)
  const oldNow = Date.now
  try { Date.now = () => oldNow() + 11 * 60_000; await assert.rejects(() => f.service.submit(pre.batch.id, permit(expired)), /确认/) }
  finally { Date.now = oldNow }
  assert.equal(f.calls.create, 0)
})

test('running持久状态重启恢复为paused，已有编号不重新创建', async t => {
  const f = await fixture(t), b = await f.draft()
  b.state = 'running'; b.rows[0].stage = 'creating'; await f.store.save(b, b.revision)
  const recovered = createWorklogService({ store: createWorklogStore({ dataDir: f.dir }), gateway: f.gateway })
  const loaded = await recovered.get(b.id)
  assert.equal(loaded.state, 'paused')
  const check = await recovered.preflight(loaded.id, loaded.revision)
  assert.ok(check.errors.some(e => e.code === 'worklog-uncertain'))
  assert.equal(f.calls.create, 0)
})

test('完整分页必须向前推进，有缺失或空页不能认为无重复', async () => {
  await assert.rejects(() => collectPages(async () => ({ items: [] })), /分页/)
  await assert.rejects(() => collectPages(async () => ({ items: [], pager: { total: 500, page: 1, recPerPage: 200 } })), /不一致/)
  await assert.rejects(() => collectPages(async () => ({ items: [], pager: { total: 1, page: 1, recPerPage: 200 } })), /不一致/)
  await assert.rejects(() => collectPages(async () => ({ items: [{ id: 1 }, { id: 1 }], pager: { total: 2, page: 1, recPerPage: 200 } })), /重复标识/)
  await assert.rejects(() => collectPages(async () => ({ items: [{}], pager: { total: 1, page: 1, recPerPage: 200 } })), /非法/)
  const raw = await collectPages(async () => ({ items: [{ id: 1 }], pager: { recTotal: 1, pageID: 1, recPerPage: 200 } }))
  assert.deepEqual(raw, [{ id: 1 }])
  const items = await collectPages(async ({ page }) => ({ items: [{ id: page }], pager: { total: 2, page, recPerPage: 1 } }))
  assert.deepEqual(items, [{ id: 1 }, { id: 2 }])
})

test('历史回执重复导入只本地保存，不执行远端写入', async t => {
  const f = await fixture(t)
  const receipt = { site, tasks: [{ id: 361, date: '2026-09-15', hours: 8, name: '2026-09-15 下水计算', project: 31, execution: 32, realStarted: '2026-09-15 09:00:00', finishedDate: '2026-09-15 18:00:00' }] }
  const b = await f.service.importReceipt(receipt), again = await f.service.importReceipt(receipt)
  assert.equal(b.state, 'history'); assert.equal(again.state, 'history')
  assert.equal(f.calls.create, 0); assert.equal(f.calls.finish, 0)
  await assert.rejects(() => f.service.preflight(b.id, b.revision), /不可提交/)
  const exported = await f.service.receipt(b.id, 'json')
  assert.equal(exported.tasks[0].id, 361); assert.equal(exported.tasks[0].hours, 8)
})

test('导入过程异常应指出出错环节，帮助定位而不泄露用户日志内容', async t => {
  const f = await fixture(t)
  f.client.listProjects = async () => { throw new TypeError('private input details') }
  await assert.rejects(f.service.importDraft({ rows: [{date:'2026-11-01',work:'事项'}] }), e => {
    assert.equal(e.code, 'worklog-import')
    assert.match(e.message, /读取禅道目录/)
    assert.doesNotMatch(e.message, /private input/)
    return true
  })
})
