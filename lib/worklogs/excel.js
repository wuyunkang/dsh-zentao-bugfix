import { createRequire } from 'node:module'
import { inflateRawSync } from 'node:zlib'
import { buildDraft, summaryOf } from './model.js'

const ExcelJS = createRequire(import.meta.url)('exceljs')
const MAX_INPUT = 10 * 1024 * 1024
const MAX_INFLATED = 64 * 1024 * 1024
const MAX_ENTRY = 16 * 1024 * 1024
function fail(code, message) { const error = new Error(message); error.code = code; throw error }

/** 在ExcelJS解压前验证中央目录并有界解压，阻止伪报size、ZIP炸弹及ZIP64。 */
function guardZip(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer)
  if (!buffer.length || buffer.length > MAX_INPUT) fail('FILE_SIZE_LIMIT', 'Excel导入文件需小于等于10MiB')
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { end = i; break }
  if (end < 0) fail('XLSX_INVALID', '不是有效的XLSX ZIP文件')
  const entries = buffer.readUInt16LE(end + 10), directorySize = buffer.readUInt32LE(end + 12), directory = buffer.readUInt32LE(end + 16)
  if (buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6) || entries !== buffer.readUInt16LE(end + 8) || entries === 65535 || directory === 0xffffffff || directorySize === 0xffffffff || entries > 2048 || directory + directorySize !== end) fail('ZIP_UNSUPPORTED', '不支持多卷、ZIP64或异常目录')
  let cursor = directory, total = 0
  const names = new Set()
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) fail('XLSX_INVALID', 'ZIP中央目录损坏')
    const flags = buffer.readUInt16LE(cursor + 8), method = buffer.readUInt16LE(cursor + 10), compressed = buffer.readUInt32LE(cursor + 20), declared = buffer.readUInt32LE(cursor + 24), nameLength = buffer.readUInt16LE(cursor + 28), extraLength = buffer.readUInt16LE(cursor + 30), commentLength = buffer.readUInt16LE(cursor + 32), offset = buffer.readUInt32LE(cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > end || offset + 30 > directory || compressed === 0xffffffff || declared === 0xffffffff || offset === 0xffffffff || flags & 1 || ![0, 8].includes(method)) fail('ZIP_UNSUPPORTED', 'ZIP条目损坏、加密或不支持的压缩类型')
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    if (names.has(name) || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) fail('ZIP_UNSUPPORTED', 'ZIP路径异常或重复条目'); names.add(name)
    if (declared > MAX_ENTRY || total + declared > MAX_INFLATED) fail('ZIP_EXPANSION_LIMIT', 'Excel解压内容超过安全限制')
    if (buffer.readUInt32LE(offset) !== 0x04034b50 || buffer.readUInt16LE(offset + 8) !== method || buffer.readUInt16LE(offset + 6) !== flags) fail('XLSX_INVALID', 'ZIP本地条目与目录不一致')
    const localNameLength = buffer.readUInt16LE(offset + 26), dataStart = offset + 30 + localNameLength + buffer.readUInt16LE(offset + 28)
    if (dataStart + compressed > directory || buffer.subarray(offset + 30, offset + 30 + localNameLength).toString('utf8') !== name) fail('XLSX_INVALID', 'ZIP条目边界损坏')
    const data = buffer.subarray(dataStart, dataStart + compressed)
    let decoded
    try { decoded = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.min(MAX_ENTRY, MAX_INFLATED - total) }) } catch { fail('ZIP_EXPANSION_LIMIT', 'Excel压缩内容异常或解压超过安全限制') }
    if (decoded.length !== declared || decoded.length > MAX_ENTRY || total + decoded.length > MAX_INFLATED) fail('ZIP_EXPANSION_LIMIT', 'Excel解压大小与声明不符或超限')
    if (/vbaProject\.bin$/i.test(name) || (name === '[Content_Types].xml' && /macroEnabled|vbaProject/i.test(decoded.toString('utf8')))) fail('MACRO_UNSUPPORTED', '不支持含宏的工作簿，请导出为普通XLSX')
    total += decoded.length; cursor = next
  }
  if (cursor !== end || !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) fail('XLSX_INVALID', '缺少XLSX工作簿结构')
  return buffer
}
function cellValue(cell) {
  const value = cell.value
  if (value == null) return ''
  if (typeof value !== 'object' || value instanceof Date) return value
  if (value.formula != null || value.sharedFormula != null) {
    if (!Object.hasOwn(value, 'result') || value.result == null || (typeof value.result === 'object' && !(value.result instanceof Date))) fail('FORMULA_RESULT_REQUIRED', `单元格${cell.address}公式无有效缓存值，不能执行公式`)
    if (!['string', 'number', 'boolean'].includes(typeof value.result) && !(value.result instanceof Date)) fail('FORMULA_RESULT_REQUIRED', '公式缓存值无效')
    if (typeof value.result === 'number' && !Number.isFinite(value.result)) fail('FORMULA_RESULT_REQUIRED', '公式缓存值无效')
    return value.result
  }
  if (value.error) fail('CELL_ERROR', `单元格${cell.address}包含Excel错误`)
  if (Array.isArray(value.richText)) return value.richText.map(part => part.text).join('')
  if (value.hyperlink) return value.text || value.hyperlink
  fail('CELL_INVALID', `单元格${cell.address}类型不支持`)
}
const toText = value => value == null ? '' : String(value)

export function workbookConstructor(module) {
  const Workbook = module?.Workbook ?? module?.default?.Workbook
  if (typeof Workbook !== 'function') fail('XLSX_LIBRARY_INVALID', 'Excel 解析组件加载失败，请检查插件安装')
  return Workbook
}

