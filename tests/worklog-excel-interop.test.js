import test from 'node:test'
import assert from 'node:assert/strict'
import { workbookConstructor } from '../lib/worklogs/excel.js'

test('ExcelJS 加载兼容默认导出和嵌套默认导出', () => {
  class Workbook {}
  assert.equal(workbookConstructor({ Workbook }), Workbook)
  assert.equal(workbookConstructor({ default: { Workbook } }), Workbook)
  assert.throws(() => workbookConstructor({}), { code: 'XLSX_LIBRARY_INVALID' })
})
