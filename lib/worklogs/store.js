import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { DEFAULT_RULES } from './model.js'
import { createWorklogLease } from './lease.js'
import { setTimeout as wait } from 'node:timers/promises'

const clone = value => structuredClone(value)
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
function fail(code, message) { const error = new Error(message); error.code = code; throw error }
function safeId(id) { if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) fail('ID_INVALID', '记录ID不合法'); return id }
function assertBatch(batch) {
  if (!batch || typeof batch !== 'object' || batch.version !== 1 || !Number.isSafeInteger(batch.revision) || batch.revision < 1 || !Array.isArray(batch.rows) || !Array.isArray(batch.history) || typeof batch.site !== 'string' || typeof batch.account !== 'string') fail('SCHEMA_INVALID', '日志草稿schema/version/revision无效')
  if (batch.id != null) safeId(batch.id)
  if (batch.rows.length > 500) fail('TASK_LIMIT', '草稿最多500项任务')
  const ids = new Set(), sourceKeys = new Set()
  for (const row of batch.rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id || typeof row.sourceKey !== 'string' || !row.sourceKey || ids.has(row.id) || sourceKeys.has(row.sourceKey) || typeof row.work !== 'string' || typeof row.date !== 'string') fail('SCHEMA_INVALID', '日志事项schema或稳定标识无效')
    ids.add(row.id); sourceKeys.add(row.sourceKey)
  }
}
function assertState(state) {
  if (!state || state.version !== 1 || !Array.isArray(state.batches) || !Array.isArray(state.receipts) || !state.rules || typeof state.rules !== 'object' || Array.isArray(state.rules)) fail('SCHEMA_INVALID', '日志存储schema/version无效，原文件保留')
  const ids = new Set()
  for (const batch of state.batches) { assertBatch(batch); safeId(batch.id); if (ids.has(batch.id)) fail('SCHEMA_INVALID', '日志存储ID重复'); ids.add(batch.id) }
  const receiptIds = new Set()
  for (const receipt of state.receipts) { safeId(receipt.id); if (receipt.version !== 1 || typeof receipt.site !== 'string' || !Array.isArray(receipt.rows) || receiptIds.has(receipt.id)) fail('SCHEMA_INVALID', '回执schema/version无效'); receiptIds.add(receipt.id) }
}

