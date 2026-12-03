import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RULES, buildDraft, validateDraft, allocateHours, scheduleRows, summaryOf } from '../lib/worklogs/model.js'
const draft = (rows, options = {}, rules = {}) => buildDraft({ rows, sourceName: '日报', rules }, { site: 'https://zentao.example', account: 'alice', ...options })
const item = (work, date = '2026-10-13', extra = {}) => ({ 日期: date, 今日工作内容: work, ...extra })

test('原日报编号拆分忽略空编号，来源稳定、原文不变', () => {
  const input = [item('1、Tribon下水仿真\n2、\n3、瑞佑平台修复')]
  const a = draft(input), b = draft(input)
  assert.equal(a.rows.length, 2)
  assert.deepEqual(a.rows.map(row => row.id), b.rows.map(row => row.id))
  assert.equal(a.rows[0].projectName, '船舶下水仿真')
  assert.equal(a.rows[1].projectName, '瑞佑3D数字孪生')
  assert.equal(a.rows[0].original, input[0].今日工作内容)
  assert.equal(a.rows[0].sourceRecord.今日工作内容, input[0].今日工作内容)
  assert.equal(a.rows[0].hours, 4)
  assert.equal(a.rows[0].assignedTo, 'alice')
  assert.equal(a.rows[0].realStarted, '2026-10-13 09:00:00')
  assert.equal(a.rows[0].finishedDate, '2026-10-13 14:00:00')
  assert.equal(a.rows[1].finishedDate, '2026-10-13 18:00:00')
  assert.deepEqual(validateDraft(a).errors, [])
})
test('无明确编号不乱拆，JSON及TSV入口与已拆表兼容', () => {
  assert.equal(draft([item('开发功能；写测试；检查结果')]).rows.length, 1)
  const tsv = buildDraft({ text: '日期\t工作内容\t禅道项目\t建议工时（小时）\n2026-10-13\ttribin\t船舶下水仿真\t8', sourceName: '已拆' })
  assert.equal(tsv.rows.length, 1)
  assert.equal(tsv.rows[0].hours, 8)
  assert.equal(buildDraft({ text: JSON.stringify([item('1、a\n2、b')]) }).rows.length, 2)
})
test('动态项目单候选绑定、多候选不选择，不明确归其他', () => {
  const one = draft([item('Tribon修复')], { projects: [{ id: '42', name: '船舶下水仿真' }] })
  assert.equal(one.rows[0].projectId, 42)
  const multiple = draft([item('舟山问题')], { projects: [{ id: 1, name: '舟山易制造一期' }, { id: 2, name: '舟山易制造二期' }] })
  assert.equal(multiple.rows[0].projectId, null)
  assert.equal(multiple.rows[0].projectCandidates.length, 2)
  assert.equal(draft([item('内部整理')]).rows[0].projectName, '其他(无项目归属)')
})
test('补15建议同月候选且需确认，跨月不猜月份，源提交日期保留', () => {
  const same = draft([item('补15：Tribon修复', '2026-10-20', { 提交时间: '2026-10-20 09:00:00' })]).rows[0]
  assert.equal(same.date, '2026-10-15'); assert.equal(same.submittedDate, '2026-10-20'); assert.equal(same.dateConfirmed, false)
  const cross = draft([item('补15：修复', '2026-10-13')]).rows[0]
  assert.equal(cross.date, '2026-10-13')
  assert.deepEqual(cross.dateCandidates, ['2026-09-15', '2026-10-15'])
  assert.equal(cross.dateConfirmed, false)
  assert.ok(validateDraft({ ...draft([item('补15修复')]), timeConfirmed: true }, { requireBindings: true }).errors.some(error => error.code === 'DATE_UNCONFIRMED'))
})
test('船厂下限、保留更高值、共享组只算一次及普通事项均分', () => {
  const rows = [{ id: 'a', date: '2026-10-13', tripGroup: 'trip', hours: 5 }, { id: 'b', date: '2026-10-13' }, { id: 'c', date: '2026-10-13' }]
  assert.deepEqual(allocateHours(rows).map(row => row.hours), [5, 1.5, 1.5])
  assert.equal(rows[1].hours, undefined)
  const shared = allocateHours([{ id: 'a', date: '2026-10-13', tripGroup: 'same' }, { id: 'b', date: '2026-10-13', tripGroup: 'same' }, { id: 'c', date: '2026-10-13' }])
  assert.deepEqual(shared.map(row => row.hours), [2, 2, 4])
  assert.equal(draft([item('去舟山船厂现场调试')]).rows[0].tripGroup.startsWith('trip-'), true)
  const overtime = draft([item('1、去舟山船厂\n2、去瑞佑船厂\n3、内部开发')])
  assert.deepEqual(overtime.rows.map(row => row.hours), [4, 4, 0.5])
  assert.deepEqual(validateDraft(overtime).errors, [])
})
test('每日目标只补齐未填工时，各日实际合计独立校验', () => {
  const batch = draft([
    { date: '2026-10-12', work: '短班', hours: 3.5 },
    { date: '2026-10-13', work: '加班', hours: 9 },
    { date: '2026-10-13', work: '交接' },
    { date: '2026-10-14', work: '开发' },
  ], {}, { dailyHours: 7.5 })
  assert.deepEqual(batch.rows.map(row => row.hours), [3.5, 9, 0.5, 7.5])
  assert.deepEqual(validateDraft(batch).errors, [])
  assert.deepEqual(summaryOf(batch.rows).byDate.map(day => day.hours), [3.5, 9.5, 7.5])
})
test('仅创建的预计工时允许超过默认排程窗口，完成仍校验实际起止', () => {
  const batch = draft([{ date: '2026-10-13', work: '开发', hours: 2, projectId: 1, executionId: 2 }], {}, { startTime: '22:30' })
  assert.deepEqual(validateDraft(batch, { requireBindings: true }).errors, [])
  batch.mode = 'complete'
  assert.ok(validateDraft(batch, { requireBindings: true }).errors.some(e => e.code === 'SCHEDULE_INVALID'))
})
test('午休、业务日期不漂移，固定IANA时区可更改，DST拒绝', () => {
  const rows = [{ id: 'a', date: '2026-01-01', hours: 3 }, { id: 'b', date: '2026-01-01', hours: 5 }]
  const scheduled = scheduleRows(rows, { timeZone: 'Pacific/Honolulu' })
  assert.equal(scheduled[0].finishedDate, '2026-01-01 12:00:00')
  assert.equal(scheduled[1].realStarted, '2026-01-01 13:00:00')
  assert.equal(scheduled[1].finishedDate, '2026-01-01 18:00:00')
  assert.throws(() => scheduleRows(rows, { timeZone: 'America/New_York' }), { code: 'DST_UNSUPPORTED' })
  assert.throws(() => scheduleRows(rows, { startTime: '22:00' }), { code: 'SCHEDULE_OVERFLOW' })
  assert.throws(() => allocateHours(rows, { step: 0.25 }), { code: 'RULES_INVALID' })
})
test('映射条目字段校验且实际耗时比较精确到秒', () => {
  assert.throws(() => draft([item('开发')], {}, { mappings: [{ keywords: 'a', projectName: 'A' }] }), { code: 'RULES_INVALID' })
  const b = draft([item('开发')]); b.mode = 'complete'; b.timeConfirmed = true
  b.rows[0].realStarted = '2026-10-13 09:00:59'
  assert.ok(validateDraft(b, { requireBindings: true }).errors.some(e => e.code === 'SCHEDULE_HOURS_MISMATCH'))
})

