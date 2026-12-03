import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { parseWorkbook, exportWorkbook } from '../lib/worklogs/excel.js'
import { buildDraft } from '../lib/worklogs/model.js'
async function workbook(headers, rows) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('日报')
  sheet.addRow(headers); rows.forEach(row => sheet.addRow(row))
  return Buffer.from(await book.xlsx.writeBuffer())
}
test('导入原日报，日期cell及columnMap支持', async () => {
  const buffer = await workbook(['序号', '日期', '提交时间', '今日工作内容'], [[1, new Date('2026-10-13T00:00:00Z'), '2026-10-14 08:00:00', '1、Tribon开发\n2、写测试']])
  const parsed = await parseWorkbook(buffer, { sourceName: '日报.xlsx' }), batch = buildDraft(parsed)
  assert.equal(parsed.sheetName, '日报'); assert.equal(batch.rows.length, 2)
  assert.equal(batch.rows[0].date, '2026-10-13'); assert.equal(batch.rows[0].submittedDate, '2026-10-14')
  const mapped = await parseWorkbook(await workbook(['day', 'content'], [['2026-10-13', '开发']]), { columnMap: { date: 'day', work: 'content' } })
  assert.equal(buildDraft(mapped).rows[0].work, '开发')
})
test('只使用有效公式cached result，不执行/无缓存/错误缓存拒绝', async () => {
  const accepted = await parseWorkbook(await workbook(['日期', '工作内容', '建议工时（小时）'], [['2026-10-13', '开发', { formula: '4+4', result: 8 }]]))
  assert.equal(accepted.rows[0]['建议工时（小时）'], 8)
  await assert.rejects(parseWorkbook(await workbook(['日期', '工作内容'], [['2026-10-13', { formula: 'HYPERLINK("https://evil","bad")' }]])), { code: 'FORMULA_RESULT_REQUIRED' })
  await assert.rejects(parseWorkbook(await workbook(['日期', '工作内容'], [['2026-10-13', { formula: '1/0', result: { error: '#DIV/0!' } }]])), { code: 'FORMULA_RESULT_REQUIRED' })
})
test('拆分后500任务强制限制，Excel大小/zip膨胀/非xlsx拒绝', async () => {
  const tooMany = await workbook(['日期', '今日工作内容'], [['2026-10-13', Array.from({ length: 501 }, (_, i) => `${i + 1}、任务`).join('\n')]])
  await assert.rejects(parseWorkbook(tooMany), { code: 'TASK_LIMIT' })
  await assert.rejects(parseWorkbook(Buffer.alloc(10 * 1024 * 1024 + 1)), { code: 'FILE_SIZE_LIMIT' })
  await assert.rejects(parseWorkbook(Buffer.from('not a zip')), { code: 'XLSX_INVALID' })
  const buffer = await workbook(['日期', '工作内容'], [['2026-10-13', '开发']])
  const edited = Buffer.from(buffer), central = edited.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  edited.writeUInt32LE(100 * 1024 * 1024, central + 24)
  await assert.rejects(parseWorkbook(edited), { code: 'ZIP_EXPANSION_LIMIT' })
})
test('指定工作表、重复/缺失表头防止静默丢工作', async () => {
  const buffer = await workbook(['日期', '工作内容'], [['2026-10-13', '开发']])
  await assert.rejects(parseWorkbook(buffer, { sheetName: '不存在' }), { code: 'SHEET_NOT_FOUND' })
  await assert.rejects(parseWorkbook(await workbook(['日期', '工作内容', '工作内容'], [['2026-10-13', 'a', 'b']])), { code: 'HEADERS_INVALID' })
  await assert.rejects(parseWorkbook(await workbook(['日期', ''], [['2026-10-13', '工作']])), { code: 'HEADERS_INVALID' })
})
test('回执导出为Buffer保留taskId/stage/sourceKey；危险文本仍是字符串，无源修改', async () => {
  const batch = buildDraft({ rows: [{ 日期: '2026-10-13', 工作内容: '=HYPERLINK("https://evil")' }] })
  batch.comment = '=夜班确认'
  batch.rows[0].taskId = 123; batch.rows[0].stage = 'finished'
  const before = structuredClone(batch), buffer = await exportWorkbook(batch)
  assert.ok(Buffer.isBuffer(buffer)); assert.deepEqual(batch, before)
  const book = new ExcelJS.Workbook(); await book.xlsx.load(buffer)
  const notes = book.getWorksheet('批次信息').getSheetValues().find(row => row?.[1] === '提交备注')
  assert.equal(notes?.[2], '=夜班确认')
  const sheet = book.getWorksheet('任务回执'), workCell = sheet.getRow(2).getCell(10)
  assert.equal(workCell.type, ExcelJS.ValueType.String)
  assert.equal(workCell.formula, undefined)
  const parsed = await parseWorkbook(buffer), imported = buildDraft(parsed)
  assert.equal(imported.rows[0].sourceKey, batch.rows[0].sourceKey)
  assert.equal(imported.rows[0].id, batch.rows[0].id)
  assert.equal(imported.rows[0].taskId, 123)
  assert.equal(imported.rows[0].stage, 'finished')
  assert.ok(book.getWorksheet('日汇总')); assert.ok(book.getWorksheet('项目汇总'))
  assert.equal(sheet.getRow(1).getCell(23).value, '预计工时（小时）')
  assert.equal(sheet.getRow(2).getCell(23).value, 8)
  assert.equal(sheet.getRow(2).getCell(24).value, '')
  assert.match(sheet.getRow(2).getCell(26).value, /非原日报/)
})