/** 实例写链 + 跨进程state租约 + 原子rename；锁覆盖读盘/CAS/持久化，坏文件绝不覆盖。 */
export function createWorklogStore({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) fail('DATA_DIR_REQUIRED', 'dataDir不能为空')
  const dir = join(dataDir, 'worklogs'), file = join(dir, 'state.json')
  let state = { version: 1, batches: [], rules: {}, receipts: [] }
  let chain = Promise.resolve()
  const lease = createWorklogLease({ dataDir })
  async function locked(operation) {
    let owner
    for (let retry = 0; ; retry++) {
      try { owner = await lease.acquire('state'); break }
      catch (error) {
        if (error.code !== 'worklog-busy' || retry >= 40) throw error
        await wait(25)
      }
    }
    try { return await operation() } finally { await owner.release() }
  }
  const enqueue = operation => {
    const execute = () => locked(operation)
    const next = chain.then(execute, execute)
    chain = next.catch(() => {})
    return next
  }
  async function readState() {
    let content
    try { content = await readFile(file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error; state = { version: 1, batches: [], rules: {}, receipts: [] }; return }
    let parsed
    try { parsed = JSON.parse(content) } catch { fail('STORE_CORRUPT', '日志存储JSON损坏，原文件保留且禁止覆盖') }
    assertState(parsed); state = parsed
  }
  async function persist(next) {
    assertState(next)
    const temporary = join(dir, `.state-${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try { await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }); await rename(temporary, file) }
    finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
    state = next
  }
  const read = operation => enqueue(async () => { await readState(); return clone(operation()) })
  return {
    load: () => read(() => state),
    list: ({ site, account } = {}) => read(() => state.batches.filter(batch => (site == null || batch.site === site) && (account == null || batch.account === account))),
    get: id => { safeId(id); return read(() => { const batch = state.batches.find(batch => batch.id === id); if (!batch) fail('NOT_FOUND', '日志草稿不存在'); return batch }) },
    create: batch => enqueue(async () => {
      await readState(); assertBatch(batch)
      const next = clone(state), created = { ...clone(batch), id: randomUUID(), version: 1, revision: 1 }
      created.history.push({ at: new Date().toISOString(), action: 'create', revision: 1, actor: created.account })
      next.batches.push(created); await persist(next); return clone(created)
    }),
    save: (batch, expectedRevision = batch?.revision, { saveSiteRules = false } = {}) => enqueue(async () => {
      await readState(); assertBatch(batch); safeId(batch.id)
      const index = state.batches.findIndex(item => item.id === batch.id)
      if (index < 0) fail('NOT_FOUND', '日志草稿不存在')
      const previous = state.batches[index]
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== previous.revision) fail('REVISION_CONFLICT', '草稿已被更新，请重新加载')
      if (batch.site !== previous.site || batch.account !== previous.account) fail('SCOPE_IMMUTABLE', '草稿站点和账号不可修改')
      const next = clone(state), saved = { ...clone(batch), revision: previous.revision + 1 }
      if (saveSiteRules) next.rules = { ...next.rules, [saved.site]: clone(saved.rules) }
      // 调用方可以追加历史，不能改写已有审计历史。
      if (JSON.stringify(saved.history.slice(0, previous.history.length)) !== JSON.stringify(previous.history)) fail('HISTORY_IMMUTABLE', '已存在的历史记录不可改写')
      const before = new Map(previous.rows.map(row => [row.id, row])), after = new Map(saved.rows.map(row => [row.id, row]))
      const changes = [...new Set([...before.keys(), ...after.keys()])].filter(id => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))).map(rowId => ({ rowId, before: clone(before.get(rowId) ?? null), after: clone(after.get(rowId) ?? null) }))
      const fields = Object.keys(saved).filter(key => !['rows', 'history', 'revision'].includes(key) && JSON.stringify(saved[key]) !== JSON.stringify(previous[key])).map(field => ({ field, before: clone(previous[field] ?? null), after: clone(saved[field] ?? null) }))
      saved.history.push({ at: new Date().toISOString(), actor: saved.account, action: 'save', revision: saved.revision, changes, fields })
      next.batches[index] = saved; await persist(next); return clone(saved)
    }),
    getRules: site => read(() => clone(Object.hasOwn(state.rules, site) ? state.rules[site] : DEFAULT_RULES)),
    setRules: (site, rules) => enqueue(async () => {
      if (typeof site !== 'string' || !site) fail('SITE_REQUIRED', '站点不能为空')
      if (!rules || typeof rules !== 'object' || Array.isArray(rules)) fail('RULES_INVALID', '规则必须为对象')
      await readState(); const next = clone(state)
      Object.defineProperty(next.rules, site, { value: clone(rules), enumerable: true, configurable: true, writable: true })
      await persist(next); return clone(rules)
    }),
    listReceipts: site => read(() => state.receipts.filter(receipt => site == null || receipt.site === site)),
    saveReceipt: receipt => enqueue(async () => {
      await readState()
      if (!receipt || typeof receipt.site !== 'string' || (!Array.isArray(receipt.rows) && !Array.isArray(receipt.tasks)) || (receipt.version != null && receipt.version !== 1)) fail('SCHEMA_INVALID', '回执必须包含site和rows/tasks且版本为1')
      const next = clone(state), normalized = { ...clone(receipt), version: 1, rows: clone(receipt.rows ?? receipt.tasks) }
      const id = receipt.id == null ? `receipt-${createHash('sha256').update(canonical(normalized)).digest('hex')}` : safeId(receipt.id)
      const saved = { ...normalized, id }
      const previous = next.receipts.find(item => item.id === saved.id)
      if (previous) { if (canonical(previous) === canonical(saved)) return clone(previous); fail('RECEIPT_IMMUTABLE', '同ID回执内容不同，禁止覆盖') }
      next.receipts.push(saved); await persist(next); return clone(saved)
    }),
  }
}
