/** 日志批次：本地草稿 → 只读预检 → 明确授权 → 串行写入与回读。 */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { AppError } from '../errors.js'
import { normalizeSiteUrl } from '../zentao-urls.js'
import { buildDraft, validateDraft, allocateHours, fillMissingHours, scheduleRows, summaryOf } from './model.js'
import { parseWorkbook, exportWorkbook } from './excel.js'

const error = (message, code = 'worklog-invalid', status = 400) => new AppError(code, message, { httpStatus: status })
const clone = value => structuredClone(value)
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stamp = () => new Date().toISOString()
const esc = text => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const types = new Set(['design', 'devel', 'request', 'test', 'study', 'discuss', 'ui', 'affair', 'misc'])
const terminal = new Set(['verified', 'skipped'])
// 默认结果不明确；只有明确的HTTP拒绝或status:fail才允许确认未提交。
const ambiguous = e => !(['worklog-identity', 'not-logged-in'].includes(e?.code) || /^E_HTTP_(400|401|403|404|405|409|422)$/.test(e?.code ?? '') || (e?.code === 'E_API_FAILED' && e?.detail?.status === 'fail'))

/** 未完整扫描必须报错，不能把部分结果当成不存在。 */
export async function collectPages(fetchPage) {
  const items = new Map()
  let total = null
  for (let page = 1; page <= 100; page++) {
    const result = await fetchPage({ page, recPerPage: 200 })
    const pager = result?.pager
    // REST原始pager为recTotal/pageID；CLI归一化后才叫total/page。
    const rawTotal = pager?.total ?? pager?.recTotal
    if (!Array.isArray(result?.items) || rawTotal == null || !Number.isSafeInteger(Number(rawTotal)) || Number(rawTotal) < 0) {
      throw error('禅道列表缺少完整分页信息，停止预检', 'worklog-pagination', 502)
    }
    const actualPage = Number(pager.page ?? pager.pageID ?? page)
    const size = Number(pager.recPerPage ?? 200)
    if (actualPage !== page || !Number.isSafeInteger(size) || size < 1) throw error('禅道分页未按要求推进', 'worklog-pagination', 502)
    const reportedTotal = Number(rawTotal)
    if (total !== null && total !== reportedTotal) throw error('扫描期间禅道总数变化，请重新预检', 'worklog-pagination', 409)
    total = reportedTotal
    const expectedCount = Math.max(0, Math.min(size, total - (page - 1) * size))
    if (result.items.length !== expectedCount) throw error('禅道分页条数与总数不一致，不能确认全量结果', 'worklog-pagination', 502)
    for (const item of result.items) {
      const key = item?.id != null ? Number(item.id) : item?.account
      if ((typeof key === 'number' && (!Number.isSafeInteger(key) || key <= 0)) || (typeof key !== 'number' && (typeof key !== 'string' || !key)) || items.has(String(key))) throw error('禅道分页存在非法或重复标识', 'worklog-pagination', 502)
      items.set(String(key), item)
    }
    if (actualPage * size >= total) {
      if (items.size !== total) throw error('禅道分页唯一条数与总数不一致', 'worklog-pagination', 502)
      return [...items.values()]
    }
  }
  throw error('超过100页安全扫描上限，不能确认全量结果', 'worklog-pagination', 502)
}

