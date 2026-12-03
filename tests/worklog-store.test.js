import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createWorklogStore } from '../lib/worklogs/store.js'
import { buildDraft } from '../lib/worklogs/model.js'
import { createWorklogLease } from '../lib/worklogs/lease.js'
import { spawn } from 'node:child_process'
const batch = () => buildDraft({ rows: [{ 日期: '2026-10-13', 工作内容: '开发' }] }, { site: 'site-a', account: 'alice' })
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-worklog-store-'))
  t.after(async () => { assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + '\\') || resolve(dir).startsWith(resolve(tmpdir()) + '/')); await rm(dir, { recursive: true, force: true }) })
  return { dir, store: createWorklogStore({ dataDir: dir }) }
}
test('加载/创建/隔离站点账号/持久化/快照无引用污染', async t => {
  const { dir, store } = await fixture(t)
  assert.deepEqual((await store.load()).batches, [])
  const created = await store.create(batch())
  assert.match(created.id, /^[a-f0-9-]{36}$/); assert.equal(created.revision, 1)
  created.rows[0].work = 'mutated'
  assert.equal((await store.get(created.id)).rows[0].work, '开发')
  assert.equal((await store.list({ site: 'site-b' })).length, 0)
  assert.equal((await store.list({ account: 'bob' })).length, 0)
  assert.equal((await createWorklogStore({ dataDir: dir }).list({ site: 'site-a', account: 'alice' })).length, 1)
  assert.deepEqual((await readdir(join(dir, 'worklogs'))).sort(), ['locks', 'state.json'])
  assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), [])
})
test('revision CAS串行链、失败后仍能保存、逐事项审计不可改写', async t => {
  const { store } = await fixture(t), created = await store.create(batch())
  const a = structuredClone(created), b = structuredClone(created)
  a.rows[0].hours = 4; b.rows[0].hours = 5
  const results = await Promise.allSettled([store.save(a, 1), store.save(b, 1)])
  assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].reason.code, 'REVISION_CONFLICT')
  const saved = results[0].value
  assert.equal(saved.revision, 2); assert.equal(saved.history.at(-1).changes[0].before.hours, 8); assert.equal(saved.history.at(-1).changes[0].after.hours, 4)
  saved.rows[0].work = '人工修改'
  assert.equal((await store.save(saved)).revision, 3)
  const corruptHistory = await store.get(saved.id); corruptHistory.history = []
  await assert.rejects(store.save(corruptHistory), { code: 'HISTORY_IMMUTABLE' })
})
test('来源拆项审计保存新增与删除，站点账号不可改写', async t => {
  const { store } = await fixture(t), created = await store.create(batch())
  const old = created.rows.pop(); created.rows.push({ ...old, id: 'split-1', sourceKey: old.sourceKey + ':split:1' })
  const saved = await store.save(created)
  assert.equal(saved.history.at(-1).changes.length, 2)
  saved.site = 'another'
  await assert.rejects(store.save(saved), { code: 'SCOPE_IMMUTABLE' })
})
test('规则按站点持久化、回执只追加不覆盖', async t => {
  const { store } = await fixture(t)
  assert.equal((await store.getRules('site')).dailyHours, 8)
  await store.setRules('site', { dailyHours: 7.5 })
  assert.equal((await store.getRules('site')).dailyHours, 7.5)
  const receipt = await store.saveReceipt({ site: 'site', rows: [{ taskId: 123, stage: 'done' }] })
  assert.equal((await store.listReceipts('site')).length, 1)
  assert.equal((await store.listReceipts('other')).length, 0)
  assert.deepEqual(await store.saveReceipt(receipt), receipt)
  await assert.rejects(store.saveReceipt({ ...receipt, rows: [{ taskId: 999 }] }), { code: 'RECEIPT_IMMUTABLE' })
  assert.throws(() => store.get('../../secrets'), { code: 'ID_INVALID' })
  await assert.rejects(store.get('missing-id'), { code: 'NOT_FOUND' })
  const legacy = { site: 'site', tasks: [{ taskId: 361, stage: 'finished' }] }
  const first = await store.saveReceipt(legacy), second = await store.saveReceipt(legacy)
  assert.match(first.id, /^receipt-[a-f0-9]{64}$/)
  assert.deepEqual(first, second); assert.equal(first.rows[0].taskId, 361)
})
test('损坏JSON及未知schema失败且不覆盖原文件', async t => {
  const { dir, store } = await fixture(t), file = join(dir, 'worklogs', 'state.json')
  await mkdir(join(dir, 'worklogs'))
  await writeFile(file, '{broken')
  await assert.rejects(store.load(), { code: 'STORE_CORRUPT' })
  await assert.rejects(store.create(batch()), { code: 'STORE_CORRUPT' })
  assert.equal(await readFile(file, 'utf8'), '{broken')
  const wrongVersion = JSON.stringify({ version: 2, batches: [], receipts: [], rules: {} })
  await writeFile(file, wrongVersion)
  await assert.rejects(store.setRules('site', {}), { code: 'SCHEMA_INVALID' })
  assert.equal(await readFile(file, 'utf8'), wrongVersion)
  assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), [])
})
test('两个store实例并发创建及保存不同批次不丢数据，CAS同批次只成功一次', async t => {
  const { dir, store: a } = await fixture(t), b = createWorklogStore({ dataDir: dir })
  const created = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? a : b).create(batch())))
  assert.equal((await a.list()).length, 12)
  assert.equal(new Set(created.map(item => item.id)).size, 12)
  await Promise.all(created.map((item, index) => {
    item.rows[0].work = `实例修改${index}`
    return (index % 2 ? b : a).save(item, 1)
  }))
  const persisted = await b.list()
  assert.equal(persisted.length, 12)
  assert.ok(persisted.every(item => item.revision === 2 && item.rows[0].work.startsWith('实例修改')))
  const one = await a.get(created[0].id), other = structuredClone(one)
  one.rows[0].work = '写入A'; other.rows[0].work = '写入B'
  const result = await Promise.allSettled([a.save(one, 2), b.save(other, 2)])
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(result.find(item => item.status === 'rejected').reason.code, 'REVISION_CONFLICT')
  assert.equal((await b.get(one.id)).revision, 3)
  assert.equal((await a.list()).length, 12)
  assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), [])
  assert.deepEqual((await readdir(join(dir, 'worklogs'))).sort(), ['locks', 'state.json'])
})
test('两个独立Node进程并发创建保存不丢批次且最终无租约文件', async t => {
  const { dir, store } = await fixture(t)
  const script = `
    import { createWorklogStore } from ${JSON.stringify(new URL('../lib/worklogs/store.js', import.meta.url).href)};
    import { buildDraft } from ${JSON.stringify(new URL('../lib/worklogs/model.js', import.meta.url).href)};
    const store = createWorklogStore({dataDir: process.argv[1]});
    const drafts = await Promise.all(Array.from({length: 4}, (_, index) => store.create(buildDraft({rows:[{date:'2026-10-13',work:'进程测试'+index}]},{site:'site',account:'test'}))));
    await Promise.all(drafts.map(batch => { batch.rows[0].work += '已保存'; return store.save(batch, 1); }));
  `
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'ignore', 'inherit'] })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`独立进程失败: ${code ?? signal}`)))
  })
  const results = await Promise.allSettled([run(), run()])
  for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message)
  const rows = await store.list()
  assert.equal(rows.length, 8)
  assert.ok(rows.every(batch => batch.revision === 2 && batch.rows[0].work.endsWith('已保存')))
  assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), [])
})
test('state租约繁忙只有限等待且不删别人锁，释放后写链继续可用', async t => {
  const { dir, store } = await fixture(t), lease = await createWorklogLease({ dataDir: dir }).acquire('state')
  const before = await readdir(join(dir, 'worklogs', 'locks'))
  const started = performance.now()
  try {
    await assert.rejects(store.load(), { code: 'worklog-busy' })
    assert.ok(performance.now() - started >= 900)
    assert.ok(performance.now() - started < 5000)
    assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), before)
  } finally { await lease.release() }
  assert.equal((await store.create(batch())).revision, 1)
  assert.deepEqual(await readdir(join(dir, 'worklogs', 'locks')), [])
})