test('完整提交校验、非法日期/粒度/重叠；天数动态统计无23天常量', () => {
  const batch = draft([item('开发')]); batch.rows[0].projectId = 1; batch.rows[0].executionId = 2; batch.timeConfirmed = true
  assert.deepEqual(validateDraft(batch, { requireBindings: true }).errors, [])
  const invalid = draft([item('开发', '2026-02-30')])
  assert.ok(validateDraft(invalid).errors.some(error => error.code === 'DATE_INVALID'))
  batch.rows[0].hours = 1.25
  assert.ok(validateDraft(batch).errors.some(error => error.code === 'HOURS_INVALID'))
  const three = draft([item('a', '2026-10-01'), item('b', '2026-10-02'), item('c', '2026-10-03')])
  assert.equal(summaryOf(three.rows).days, 3); assert.equal(summaryOf(three.rows).totalHours, 24)
  assert.equal(DEFAULT_RULES.timeZone, 'Asia/Shanghai')
  assert.equal(summaryOf(three.rows).dates, 3)
  assert.equal(summaryOf(three.rows).byProject[0].hours, 24)
})
test('同名同位置新日期或新原文来源不冲撞，重复相同源稳定', () => {
  const a = draft([item('开发', '2026-10-01')]).rows[0]
  const b = draft([item('开发', '2026-10-02')]).rows[0]
  const c = draft([item('测试', '2026-10-01')]).rows[0]
  assert.notEqual(a.sourceKey, b.sourceKey); assert.notEqual(a.sourceKey, c.sourceKey)
  assert.equal(a.sourceKey, draft([item('开发', '2026-10-01')]).rows[0].sourceKey)
})
test('已拆表精确保留工时/原事项内容，纯提交时刻不冒充日期，原提交日期优先', () => {
  const a = draft([{ 日期: '2026-09-15', 工作内容: '开发', '建议工时（小时）': 0.5, 原事项内容: '未拆原文', 提交时间: '20:31' }]).rows[0]
  assert.equal(a.hours, 0.5); assert.equal(a.original, '未拆原文'); assert.equal(a.submittedDate, '2026-09-15')
  const b = draft([{ 日期: '2026-09-15', 工作内容: '开发', 原提交日期: '2026-09-16', 提交时间: '20:31' }]).rows[0]
  assert.equal(b.submittedDate, '2026-09-16')
})
test('唯一其他项目/关联执行自动绑定，多执行不猜；单去舟山不算去船厂', () => {
  const options = { projects: { items: [{ id: 9, name: '其他' }] }, executions: { items: [{ id: 90, project: 9 }] } }
  const a = draft([item('去舟山开会')], options).rows[0]
  assert.equal(a.tripGroup, '')
  const b = draft([item('内部开发')], options).rows[0]
  assert.equal(b.projectId, 9); assert.equal(b.executionId, 90)
  options.executions.items.push({ id: 91, project: 9 })
  assert.equal(draft([item('内部开发')], options).rows[0].executionId, null)
})
test('create只要求预计工时，complete要求实际时间确认及有效耗时', () => {
  const batch = draft([item('开发')]); Object.assign(batch.rows[0], { projectId: 1, executionId: 2, realStarted: '', finishedDate: '' })
  assert.deepEqual(validateDraft(batch, { requireBindings: true }).errors, [])
  batch.mode = 'complete'
  assert.ok(validateDraft(batch, { requireBindings: true }).errors.some(error => error.code === 'TIME_UNCONFIRMED'))
  assert.ok(validateDraft(batch, { requireBindings: true }).errors.some(error => error.code === 'SCHEDULE_INVALID'))
  batch.timeConfirmed = true; batch.rows = scheduleRows(batch.rows)
  assert.deepEqual(validateDraft(batch, { requireBindings: true }).errors, [])
  batch.rows[0].finishedDate = '2026-10-13 19:00:00'
  assert.ok(validateDraft(batch, { requireBindings: true }).errors.some(error => error.code === 'SCHEDULE_HOURS_MISMATCH'))
})
test('带引号多行TSV明确编号可拆分，非法数据列/引号及坏rows明确错误', () => {
  const batch = buildDraft({ text: '日期\t今日工作内容\n2026-10-13\t"1、开发\n2、测试"' })
  assert.equal(batch.rows.length, 2)
  assert.throws(() => buildDraft({ text: '日期\t工作内容\n2026-10-13\t"未闭合' }), { code: 'INPUT_INVALID' })
  assert.throws(() => buildDraft({ text: '日期\t工作内容\n2026-10-13\t工作\t多余' }), { code: 'INPUT_INVALID' })
  assert.ok(validateDraft({ version: 1, rows: [null] }).errors.some(error => error.code === 'SCHEMA_INVALID'))
})
test('预拆跨项目同原事项共享出行组，保留半小时分配且每日下限只计一次', () => {
  const originalItem = '去舟山船厂解决Tribon、瑞佑和公共项目问题'
  const rows = [
    { 日期: '2026-09-15', 工作内容: 'Tribon仿真修复', 禅道项目: '船舶下水仿真', 原日志序号: 9, 原事项序号: 1, 原事项内容: originalItem, '建议工时（小时）': 0.5 },
    { 日期: '2026-09-15', 工作内容: '瑞佑现场修复', 禅道项目: '瑞佑', 原日志序号: 9, 原事项序号: 1, 原事项内容: originalItem, '建议工时（小时）': 1.5 },
    { 日期: '2026-09-15', 工作内容: '公共问题协调', 禅道项目: '其他', 原日志序号: 9, 原事项序号: 1, 原事项内容: originalItem, '建议工时（小时）': 2 },
    { 日期: '2026-09-15', 工作内容: '整理资料', 禅道项目: '其他', 原日志序号: 9, 原事项序号: 2, 原事项内容: '整理资料', '建议工时（小时）': 4 },
  ]
  const batch = draft(rows, { projects: [{ id: 2, name: '瑞佑3D数字孪生' }] })
  assert.equal(new Set(batch.rows.slice(0, 3).map(row => row.tripGroup)).size, 1)
  assert.ok(batch.rows[0].tripGroup); assert.equal(batch.rows[3].tripGroup, '')
  assert.equal(batch.rows[1].projectName, '瑞佑'); assert.equal(batch.rows[1].projectId, 2)
  assert.deepEqual(batch.rows.map(row => row.hours), [0.5, 1.5, 2, 4])
  assert.deepEqual(validateDraft(batch).errors, [])
  const nextDay = draft(rows.map(row => ({ ...row, 日期: '2026-09-16' })))
  assert.notEqual(nextDay.rows[0].tripGroup, batch.rows[0].tripGroup)
  const missingHours = draft([{ 日期: '2026-09-15', 工作内容: '开发', '建议工时（小时）': 0.5 }, { 日期: '2026-09-15', 工作内容: '写测试' }])
  assert.deepEqual(missingHours.rows.map(row => row.hours), [0.5, 7.5])
})
test('500任务为拆分后限制', () => {
  assert.throws(() => draft([item(Array.from({ length: 501 }, (_, i) => `${i + 1}、任务`).join('\n'))]), { code: 'TASK_LIMIT' })
})