export function markerOf(batch, row) { return 'dsh-worklog:' + hash([batch.site, batch.account, row.sourceKey]).slice(0, 40) }
export function verifyTask(task, row, batch, { complete = false, owned = true } = {}) {
  const expected = { project: row.projectId, execution: row.executionId, name: row.name, assignedTo: row.assignedTo, type: row.type }
  for (const [key, value] of Object.entries(expected)) {
    if (String(task?.[key]) !== String(value)) throw error('任务 #' + task?.id + ' 的' + key + '与草稿不一致', 'worklog-mismatch', 409)
  }
  for (const key of ['estStarted', 'deadline']) if (String(task?.[key] ?? '').slice(0, 10) !== row.date) throw error('任务日期与草稿不一致：' + key, 'worklog-mismatch', 409)
  if (Number(task.estimate) !== row.hours) throw error('任务预计工时与草稿不一致', 'worklog-mismatch', 409)
  if (owned && !String(task.desc ?? '').includes(markerOf(batch, row))) throw error('任务来源标识不一致，禁止覆盖', 'worklog-mismatch', 409)
  if (complete) {
    if (task.status !== 'done' || Number(task.consumed) !== row.hours || Number(task.left) !== 0) throw error('任务完成状态或实际耗时不一致', 'worklog-mismatch', 409)
    for (const key of ['realStarted', 'finishedDate']) if (task[key] !== row[key]) throw error('任务实际起止时间不一致：' + key, 'worklog-mismatch', 409)
  }
  return true
}