export async function parseWorkbook(buffer, { sourceName = '日志.xlsx', columnMap, sheetName } = {}) {
  try { buffer = guardZip(buffer) } catch (error) {
    if (typeof error?.code === 'string') throw error
    fail('XLSX_ZIP_INTERNAL', 'Excel 文件结构检查失败（' + (error?.name || 'Error') + '）')
  }
  const Workbook = workbookConstructor(ExcelJS)
  const workbook = new Workbook()
  try { await workbook.xlsx.load(buffer) } catch (error) { fail('XLSX_INVALID', `Excel解析失败：${error.message}`) }
  const sheet = sheetName ? workbook.getWorksheet(sheetName) : workbook.worksheets.find(sheet => sheet.actualRowCount > 0)
  if (!sheet) fail('SHEET_NOT_FOUND', '找不到指定工作表或工作表为空')
  if (sheet.rowCount > 10000 || sheet.columnCount > 100) fail('SHEET_SIZE_LIMIT', 'Excel行列数超过安全限制')
  const headerRow = sheet.getRow(1), headers = []
  headerRow.eachCell({ includeEmpty: true }, (cell, number) => { headers[number - 1] = toText(cellValue(cell)).trim() })
  const used = headers.filter(Boolean)
  if (!used.length || new Set(used).size !== used.length) fail('HEADERS_INVALID', '表头为空或存在重复列名')
  const rows = []
  for (let number = 2; number <= sheet.rowCount; number++) {
    const row = {}, excelRow = sheet.getRow(number)
    let nonempty = false
    for (let column = 1; column <= Math.max(sheet.columnCount, headers.length); column++) {
      const value = cellValue(excelRow.getCell(column))
      if (value !== '') nonempty = true
      if (headers[column - 1]) row[headers[column - 1]] = value
      else if (value !== '') fail('HEADERS_INVALID', `第${column}列缺少表头`)
    }
    if (nonempty) rows.push(row)
  }
  const result = { rows, sourceName, columnMap, sheetName: sheet.name, source: { name: sourceName, sheetName: sheet.name } }
  // 强制按拆分后的任务数检查；原日报一行可以产生多项，不能只数Excel行。
  buildDraft(result)
  return result
}

const columns = [
  ['id', 'id'], ['sourceKey', 'sourceKey'], ['日期', 'date'], ['提交时间', 'submittedDate'], ['禅道项目', 'projectName'], ['禅道项目ID', 'projectId'], ['executionId', 'executionId'], ['assignedTo', 'assignedTo'], ['type', 'type'], ['工作内容', 'work'], ['name', 'name'], ['建议工时（小时）', 'hours'], ['原日志序号', 'sourceNumber'], ['原事项序号', 'itemNumber'], ['原事项内容', 'original'], ['tripGroup', 'tripGroup'], ['dateConfirmed', 'dateConfirmed'], ['realStarted', 'realStarted'], ['finishedDate', 'finishedDate'], ['taskId', 'taskId'], ['stage', 'stage'], ['error', 'error'], ['预计工时（小时）', 'estimate'], ['实际耗时（小时）', 'consumed'], ['任务链接', 'taskUrl'], ['字段性质', 'fieldNature'], ['sourceRecord', 'sourceRecord'],
]
export async function exportWorkbook(batch) {
  if (!batch || !Array.isArray(batch.rows)) fail('SCHEMA_INVALID', '导出需要batch.rows')
  const Workbook = workbookConstructor(ExcelJS)
  const workbook = new Workbook(), sheet = workbook.addWorksheet('任务回执')
  sheet.columns = columns.map(([header, key]) => ({ header, key, width: ['work', 'original', 'error'].includes(key) ? 50 : 22 }))
  for (const row of batch.rows) {
    const safe = {}
    for (const [, key] of columns) {
      const value = key === 'estimate' ? row.estimate ?? row.hours : key === 'consumed' ? row.consumed ?? row.actualHours : key === 'taskUrl' ? row.taskUrl ?? row.taskLink ?? row.url ?? row.link : key === 'fieldNature' ? row.fieldNature ?? '工时为建议/预计分配，非原日报实测；实际耗时仅来自完成回执' : row[key]
      // 仅写primitive；ExcelJS把字符串写成sharedString，= + - @不会成为formula。
      safe[key] = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'boolean' ? value : String(value)
    }
    sheet.addRow(safe)
  }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  sheet.autoFilter = { from: 'A1', to: { row: Math.max(1, sheet.rowCount), column: columns.length } }
  const meta = workbook.addWorksheet('批次信息')
  meta.addRows([['字段', '值'], ['version', batch.version ?? 1], ['batchId', toText(batch.id)], ['site', toText(batch.site)], ['account', toText(batch.account)], ['sourceName', toText(batch.source?.name)], ['state', toText(batch.state)], ['mode', toText(batch.mode)], ['工时性质', '建议工时和预计工时不是原日报记录；没有完成回执时实际耗时留空']])
  meta.addRow(['提交备注', toText(batch.comment)])
  const summary = summaryOf(batch.rows)
  const daily = workbook.addWorksheet('日汇总')
  daily.addRow(['工作日期', '任务数', '建议/预计工时（小时）'])
  for (const day of summary.byDate) daily.addRow([day.date, day.count, day.hours])
  const projects = workbook.addWorksheet('项目汇总')
  projects.addRow(['项目ID', '项目名称', '任务数', '建议/预计工时（小时）'])
  for (const project of summary.byProject) projects.addRow([project.projectId ?? '', project.projectName, project.count, project.hours])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
