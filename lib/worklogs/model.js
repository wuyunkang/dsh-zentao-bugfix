import { createHash } from 'node:crypto'

export const DEFAULT_RULES = Object.freeze({ dailyHours: 8, step: 0.5, tripMinHours: 4, timeZone: 'Asia/Shanghai', startTime: '09:00', breakStart: '12:00', breakEnd: '13:00', mappings: Object.freeze([{ keywords: ['tribon', 'tribin', '下水'], projectName: '船舶下水仿真' }, { keywords: ['舟山'], projectName: '舟山易制造' }, { keywords: ['瑞佑'], projectName: '瑞佑3D数字孪生' }]) })
const clone = value => structuredClone(value)
const text = value => value == null ? '' : String(value).trim()
const fail = (code, message) => { const error = new Error(message); error.code = code; throw error }
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
const pad = value => String(value).padStart(2, '0')
function dateOf(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`
  const match = text(value).match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日|\b|T|\s)/)
  return match ? `${match[1]}-${pad(match[2])}-${pad(match[3])}` : text(value)
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false
  const [y, m, d] = value.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return y >= 1000 && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}
function normalizedRules(rules = {}) { return { ...clone(DEFAULT_RULES), ...clone(rules) } }
function checkRules(rules) {
  if (!(rules.dailyHours > 0) || !Number.isFinite(rules.dailyHours) || rules.step !== 0.5 || !(rules.tripMinHours >= 0) || !Number.isFinite(rules.tripMinHours) || !Number.isInteger(rules.dailyHours / rules.step) || !Number.isInteger(rules.tripMinHours / rules.step)) fail('RULES_INVALID', '每日工时和船厂下限必须为非负半小时粒度，step必须为0.5')
  try { new Intl.DateTimeFormat('en-US', { timeZone: rules.timeZone }).format() } catch { fail('TIMEZONE_INVALID', '时区必须为有效IANA时区') }
  for (const key of ['startTime', 'breakStart', 'breakEnd']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(rules[key])) fail('TIME_INVALID', `${key}必须为HH:mm`)
  if (minutes(rules.breakEnd) <= minutes(rules.breakStart)) fail('TIME_INVALID', '午休结束必须晚于开始')
  if (!Array.isArray(rules.mappings)) fail('RULES_INVALID', 'mappings必须为数组')
  for (const mapping of rules.mappings) if (!mapping || typeof mapping !== 'object' || !Array.isArray(mapping.keywords) || !mapping.keywords.length || mapping.keywords.some(k => typeof k !== 'string' || !k.trim()) || typeof mapping.projectName !== 'string' || !mapping.projectName.trim()) fail('RULES_INVALID', '每条映射需非空关键词数组和项目名称')
}
function minutes(time) { const [h, m] = time.split(':').map(Number); return h * 60 + m }
function dayGroups(rows) { const groups = new Map(); for (const row of rows) { const group = groups.get(row.date) || []; group.push(row); groups.set(row.date, group) } return groups }

/** 纯函数：以同一天、同一tripGroup为一项船厂下限，拆项不会重复计下限。 */
export function allocateHours(rows, rules = {}) { return distributeHours(rows, rules) }
export function fillMissingHours(rows, rules) {
  return rows.some(row => row.hours == null) ? distributeHours(rows, rules, true) : rows
}

function shareUnits(units, rows, remaining) {
  while (rows.length && remaining > 0) {
    const sizes = rows.map(row => units.get(row.id))
    const smallest = Math.min(...sizes)
    const group = rows.filter(row => units.get(row.id) === smallest)
    const next = Math.min(...sizes.filter(size => size > smallest))
    const rounds = Math.min(next - smallest, Math.floor(remaining / group.length))
    if (rounds === 0) {
      for (const row of group.slice(0, remaining)) units.set(row.id, smallest + 1)
      break
    }
    for (const row of group) units.set(row.id, smallest + rounds)
    remaining -= rounds * group.length
  }
}

function distributeHours(rows, rules = {}, preserveExisting = false) {
  rules = normalizedRules(rules); checkRules(rules)
  const result = clone(rows)
  const ids = new Set()
  for (const row of result) { if (!row?.id || ids.has(row.id)) fail('ROW_ID_DUPLICATE', '事项ID缺失或重复'); ids.add(row.id) }
  for (const [date, day] of dayGroups(result)) {
    if (!validDate(date)) fail('DATE_INVALID', '工作日期不合法')
    const tripGroups = new Map()
    for (const row of day) {
      if (row.hours != null && (!Number.isFinite(row.hours) || row.hours < 0 || !Number.isInteger(row.hours / rules.step))) fail('HOURS_INVALID', '工时必须为非负半小时数')
      if (row.tripGroup) { const group = tripGroups.get(row.tripGroup) || []; group.push(row); tripGroups.set(row.tripGroup, group) }
    }
    // 每项至少半小时；船厂组保留输入中高于下限的建议值。
    const fixed = row => preserveExisting && row.hours != null
    const units = new Map(day.map(row => [row.id, fixed(row) ? row.hours / rules.step : 1]))
    for (const group of tripGroups.values()) {
      for (const row of group) if (!fixed(row)) units.set(row.id, Math.max(1, (row.hours || 0) / rules.step))
      const rest = rules.tripMinHours / rules.step - group.reduce((sum, row) => sum + units.get(row.id), 0)
      shareUnits(units, group.filter(row => !fixed(row)), rest)
    }
    const left = rules.dailyHours / rules.step - [...units.values()].reduce((a, b) => a + b, 0)
    const ordinary = day.filter(row => !row.tripGroup && !fixed(row))
    const recipients = ordinary.length ? ordinary : day.filter(row => !fixed(row))
    shareUnits(units, recipients, left)
    for (const row of day) row.hours = units.get(row.id) * rules.step
  }
  return result
}

// 只输出业务日期字符串，不把本地日期序列化成UTC日期。可改固定偏移IANA时区；有夏令时的年份明确阻止。
function assertStableZone(date, zone) {
  const year = Number(date.slice(0, 4))
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
  const offsets = new Set(Array.from({ length: 12 }, (_, month) => formatter.formatToParts(new Date(Date.UTC(year, month, 15, 12))).find(p => p.type === 'timeZoneName').value))
  if (offsets.size !== 1) fail('DST_UNSUPPORTED', `${zone}在${year}年有夏令时/偏移变化，请选择无歧义时区或人工确认时间`)
}
export function scheduleRows(rows, rules = {}) {
  rules = normalizedRules(rules); checkRules(rules)
  const result = clone(rows)
  const ids = new Set()
  for (const row of result) { if (!row?.id || ids.has(row.id)) fail('ROW_ID_DUPLICATE', '事项ID缺失或重复'); ids.add(row.id) }
  for (const [date, day] of dayGroups(result)) {
    if (!validDate(date)) fail('DATE_INVALID', '工作日期不合法')
    assertStableZone(date, rules.timeZone)
    let cursor = minutes(rules.startTime)
    const pause = minutes(rules.breakStart), resume = minutes(rules.breakEnd)
    const stamp = value => `${date} ${pad(Math.floor(value / 60))}:${pad(value % 60)}:00`
    for (const row of day) {
      if (!Number.isFinite(row.hours) || row.hours <= 0 || !Number.isInteger(row.hours * 2)) fail('HOURS_INVALID', '排程工时必须为正半小时数')
      if (cursor >= pause && cursor < resume) cursor = resume
      const start = cursor
      let end = cursor + row.hours * 60
      if (cursor < pause && end > pause) end += resume - pause
      if (end >= 1440) fail('SCHEDULE_OVERFLOW', `${date}工时排程超出业务日期`)
      row.realStarted = stamp(start); row.finishedDate = stamp(end); cursor = end
    }
  }
  return result
}

const fields = { date: ['日期', '工作日期'], submittedDate: ['原提交日期', '提交日期', '提交时间'], work: ['工作内容', '今日工作内容'], projectName: ['禅道项目', '项目'], projectId: ['禅道项目ID', '项目ID'], hours: ['建议工时（小时）', '建议工时(小时)', '建议工时', '工时'], sourceNumber: ['原日志序号', '序号'], itemNumber: ['原事项序号'], originalItem: ['原事项内容'] }
function field(row, key, columnMap = {}) {
  const mapped = columnMap[key]
  if (mapped != null && row[mapped] != null) return row[mapped]
  if (row[key] != null) return row[key]
  for (const alias of fields[key] || []) if (row[alias] != null) return row[alias]
  return undefined
}
function inputRows(input) {
  if (Array.isArray(input.rows)) return input.rows
  const source = text(input.text)
  if (!source) return []
  if (source.startsWith('[')) { let rows; try { rows = JSON.parse(source) } catch { fail('INPUT_INVALID', 'JSON数组格式错误') } if (!Array.isArray(rows)) fail('INPUT_INVALID', '请输入JSON数组'); return rows }
  const records = [], cells = []; let cell = '', quoted = false
  const tsv = source.replace(/^\uFEFF/, '')
  for (let index = 0; index < tsv.length; index++) {
    const character = tsv[index]
    if (character === '"') {
      if (quoted && tsv[index + 1] === '"') { cell += '"'; index++ }
      else if (quoted || cell === '') quoted = !quoted
      else cell += character
    } else if (!quoted && (character === '\t' || character === '\n' || character === '\r')) {
      cells.push(cell); cell = ''
      if (character !== '\t') { if (cells.some(value => value.trim())) records.push(cells.splice(0)); else cells.length = 0; if (character === '\r' && tsv[index + 1] === '\n') index++ }
    } else cell += character
  }
  if (quoted) fail('INPUT_INVALID', 'TSV引号未闭合')
  cells.push(cell); if (cells.some(value => value.trim())) records.push(cells)
  const headers = records.shift()?.map(text) || []
  if (!headers.length || headers.some(header => !header) || new Set(headers).size !== headers.length) fail('INPUT_INVALID', 'TSV表头为空或重复')
  return records.map(record => { if (record.length !== headers.length) fail('INPUT_INVALID', 'TSV数据列数与表头不一致'); return Object.fromEntries(record.map((value, i) => [headers[i], value])) })
}
function splitNumbered(work) {
  const pattern = /(?:^|\n|[；;]\s*|[ \t]+)(\d+)\s*[、.．)）]\s*/g
  const matches = [...work.matchAll(pattern)]
  const prefix = matches.length ? work.slice(0, matches[0].index).trim() : ''
  if (!matches.length || (prefix && !/^补\s*\d{1,2}(?:日|号)?\s*[:：]?\s*$/.test(prefix))) return [{ number: '1', work }]
  return matches.map((match, i) => ({ number: match[1], work: work.slice(match.index + match[0].length, matches[i + 1]?.index ?? work.length).trim() })).filter(item => item.work)
}
function positiveId(value) { return value != null && text(value) !== '' && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null }

export function buildDraft(input, { site = '', account = '', projects = [], executions = [], users = [] } = {}) {
  if (!input || typeof input !== 'object') fail('INPUT_INVALID', '导入内容必须为对象')
  const rules = normalizedRules(input.rules), sourceName = text(input.sourceName) || '日志导入'
  projects = Array.isArray(projects) ? projects : projects?.items || []
  executions = Array.isArray(executions) ? executions : executions?.items || []
  users = Array.isArray(users) ? users : users?.items || []
  checkRules(rules)
  const sourceRows = inputRows(input), rows = [], sourceKeys = new Set()
  sourceRows.forEach((original, index) => {
    if (!original || typeof original !== 'object' || Array.isArray(original)) fail('INPUT_INVALID', '每条日志必须为对象')
    const get = key => field(original, key, input.columnMap)
    const work = text(get('work')); if (!work) return
    const baseDate = dateOf(get('date')), suppliedSubmission = dateOf(get('submittedDate'))
    const submittedDate = validDate(suppliedSubmission) ? suppliedSubmission : baseDate
    const referenceDate = submittedDate || baseDate
    const sourceNumber = text(get('sourceNumber')) || String(index + 1)
    const alreadySplit = get('itemNumber') != null || get('originalItem') != null || Object.hasOwn(original, '工作内容') || original.sourceKey || original.id
    const items = alreadySplit ? [{ number: text(get('itemNumber')) || '1', work }] : splitNumbered(work)
    for (const item of items) {
      const sourceKey = text(original.sourceKey) || `${sourceName}:row:${index + 1}:log:${sourceNumber}:item:${item.number}:source:${hash(JSON.stringify({ date: baseDate, submittedDate, work, item: item.work }))}`
      if (sourceKeys.has(sourceKey)) fail('SOURCE_KEY_DUPLICATE', '来源事项标识重复'); sourceKeys.add(sourceKey)
      let date = baseDate, dateConfirmed = original.dateConfirmed ?? true, dateCandidates
      const supplement = work.match(/补\s*(\d{1,2})(?:日|号)?/)
      if (supplement && validDate(referenceDate)) {
        const day = Number(supplement[1]), [year, month, submittedDay] = referenceDate.split('-').map(Number)
        dateConfirmed = false
        const candidate = `${year}-${pad(month)}-${pad(day)}`
        if (day <= submittedDay) { date = candidate; dateCandidates = [candidate] }
        else {
          const previous = new Date(Date.UTC(year, month - 2, 1))
          dateCandidates = [`${previous.getUTCFullYear()}-${pad(previous.getUTCMonth() + 1)}-${pad(day)}`, candidate].filter(validDate)
        }
      }
      const lower = item.work.toLowerCase()
      const mappings = rules.mappings.filter(mapping => mapping.keywords?.some(keyword => lower.includes(String(keyword).toLowerCase())))
      const mappedNames = [...new Set(mappings.map(mapping => mapping.projectName))]
      const explicitProject = text(get('projectName'))
      const projectName = explicitProject || (mappedNames.length === 1 ? mappedNames[0] : '其他(无项目归属)')
      const matchingNames = explicitProject ? [explicitProject] : mappedNames.length ? mappedNames : ['其他']
      const candidates = projects.filter(project => matchingNames.some(name => project.name === name || text(project.name).includes(name))).map(project => ({ id: positiveId(project.id), name: project.name })).filter(project => project.id)
      const rawId = get('projectId')
      const projectId = positiveId(rawId) || (candidates.length === 1 && (explicitProject || mappedNames.length <= 1) ? candidates[0].id : null)
      const executionCandidates = projectId ? executions.filter(execution => positiveId(execution.projectId ?? execution.project?.id ?? execution.project) === projectId && positiveId(execution.id)) : []
      const executionId = positiveId(original.executionId) || (executionCandidates.length === 1 ? positiveId(executionCandidates[0].id) : null)
      const rawHours = get('hours')
      const tripText = text(get('originalItem') ?? item.work)
      const tripGroup = text(original.tripGroup) || (/(?:去|到|赴|前往|出差)[^。；;\n]{0,20}船厂/.test(tripText) ? `trip-${hash(JSON.stringify({ sourceName, date, submittedDate, sourceNumber, itemNumber: item.number, original: tripText }))}` : '')
      rows.push({ ...clone(original), id: text(original.id) || `wl-${hash(sourceKey)}`, sourceKey, sourceRow: index + 1, sourceNumber, itemNumber: item.number, date, submittedDate, original: clone(original.original ?? get('originalItem') ?? work), sourceRecord: clone(original.sourceRecord ?? original), work: item.work, name: text(original.name) || `${date} ${item.work}`, projectId, projectName, projectCandidates: candidates, executionId, assignedTo: text(original.assignedTo) || account, type: text(original.type) || 'devel', hours: rawHours == null || text(rawHours) === '' ? null : Number(rawHours), tripGroup, dateConfirmed: dateConfirmed === true || dateConfirmed === 1 || dateConfirmed === 'true' || dateConfirmed === '1', ...(dateCandidates ? { dateCandidates } : {}), realStarted: text(original.realStarted), finishedDate: text(original.finishedDate) })
    }
  })
  if (rows.length > 500) fail('TASK_LIMIT', '导入拆分后最多500项任务')
  const batch = { version: 1, revision: 1, site, account, source: { name: sourceName, rowCount: sourceRows.length, ...(input.source || {}) }, rules, rows, mode: 'create', comment: '', timeConfirmed: false, state: 'draft', history: [] }
  try {
    // 已拆表的显式工时属于用户确认过的分配，绝不被每日目标重写。
    batch.rows = fillMissingHours(rows, rules)
    batch.rows = scheduleRows(batch.rows, rules)
  } catch (error) { batch.preparationErrors = [{ code: error.code || 'PREPARATION_FAILED', message: error.message }] }
  return batch
}

export function summaryOf(rows) {
  const dates = [...new Set(rows.map(row => row.date))].sort()
  const byDate = dates.map(date => { const day = rows.filter(row => row.date === date); return { date, count: day.length, hours: day.reduce((sum, row) => sum + (Number.isFinite(row.hours) ? row.hours : 0), 0) } })
  const projects = new Map()
  for (const row of rows) {
    const key = `${row.projectId ?? ''}:${row.projectName || ''}`
    const project = projects.get(key) || { projectId: row.projectId ?? null, projectName: row.projectName || '其他(无项目归属)', count: 0, hours: 0 }
    project.count++; project.hours += Number.isFinite(row.hours) ? row.hours : 0; projects.set(key, project)
  }
  return { count: rows.length, taskCount: rows.length, days: dates.length, dayCount: dates.length, hours: byDate.reduce((sum, day) => sum + day.hours, 0), totalHours: byDate.reduce((sum, day) => sum + day.hours, 0), dates: dates.length, dateList: dates, byDate, byProject: [...projects.values()], unboundCount: rows.filter(row => !row.projectId || !row.executionId).length, unconfirmedCount: rows.filter(row => !row.dateConfirmed).length }
}
export function validateDraft(batch, { requireBindings = false } = {}) {
  const errors = [], warnings = [], add = (code, message, rowId) => errors.push({ ...(rowId ? { rowId } : {}), code, message })
  const requireTimes = requireBindings && batch?.mode === 'complete'
  const rawRows = Array.isArray(batch?.rows) ? batch.rows : []
  const rows = rawRows.filter(row => row && typeof row === 'object' && !Array.isArray(row))
  if (!batch || batch.version !== 1 || !Array.isArray(batch.rows) || rows.length !== rawRows.length) add('SCHEMA_INVALID', '草稿版本或rows无效')
  if (!rows.length) add('EMPTY_BATCH', '没有可提交的工作事项')
  if (rows.length > 500) add('TASK_LIMIT', '最多500项任务')
  const rules = normalizedRules(batch?.rules)
  try { checkRules(rules) } catch (error) { add(error.code, error.message) }
  const ids = new Set(), sourceKeys = new Set()
  for (const row of rows) {
    if (!row.id || ids.has(row.id)) add('ROW_ID_DUPLICATE', '事项ID缺失或重复', row.id); ids.add(row.id)
    if (!row.sourceKey || sourceKeys.has(row.sourceKey)) add('SOURCE_KEY_DUPLICATE', '来源标识缺失或重复，人工拆项需独立来源标识', row.id); sourceKeys.add(row.sourceKey)
    if (!validDate(row.date)) add('DATE_INVALID', '工作日期不合法', row.id)
    if (row.submittedDate && !validDate(row.submittedDate)) add('SUBMITTED_DATE_INVALID', '源提交日期不合法', row.id)
    if (!row.dateConfirmed) (requireBindings ? add : (code, message, rowId) => warnings.push({ code, message, rowId }))('DATE_UNCONFIRMED', '补录工作日期需人工确认，不自动猜月份', row.id)
    if (!text(row.work) || !text(row.name)) add('WORK_EMPTY', '工作内容及任务名不能为空', row.id)
    if (!Number.isFinite(row.hours) || row.hours <= 0 || !Number.isInteger(row.hours * 2)) add('HOURS_INVALID', '工时必须为正半小时数', row.id)
    for (const key of ['projectId', 'executionId']) if (row[key] !== null && !positiveId(row[key])) add('BINDING_INVALID', `${key}必须为正整数或null`, row.id)
    if (requireBindings && (!row.projectId || !row.executionId || !text(row.assignedTo))) add('BINDING_REQUIRED', '需绑定项目、执行及指派账号', row.id)
    const validStamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value) && value.startsWith(row.date)
    if (requireTimes && (!validStamp(row.realStarted) || !validStamp(row.finishedDate) || row.realStarted >= row.finishedDate)) add('SCHEDULE_INVALID', '起止时间必须为同一业务日期的有效顺序', row.id)
    else if (requireTimes && row.realStarted && row.finishedDate) {
      const start = minutes(row.realStarted.slice(11, 16)) * 60 + Number(row.realStarted.slice(17, 19)), end = minutes(row.finishedDate.slice(11, 16)) * 60 + Number(row.finishedDate.slice(17, 19))
      const overlap = Math.max(0, Math.min(end, minutes(rules.breakEnd) * 60) - Math.max(start, minutes(rules.breakStart) * 60))
      if (Math.abs((end - start - overlap) / 3600 - row.hours) > 1e-8) add('SCHEDULE_HOURS_MISMATCH', '起止时间扣除午休后与工时不一致', row.id)
    }
    if (row.dateCandidates && (!Array.isArray(row.dateCandidates) || !row.dateCandidates.length || row.dateCandidates.some(candidate => !validDate(candidate)))) add('DATE_CANDIDATE_INVALID', '补录日期没有合法候选，请修改', row.id)
  }
  for (const [date, day] of dayGroups(rows)) {
    const groups = new Set(day.map(row => row.tripGroup).filter(Boolean))
    for (const group of groups) if (day.filter(row => row.tripGroup === group).reduce((s, row) => s + (row.hours || 0), 0) < rules.tripMinHours) add('TRIP_MIN_HOURS', `${date}船厂事项组工时不足${rules.tripMinHours}`)
    const sorted = day.filter(row => row.realStarted && row.finishedDate).sort((a, b) => a.realStarted.localeCompare(b.realStarted))
    for (let i = 1; requireTimes && i < sorted.length; i++) if (sorted[i].realStarted < sorted[i - 1].finishedDate) add('SCHEDULE_OVERLAP', '同一天事项时间重叠', sorted[i].id)
    if (validDate(date)) try { assertStableZone(date, rules.timeZone) } catch (error) { add(error.code || 'TIMEZONE_INVALID', error.message) }
  }
  if (requireTimes && !batch?.timeConfirmed) add('TIME_UNCONFIRMED', '完成模式提交前必须确认时间安排')
  return { errors, warnings, summary: summaryOf(rows) }
}