export function createWorklogService({ store, gateway, lease = null, logger = {} }) {
  const active = new Map()
  const confirmations = new Map()
  function identity() {
    const status = gateway.getStatus()
    if (!status.loggedIn || !status.site || !status.account) throw error('请先在顶部登录禅道', 'not-logged-in', 401)
    return { site: normalizeSiteUrl(status.site), account: status.account }
  }
  function sameIdentity(batch) {
    const current = identity()
    if (batch.site !== current.site || batch.account !== current.account) throw error('批次所属站点或账号与当前登录不一致，已停止', 'worklog-identity', 409)
    const running = active.get(batch.site)
    if (running?.batch.id === batch.id && running.generation !== gateway.getIdentityGeneration?.()) throw error('运行期间登录已改变，批次已停止', 'worklog-identity', 409)
  }
  async function batchOf(id) {
    const batch = await store.get(id)
    if (!batch) throw error('日志批次不存在', 'not-found', 404)
    sameIdentity(batch)
    batch.comment ??= ''
    // 进程中断的持久running不是新授权：恢复到暂停，保留写入意图等待回读。
    if (batch.state === 'running' && active.get(batch.site)?.batch.id !== id && !await lease?.isActive('site:' + batch.site)) {
      batch.state = 'paused'
      batch.history.push({ at: stamp(), action: 'interrupted-recovery' })
      await persist(batch)
    }
    return batch
  }
  async function persist(batch, options) {
    batch.summary = summaryOf(batch.rows)
    batch.updatedAt = stamp()
    const saved = await store.save(batch, batch.revision, options)
    // 运行中的row引用必须稳定；save返回clone，不能替换循环正在更新的rows。
    const { rows: savedRows, ...metadata } = saved
    const requestedPause = batch.pauseRequested === true
    Object.assign(batch, metadata)
    if (requestedPause) batch.pauseRequested = true
    return batch
  }
  async function catalog() {
    const current = identity(), client = await gateway.client()
    const [projects, executions, users, rules] = await Promise.all([
      collectPages(q => client.listProjects({ ...q, browseType: 'all' })),
      collectPages(q => client.listAllExecutions(q)),
      collectPages(q => client.listUsers(q)), store.getRules(current.site),
    ])
    return { ...current, rules, projects: projects.map(({ id, name, deleted }) => ({ id, name, deleted })),
      executions: executions.map(({ id, name, project, begin, end, status, deleted }) => ({ id, name, project, begin, end, status, deleted })),
      users: users.filter(u => !Number(u.deleted)).map(({ account, realname }) => ({ account, realname })) }
  }
  async function saveRules(rules) {
    const current = identity()
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw error('工时规则格式不正确')
    const normalized = buildDraft({ rows: [], rules }, current).rules
    return store.setRules(current.site, normalized)
  }
  async function importDraft(input) {
    const current = identity()
    let source = input
    async function prepare(stage, action) {
      try { return await action() } catch (cause) {
        if (typeof cause?.code === 'string' && cause.code) throw cause
        logger.warn?.('[worklog] 导入失败：' + stage + '；' + String(cause?.stack ?? cause))
        throw error('导入失败：' + stage + '（' + (cause?.name || 'Error') + '）', 'worklog-import', 500)
      }
    }
    if (input.fileBase64 !== undefined) {
      if (typeof input.fileBase64 !== 'string' || input.fileBase64.length > 14 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.fileBase64)) throw error('Excel文件过大或编码不合法')
      source = { ...await prepare('解析 Excel', () => parseWorkbook(Buffer.from(input.fileBase64, 'base64'), input)), rules: input.rules }
    }
    const directory = await prepare('读取禅道目录', catalog)
    const rules = await prepare('读取分配规则', () => input.rules && Object.keys(input.rules).length ? input.rules : store.getRules(current.site))
    const batch = await prepare('生成明细', () => buildDraft({ ...source, rules }, directory))
    for (const row of batch.rows) {
      // 上传表/JSON不是写入回执，不能把自报stage或taskId当成已核验事实。
      for (const key of ['taskId', 'stage', 'error', 'finishUncertain', 'estimate', 'consumed', 'actualHours', 'taskUrl', 'receiptOnly', 'legacy']) delete row[key]
    }
    batch.summary = summaryOf(batch.rows)
    return prepare('保存预览', () => store.create({ ...batch, state: 'draft', createdAt: stamp(), history: [] }))
  }
  async function edit(id, patch) {
    confirmations.delete(id)
    const batch = await batchOf(id)
    if (batch.state !== 'draft' || active.has(batch.site) || batch.rows.some(r => r.taskId)) throw error('已提交批次不可编辑；请恢复或查看回执', 'worklog-locked', 409)
    if (Number(patch.revision) !== batch.revision) throw error('草稿已变化，请刷新后重试', 'worklog-revision', 409)
    const before = clone(batch)
    const rulesChanged = patch.rules !== undefined && !isDeepStrictEqual(patch.rules, before.rules)
    if (rulesChanged) {
      if (!patch.rules || typeof patch.rules !== 'object' || Array.isArray(patch.rules)) throw error('工时规则格式不正确')
      batch.rules = clone(patch.rules)
    }
    if (patch.comment !== undefined) {
      if (typeof patch.comment !== 'string') throw error('提交备注必须为文本')
      batch.comment = patch.comment
    }
    if (patch.mode !== undefined) {
      if (!['create', 'complete'].includes(patch.mode)) throw error('不支持的提交模式')
      batch.mode = patch.mode
    }
    if (patch.timeConfirmed !== undefined) batch.timeConfirmed = patch.timeConfirmed === true
    if (patch.rows !== undefined) {
      if (!Array.isArray(patch.rows) || patch.rows.length > 500) throw error('每批最多可保存500条工作')
      const fields = ['date', 'work', 'name', 'projectId', 'projectName', 'executionId', 'assignedTo', 'type', 'hours', 'tripGroup', 'dateConfirmed', 'realStarted', 'finishedDate']
      const originals = new Map(batch.rows.map(r => [r.id, r]))
      const ids = new Set()
      batch.rows = patch.rows.map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw error('工作事项格式不正确')
        const existing = originals.get(raw.id), old = existing ?? originals.get(raw.splitFrom)
        let row
        if (old) {
          row = clone(old)
          if (!existing) { row.id = randomUUID(); row.sourceKey = old.sourceKey + '/split/' + row.id; delete row.manualTime }
        } else if (raw.newRow === true && !raw.splitFrom) {
          const id = randomUUID(), work = raw.work ?? '', date = raw.date ?? ''
          row = { id, sourceKey: 'manual:' + id, original: work, sourceRecord: { date, work }, submittedDate: date,
            date, work, dateConfirmed: true, projectId: null, executionId: null,
            assignedTo: batch.account, type: 'devel', hours: null }
        } else throw error('新事项需标明newRow；拆分项必须引用原事项splitFrom')
        if (ids.has(row.id)) throw error('重复工作行ID')
        ids.add(row.id)
        for (const key of fields) if (Object.hasOwn(raw, key)) row[key] = raw[key]
        for (const key of ['projectId', 'executionId']) row[key] = row[key] === '' || row[key] == null ? null : Number(row[key])
        row.hours = row.hours == null || row.hours === '' ? null : Number(row.hours)
        row.dateConfirmed = row.dateConfirmed === true
        const keptAutomaticName = old && old.name === old.date + ' ' + old.work && row.name === old.name
        if (!String(row.name ?? '').trim() || keptAutomaticName) row.name = (row.date + ' ' + row.work).trim()
        if (!existing && raw.realStarted && raw.finishedDate && (!old || raw.realStarted !== old.realStarted || raw.finishedDate !== old.finishedDate)) row.manualTime = true
        row.order = index
        return row
      })
    }
    // 只有规则/日期/工时更改时重排；手填起止可保留但验证同日与有效时长。
    const explicitTimes = new Map(batch.rows.filter(r => r.manualTime === true).map(r => [r.id, { realStarted: r.realStarted, finishedDate: r.finishedDate, manualTime: true }]))
    for (const r of (patch.rows ?? []).filter(r => {
      const old = before.rows.find(o => o.id === r.id)
      return old && Object.hasOwn(r, 'realStarted') && Object.hasOwn(r, 'finishedDate') && (old.manualTime === true || r.realStarted !== old.realStarted || r.finishedDate !== old.finishedDate)
    })) explicitTimes.set(r.id, { realStarted: r.realStarted, finishedDate: r.finishedDate, manualTime: true })
    delete batch.scheduleError
    delete batch.preparationErrors
    const timesBefore = new Map(batch.rows.map(r => [r.id, [r.realStarted, r.finishedDate]]))
    try {
      batch.rows = fillMissingHours(batch.rows, batch.rules)
      batch.rows = scheduleRows(batch.rows, batch.rules).map(r => ({ ...r, ...explicitTimes.get(r.id) }))
    } catch (e) { batch.scheduleError = e.message }
    if (batch.rows.some(r => JSON.stringify(timesBefore.get(r.id)) !== JSON.stringify([r.realStarted, r.finishedDate]))) batch.timeConfirmed = false
    // 非法草稿允许保存后继续修正，但非法规则不覆盖站点已保存规则。
    const saveSiteRules = rulesChanged && !validateDraft({ ...batch, rows: [] }).errors.some(e => /RULES|TIMEZONE|TIME_INVALID/.test(e.code ?? ''))
    batch.history.push({ at: stamp(), action: 'edit', before: { rows: before.rows, rules: before.rules, mode: before.mode, comment: before.comment }, revision: before.revision })
    confirmations.delete(id)
    await persist(batch, { saveSiteRules })
    return batch
  }
  async function allocate(id, revision) {
    const batch = await batchOf(id)
    if (batch.state !== 'draft' || batch.revision !== Number(revision) || batch.rows.some(r => r.taskId)) throw error('草稿已锁定或版本已变化', 'worklog-revision', 409)
    const rows = allocateHours(batch.rows, batch.rules)
    return edit(id, { revision, rows: rows.map(({ id, hours }) => ({ id, hours })) })
  }
  async function remoteScan(client, rows) {
    const tasks = []
    for (const eid of new Set(rows.map(r => Number(r.executionId)))) if (eid > 0) tasks.push(...await collectPages(q => client.listTasks(eid, q)))
    return tasks
  }
  async function preflight(id, revision) {
    // 重检失败也撤销旧授权，不允许保留上一次的绿灯。
    confirmations.delete(id)
    const batch = await batchOf(id)
    if (batch.revision !== Number(revision)) throw error('请刷新后预检', 'worklog-revision', 409)
    if (['running', 'completed', 'history'].includes(batch.state)) throw error('此批次不可提交', 'worklog-locked', 409)
    const validation = validateDraft(batch, { requireBindings: true })
    const errors = [...validation.errors], warnings = [...validation.warnings]
    const directory = await catalog()
    for (const row of batch.rows) {
      const add = message => errors.push({ rowId: row.id, code: 'worklog-binding', message })
      const project = directory.projects.find(p => Number(p.id) === Number(row.projectId) && !Number(p.deleted))
      const execution = directory.executions.find(e => Number(e.id) === Number(row.executionId) && !Number(e.deleted))
      if (!project) add('项目不存在或已删除')
      if (!execution || Number(execution.project) !== Number(row.projectId)) add('执行不属于所选项目')
      if (execution && ['closed', 'suspended', 'cancel'].includes(execution.status)) add('执行已关闭或暂停，不能自动调整其状态')
      if (execution && (row.date < execution.begin || row.date > execution.end)) warnings.push({ rowId: row.id, message: '工作日期超出执行计划范围；不自动修改执行，禅道可能拒绝' })
      if (!directory.users.some(u => u.account === row.assignedTo)) add('负责人不存在或无权查看')
      if (!types.has(row.type)) add('不支持的任务类型')
    }
    const seen = new Set()
    for (const row of batch.rows) { const key = [row.executionId, row.name].join(':'); if (seen.has(key)) errors.push({ rowId: row.id, message: '批内同执行下任务名称重复，请区分名称', code: 'worklog-duplicate' }); seen.add(key) }
    const client = await gateway.client()
    const tasks = errors.length ? [] : await remoteScan(client, batch.rows)
    const receipts = await store.listReceipts(batch.site)
    for (const row of batch.rows) {
      if (errors.length && !tasks.length) break
      const owned = tasks.filter(t => String(t.desc ?? '').includes(markerOf(batch, row)))
      const historical = receipts.flatMap(r => r.tasks ?? []).find(t => t.name === row.name && t.date === row.date && Number(t.project ?? t.projectId) === Number(row.projectId))
      const candidates = owned.length ? owned : historical ? tasks.filter(t => Number(t.id) === Number(historical.id ?? historical.taskId)) : []
      const conflict = tasks.find(t => t.name === row.name && !candidates.some(c => c.id === t.id))
      if (owned.length > 1 || conflict) errors.push({ rowId: row.id, code: 'worklog-duplicate', message: '已有同名或多重来源任务，禁止自动覆盖' })
      if (candidates.length === 1) {
        try {
          const task = await client.getTask(candidates[0].id)
          const wantsComplete = batch.mode === 'complete'
          verifyTask(task, row, batch, { complete: wantsComplete && task.status === 'done', owned: owned.length > 0 })
          if (wantsComplete && task.status !== 'done' && (!owned.length || Number(task.consumed) !== 0)) throw error('已有任务未完成或已有耗时，不可自动覆盖', 'worklog-mismatch', 409)
          if (row.taskId && Number(row.taskId) !== Number(task.id)) throw error('本地回执编号与来源任务冲突', 'worklog-mismatch', 409)
          row.taskId = task.id; row.legacy = owned.length === 0
          row.estimate = Number(task.estimate); row.consumed = Number(task.consumed)
          row.taskUrl = batch.site + '/task-view-' + task.id + '.html'
          if (!wantsComplete || task.status === 'done') row.stage = 'skipped'
          else if (!row.finishUncertain && row.stage !== 'finishing' && row.stage !== 'uncertain') row.stage = 'created'
        } catch (e) { errors.push({ rowId: row.id, code: e.code, message: e.message }) }
      }
      if (row.taskId && !candidates.length) {
        errors.push({ rowId: row.id, code: 'worklog-mismatch', message: '本地已有任务编号，但完整列表未找到来源匹配；禁止重新创建' })
      }
      if (['creating', 'uncertain'].includes(row.stage) && !row.taskId && !candidates.length) errors.push({ rowId: row.id, code: 'worklog-uncertain', message: '上次创建结果不明确，尚未找到来源任务；禁止盲目重试' })
    }
    await persist(batch)
    let confirmationToken
    if (!errors.length) {
      confirmationToken = randomUUID()
      confirmations.set(id, { token: confirmationToken, revision: batch.revision, digest: hash(batch.rows), mode: batch.mode, generation: gateway.getIdentityGeneration?.(), expires: Date.now() + 10 * 60_000 })
    }
    return { batch, errors, warnings, summary: batch.summary, confirmationToken }
  }
  function creationBody(row, batch) {
    const description = [
      '<p>' + markerOf(batch, row) + '</p>',
      '<p>工作日期：' + esc(row.date) + '；原提交日期：' + esc(row.submittedDate) + '</p>',
      '<p>原事项：' + esc(row.original) + '</p>',
    ]
    if (batch.mode === 'complete') description.push('<p>实际耗时及起止时刻按已确认的安排补录。</p>')
    else if (batch.comment.trim()) description.push('<p>提交备注：' + esc(batch.comment) + '</p>')
    return { executionID: row.executionId, name: row.name, assignedTo: row.assignedTo, type: row.type,
      estimate: row.hours, estStarted: row.date, deadline: row.date, desc: description.join('') }
  }
  async function run(batch) {
    try {
      for (const row of batch.rows) {
        sameIdentity(batch)
        if (batch.pauseRequested) { batch.state = 'paused'; break }
        if (terminal.has(row.stage)) continue
        const client = await gateway.client()
        try {
          if (!row.taskId) {
            // 预检与提交可能相隔数分钟；在站点锁内重新查重，旧token不等于旧列表可信。
            const latest = await remoteScan(client, [row])
            sameIdentity(batch)
            const owned = latest.filter(t => String(t.desc ?? '').includes(markerOf(batch, row)))
            const nameConflict = latest.find(t => t.name === row.name && !owned.some(o => Number(o.id) === Number(t.id)))
            if (owned.length > 1 || nameConflict) throw error('写入前发现同名/多重来源任务，已暂停避免重复创建', 'worklog-duplicate', 409)
            if (owned.length === 1) {
              const existing = await client.getTask(owned[0].id)
              verifyTask(existing, row, batch, { complete: batch.mode === 'complete' && existing.status === 'done' })
              row.taskId = existing.id
              row.estimate = Number(existing.estimate); row.consumed = Number(existing.consumed)
              row.taskUrl = batch.site + '/task-view-' + existing.id + '.html'
              if (batch.mode !== 'complete' || existing.status === 'done') { row.stage = 'skipped'; await persist(batch); continue }
              row.stage = 'created'; await persist(batch)
            }
          }
          if (!row.taskId) {
            if (['creating', 'uncertain'].includes(row.stage)) {
              const tasks = await remoteScan(client, [row])
              const matches = tasks.filter(t => String(t.desc ?? '').includes(markerOf(batch, row)))
              if (matches.length !== 1) throw error('上次创建结果未确认，暂停以防重复创建', 'worklog-uncertain', 409)
              row.taskId = matches[0].id
            } else {
              row.stage = 'creating'; await persist(batch)
              try {
                sameIdentity(batch)
                const created = await client.createTask(creationBody(row, batch))
                if (!Number.isSafeInteger(Number(created.id)) || Number(created.id) <= 0) throw error('创建响应没有任务编号', 'worklog-uncertain', 502)
                row.taskId = Number(created.id)
              } catch (e) {
                if (!ambiguous(e) && e.code !== 'worklog-uncertain') { row.stage = 'failed'; throw e }
                const matches = (await remoteScan(client, [row])).filter(t => String(t.desc ?? '').includes(markerOf(batch, row)))
                if (matches.length !== 1) { row.stage = 'uncertain'; throw error('创建可能已生效，但未能确认；已暂停，禁止直接重试', 'worklog-uncertain', 409) }
                row.taskId = matches[0].id
              }
            }
            row.stage = 'created'; await persist(batch)
          }
          let task = await client.getTask(row.taskId)
          verifyTask(task, row, batch)
          sameIdentity(batch)
          if (batch.mode === 'complete') {
            if (task.status !== 'done') {
              if (row.stage === 'finishing' || row.finishUncertain) throw error('上次完成请求结果未确认；不可重复登记实际耗时', 'worklog-uncertain', 409)
              if (Number(task.consumed) !== 0) throw error('任务已有实际耗时，禁止重复累计', 'worklog-mismatch', 409)
              // 独立持久化完成意图：成功后回读超时/重启也不得丢失已发请求的事实。
              row.stage = 'finishing'; row.finishUncertain = true; await persist(batch)
              try {
                sameIdentity(batch)
                await client.finishTask(row.taskId, { currentConsumed: row.hours, consumed: row.hours, assignedTo: row.assignedTo,
                  realStarted: row.realStarted, finishedDate: row.finishedDate,
                  comment: batch.comment })
              } catch (e) {
                if (!ambiguous(e)) { row.stage = 'created'; delete row.finishUncertain; throw e }
                row.finishUncertain = true
                // 完成可能已写入，只允许回读核实，不能再发一次完成。
              }
              task = await client.getTask(row.taskId)
            }
            verifyTask(task, row, batch, { complete: true })
          }
          row.estimate = Number(task.estimate); row.consumed = Number(task.consumed)
          row.taskUrl = batch.site + '/task-view-' + row.taskId + '.html'
          row.stage = 'verified'; delete row.error; delete row.finishUncertain; await persist(batch)
        } catch (e) {
          row.error = { code: e.code ?? 'worklog-error', message: e.message }
          if (['creating', 'finishing'].includes(row.stage)) row.stage = 'uncertain'
          batch.state = 'paused'; await persist(batch); return
        }
      }
      if (batch.state === 'running') batch.state = 'completed'
      await persist(batch)
    } catch (e) {
      batch.state = 'paused'; batch.error = { code: e.code ?? 'worklog-error', message: e.message }
      await persist(batch)
    }
  }
  async function submit(id, body) {
    const batch = await batchOf(id), permit = confirmations.get(id)
    if (active.has(batch.site)) throw error('本站点已有批次在运行，请等待或暂停', 'worklog-busy', 409)
    if (!permit || permit.token !== body.confirmationToken || permit.revision !== Number(body.revision) || permit.revision !== batch.revision || permit.digest !== hash(batch.rows) || permit.expires < Date.now() || permit.mode !== batch.mode || permit.generation !== gateway.getIdentityGeneration?.()) throw error('确认已过期或草稿已变化，请重新预检', 'worklog-confirmation', 409)
    if (body.confirmWrite !== true || (batch.mode === 'complete' && (body.confirmActual !== true || batch.timeConfirmed !== true))) throw error('请明确确认写入和实际耗时补录', 'worklog-confirmation', 409)
    if (!['draft', 'paused', 'failed'].includes(batch.state)) throw error('此批次不可提交', 'worklog-locked', 409)
    const invalid = validateDraft(batch, { requireBindings: true })
    if (invalid.errors.length) throw error(invalid.errors.map(e => e.message).join('；'))
    confirmations.delete(id)
    batch.state = 'running'; batch.pauseRequested = false
    batch.history.push({ at: stamp(), action: 'confirmed-submit', mode: batch.mode, actual: body.confirmActual === true, timeRule: batch.rules })
    const entry = { batch, generation: gateway.getIdentityGeneration?.(), promise: null }
    active.set(batch.site, entry)
    let ownership
    try {
      ownership = await lease?.acquire('site:' + batch.site)
      sameIdentity(batch)
      await persist(batch)
    } catch (e) { await ownership?.release(); active.delete(batch.site); throw e }
    entry.promise = run(batch).catch(e => logger.warn?.('[worklog] 批次保存失败：' + e.message)).finally(async () => {
      try { await ownership?.release() } finally { active.delete(batch.site) }
    })
    return clone(batch)
  }
  async function pause(id, revision) {
    const batch = await batchOf(id), entry = active.get(batch.site)
    if (!entry || entry.batch.id !== id) return batch
    if (!Number.isSafeInteger(Number(revision)) || Number(revision) < 1 || Number(revision) > batch.revision) throw error('暂停请求版本不合法', 'worklog-revision', 409)
    entry.batch.pauseRequested = true
    return clone(entry.batch)
  }
  async function importReceipt(receipt) {
    const current = identity()
    if (!receipt || !Array.isArray(receipt.tasks) || !receipt.tasks.length || receipt.tasks.length > 500) throw error('回执必须包含1–500条任务')
    if (normalizeSiteUrl(receipt.site) !== current.site || (receipt.account && receipt.account !== current.account)) throw error('回执站点或账号与当前登录不一致')
    const ids = new Set()
    const rows = receipt.tasks.map((t, i) => {
      const taskId = Number(t.id ?? t.taskId), hours = Number(t.hours)
      if (!Number.isSafeInteger(taskId) || taskId <= 0 || ids.has(taskId)) throw error('回执任务编号不合法或重复')
      ids.add(taskId)
      return { id: randomUUID(), sourceKey: t.sourceKey ?? t.marker ?? 'receipt:' + taskId, date: t.date, dateConfirmed: true,
        submittedDate: t.submitted ?? t.date, original: t.original ?? t.name, work: t.work ?? t.name, name: t.name,
        projectId: Number(t.project ?? t.projectId), projectName: t.projectName, executionId: Number(t.execution ?? t.executionId),
        hours, assignedTo: t.assignedTo ?? current.account, type: t.type ?? 'devel', realStarted: t.realStarted, finishedDate: t.finishedDate,
        taskId, stage: 'skipped', receiptOnly: true, receiptVerified: t.verified === true || t.status === 'done', order: i,
        estimate: Number(t.estimate ?? hours), consumed: t.consumed ?? (t.status === 'done' || t.verified === true ? hours : null),
        taskUrl: current.site + '/task-view-' + taskId + '.html', fieldNature: '历史回执导入值；仅本地展示，未由本次导入执行远端回读或写入' }
    })
    const batch = buildDraft({ rows, sourceName: '历史回执', rules: await store.getRules(current.site) }, current)
    batch.rows = rows; batch.state = 'history'; batch.summary = summaryOf(rows); batch.history = [{ at: stamp(), action: 'receipt-import-local-only' }]
    if (typeof receipt.comment === 'string') batch.comment = receipt.comment
    const validation = validateDraft({ ...batch, mode: 'create' })
    if (validation.errors.length) throw error('历史回执数据错误：' + validation.errors.map(e => e.message).join('；'))
    await store.saveReceipt({ ...receipt, site: current.site, account: current.account })
    return store.create(batch)
  }
  return {
    catalog, saveRules, importDraft, edit, allocate, preflight, submit, pause, importReceipt,
    async list() {
      const current = identity()
      const batches = await store.list(current)
      return { batches: batches.map(({ id, revision, site, account, source, state, summary, createdAt, updatedAt }) => ({ id, revision, site, account, source, state, summary, createdAt, updatedAt })) }
    },
    get: batchOf,
    async receipt(id, format) {
      const batch = await batchOf(id)
      if (format === 'xlsx') return exportWorkbook(batch)
      return { version: 1, site: batch.site, account: batch.account, source: batch.source, state: batch.state, summary: batch.summary, rules: batch.rules, comment: batch.comment,
        tasks: batch.rows.map(r => ({ ...r, id: r.taskId ?? null, project: r.projectId, execution: r.executionId, verified: r.receiptOnly ? r.receiptVerified === true : terminal.has(r.stage), url: r.taskId ? batch.site + '/task-view-' + r.taskId + '.html' : null })) }
    },
    async drain() { await Promise.all([...active.values()].map(e => e.promise)) },
  }
}
