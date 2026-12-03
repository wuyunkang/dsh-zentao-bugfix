import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
const source = fs.readFileSync(new URL('../web/worklogs.js', import.meta.url), 'utf8')
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.value = ''; this.checked = false; this.disabled = false; this._text = '' }
  set textContent(v) { this._text = String(v); this.children = [] }
  get textContent() { return this._text + this.children.map(c => c.textContent).join('') }
  appendChild(c) { c.parent = this; this.children.push(c); return c }
  replaceChildren() { this.children = []; this._text = '' }
  setAttribute(k, v) { this.attributes[k] = v }
  addEventListener(k, f) { this.listeners[k] = f }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this) }
  click() { if (!this.disabled && this.listeners.click) this.listeners.click() }
  emit(k) { if (!this.disabled && this.listeners[k]) this.listeners[k]() }
}
function nodes(root) { return [root].concat(root.children.flatMap(nodes)) }
function button(root, text) { const b = nodes(root).find(n => n.tagName === 'button' && n.textContent === text); assert.ok(b, '按钮存在：' + text); return b }
function input(root, label) { const l = nodes(root).find(n => n.tagName === 'label' && n.children[0].textContent === label); assert.ok(l, '字段存在：' + label); return l.children[1] }
function set(root, label, value, event = 'input') { const n = input(root, label); if (n.type === 'checkbox') n.checked = value; else n.value = String(value); n.emit(event) }
async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve() }
function batch(id = 'b1', state = 'draft') { return { id, revision: 1, site: 'https://zentao.test', account: 'worker', source: { name: '<img onerror=evil>' }, state, mode: 'create', timeConfirmed: false, rules: { dailyHours: 8, step: 0.5, tripMinHours: 4, timeZone: 'Asia/Shanghai', mappings: [] }, rows: [{ id: 'r1', sourceKey: 'source-1', date: '2026-10-15', submittedDate: '10月', original: '<script>evil</script>', name: '现场核对', hours: 8, projectId: 'p1', executionId: 'e1', assignedTo: 'worker' }], summary: { count: 1, totalHours: 8 }, history: [] } }
function setup(handler, options = {}) {
  const calls = [], timers = new Map(); let next = 0
  const context = vm.createContext({ document: { createElement: t => new Element(t) }, setTimeout: f => { timers.set(++next, f); return next }, clearTimeout: id => timers.delete(id), console, Blob, URL, FileReader: class { readAsDataURL() { this.result = 'data:application/octet-stream;base64,eGxzeA=='; this.onload() } } })
  vm.runInContext(source, context)
  const root = new Element('div')
  const api = async (p, o = {}) => {
    calls.push({ path: p, ...JSON.parse(JSON.stringify(o)) })
    if (handler) { const result = handler(p, o); if (result !== undefined) return result }
    if (p === '/api/worklogs') return { batches: [batch()] }
    if (p.endsWith('/catalog')) return { projects: [{ id: 'p1', name: '项目' }], executions: [{ id: 'e1', name: '执行', project: 'p1' }], users: [{ account: 'worker', realname: '员工' }] }
    if (p.endsWith('/preflight')) return { batch: batch(), errors: [], warnings: ['注意核对'], summary: { totalHours: 8 }, confirmationToken: 'rev1-token' }
    if (p.endsWith('/submit')) return batch('b1', 'running')
    return batch()
  }
  const mounted = context.DSHWorklogs.mount(root, { api, ...options })
  return { root, calls, timers, mounted }
}

test('导入规则可单独保存，并在再次打开时显示已保存值', async () => {
  let saved = { dailyHours: 8, step: 0.5, tripMinHours: 4, startTime: '09:00', breakStart: '12:00', breakEnd: '13:00', timeZone: 'Asia/Shanghai', mappings: [] }
  const handler = (p, o) => {
    if (p.endsWith('/catalog')) return { rules: saved }
    if (p.endsWith('/rules')) { saved = o.body.rules; return saved }
  }
  const ui = setup(handler); await settle()
  set(ui.root, '导入每日分配目标', 6)
  button(ui.root, '保存导入规则').click(); await settle()
  assert.equal(saved.dailyHours, 6)
  assert.match(ui.root.textContent, /导入规则已保存/)
  ui.mounted.destroy()
  const reopened = setup(handler); await settle()
  assert.equal(input(reopened.root, '导入每日分配目标').value, '6')
  reopened.mounted.destroy()
})
test('普通安全 script；主题与窄栏 CSS 合同', () => {
  assert.doesNotMatch(source, /\binnerHTML\b|\bimport\s|\b(?:alert|confirm|prompt)\s*\(/)
  assert.match(source, /globalThis\.DSHWorklogs = \{ mount: mount \}/)
  const css = fs.readFileSync(new URL('../web/worklogs.css', import.meta.url), 'utf8')
  assert.match(css, /@media \(max-width: 480px\)/)
  assert.match(css, /color: inherit/)
})
test('预检后必须内联授权；编辑使令牌失效；保存保留人工工时', async () => {
  const ui = setup(); await settle()
  assert.match(ui.root.textContent, /<img onerror=evil>/)
  assert.equal(nodes(ui.root).some(n => n.tagName === 'img' || n.tagName === 'script'), false)
  button(ui.root, '预检').click(); await settle()
  assert.equal(button(ui.root, '确认授权并提交').disabled, true)
  set(ui.root, '确认将本批次写入禅道', true)
  assert.equal(button(ui.root, '确认授权并提交').disabled, false)
  set(ui.root, '工时', 6.5)
  assert.equal(button(ui.root, '确认授权并提交').disabled, true)
  assert.doesNotMatch(ui.root.textContent, /预检通过，请核对并确认提交/)
  button(ui.root, '保存修改').click(); await settle()
  const patch = ui.calls.find(c => c.method === 'PATCH')
  assert.equal(patch.body.revision, 1)
  assert.equal(patch.body.rows[0].hours, 6.5)
  assert.equal(ui.calls.some(c => c.path.endsWith('/allocate')), false)
  ui.mounted.destroy()
})
test('创建提交不发送 confirmActual，running 禁用编辑并轮询、卸载清理', async () => {
  const ui = setup(); await settle()
  button(ui.root, '预检').click(); await settle()
  set(ui.root, '确认将本批次写入禅道', true)
  button(ui.root, '确认授权并提交').click(); await settle()
  const submit = ui.calls.find(c => c.path.endsWith('/submit'))
  assert.deepEqual(submit.body, { revision: 1, confirmationToken: 'rev1-token', confirmWrite: true })
  assert.equal(input(ui.root, '工时').disabled, true)
  assert.equal(ui.timers.size, 1)
  assert.equal(button(ui.root, '暂停执行').disabled, false)
  ui.mounted.destroy(); assert.equal(ui.timers.size, 0); assert.equal(ui.root.children.length, 0)
})
test('complete 同时要求实际工时和排程确认，修改时间须再次确认', async () => {
  const ui = setup((p, o) => {
    if (p.endsWith('/preflight')) { const b = batch(); b.mode = 'complete'; b.timeConfirmed = true; return { batch: b, errors: [], warnings: [], summary: {}, confirmationToken: 'complete-token' } }
  }); await settle()
  set(ui.root, '提交模式', 'complete', 'change')
  set(ui.root, '我已逐条确认实际时间安排', true)
  button(ui.root, '预检').click(); await settle()
  set(ui.root, '确认将本批次写入禅道', true)
  assert.equal(button(ui.root, '确认授权并提交').disabled, true)
  set(ui.root, '确认按表内工时登记实际耗时并完成任务', true)
  assert.equal(button(ui.root, '确认授权并提交').disabled, false)
  set(ui.root, '实际开始', '2026-10-15 10:00:00')
  assert.equal(input(ui.root, '我已逐条确认实际时间安排').checked, false)
  assert.equal(button(ui.root, '确认授权并提交').disabled, true)
  ui.mounted.destroy()
})
test('拆分和删除保留来源；回执导入不能触发写入', async () => {
  const ui = setup((p) => p.endsWith('/receipts/import') ? batch('receipt', 'history') : undefined); await settle()
  button(ui.root, '拆分').click()
  const hours = nodes(ui.root).filter(n => n.tagName === 'label' && n.children[0].textContent === '工时')
  assert.deepEqual(hours.map(label => label.children[1].value), ['4', '4'])
  button(ui.root, '保存修改').click(); await settle()
  const patch = ui.calls.find(c => c.method === 'PATCH')
  assert.equal(patch.body.rows.length, 2)
  assert.equal(patch.body.rows[1].splitFrom, 'r1')
  assert.equal(patch.body.rows[1].sourceKey, 'source-1')
  assert.equal(patch.body.rows[1].original, '<script>evil</script>')
  button(ui.root, '删除条目').click(); button(ui.root, '保存修改').click(); await settle()
  assert.equal(ui.calls.filter(c => c.method === 'PATCH')[1].body.rows.length, 0)
  const file = input(ui.root, '回执文件')
  file.files = [{ name: 'receipt.json', size: 20, text: async () => '{"id":"receipt"}' }]
  file.emit('change')
  button(ui.root, '导入本地回执').click(); await settle()
  assert.match(ui.root.textContent, /只读回执/)
  assert.equal(button(ui.root, '预检').disabled, true)
  assert.equal(ui.calls.some(c => /\/(submit|resume)$/.test(c.path)), false)
  ui.mounted.destroy()
})
test('关键词归属规则通过表格增删改，未填完整的规则不能保存', async () => {
  const ui = setup(); await settle()
  button(ui.root, '添加项目规则').click()
  set(ui.root, '匹配关键词', '船厂，出差')
  button(ui.root, '保存修改').click(); await settle()
  assert.match(ui.root.textContent, /填写关键词和项目名称/)
  assert.equal(ui.calls.some(c => c.method === 'PATCH'), false)
  set(ui.root, '目标项目', '现场项目')
  button(ui.root, '添加项目规则').click()
  const remove = nodes(ui.root).filter(n => n.tagName === 'button' && n.textContent === '删除规则')
  remove[1].click()
  button(ui.root, '保存修改').click(); await settle()
  assert.deepEqual(ui.calls.find(c => c.method === 'PATCH').body.rules.mappings, [{ keywords: ['船厂', '出差'], projectName: '现场项目' }])
  ui.mounted.destroy()
})
test('failed 已冻结不能编辑，仍可重新预检恢复', async () => {
  const ui = setup(p => p === '/api/worklogs/b1' ? batch('b1', 'failed') : undefined); await settle()
  assert.equal(input(ui.root, '工时').disabled, true)
  assert.equal(button(ui.root, '拆分').disabled, true)
  assert.equal(button(ui.root, '删除条目').disabled, true)
  assert.equal(button(ui.root, '预检').disabled, false)
  ui.mounted.destroy()
})
test('预检错误行高亮并阻止写入', async () => {
  const ui = setup(p => p.endsWith('/preflight') ? { batch: batch(), errors: [{ rowId: 'r1', message: '日期未确认' }], warnings: [], summary: {}, confirmationToken: 'unsafe' } : undefined); await settle()
  button(ui.root, '预检').click(); await settle()
  assert.ok(nodes(ui.root).some(n => n.className === 'wl-row-error'))
  assert.equal(button(ui.root, '确认授权并提交').disabled, true)
  ui.mounted.destroy()
})
test('旧批次响应不污染新选择；401 提示重新登录', async () => {
  let resolveOld
  const ui = setup(p => {
    if (p === '/api/worklogs/old') return new Promise(resolve => { resolveOld = resolve })
    if (p === '/api/worklogs/new') return batch('new')
    if (p === '/api/worklogs/unauth') throw Object.assign(new Error('secret'), { status: 401 })
  }); await settle()
  set(ui.root, '历史批次', 'old', 'change'); await settle()
  set(ui.root, '历史批次', 'new', 'change'); await settle()
  resolveOld(batch('old')); await settle()
  assert.match(ui.root.textContent, /编号 new/)
  assert.doesNotMatch(ui.root.textContent, /编号 old/)
  set(ui.root, '历史批次', 'unauth', 'change'); await settle()
  assert.match(ui.root.textContent, /登录已失效（401）/)
  ui.mounted.destroy()
})
test('粘贴 TSV 带映射与规则导入，不隐式写入', async () => {
  const ui = setup(); await settle()
  set(ui.root, '来源名称', '现场日志')
  set(ui.root, '粘贴表格（含表头）', '日期\t工作\n2026-10-15\t核对')
  button(ui.root, '添加列映射').click()
  set(ui.root, '原表列名', '日期')
  button(ui.root, '添加列映射').click()
  const mapNames = nodes(ui.root).filter(n => n.tagName === 'label' && n.children[0].textContent === '原表列名')
  const second = mapNames[1].children[1]; second.value = '工作'; second.emit('input')
  button(ui.root, '生成预览').click(); await settle()
  const imported = ui.calls.find(c => c.path === '/api/worklogs/import')
  assert.equal(imported.body.sourceName, '现场日志')
  assert.deepEqual(imported.body.columnMap, { date: '日期', work: '工作' })
  assert.match(imported.body.text, /核对/)
  assert.equal(ui.calls.some(c => c.path.endsWith('/submit')), false)
  ui.mounted.destroy()
})
test('XLSX 超限拒绝；允许文件以 Base64 导入并透传工作表', async () => {
  const ui = setup(); await settle()
  let f = input(ui.root, '工时文件')
  f.files = [{ name: 'logs.xlsx', size: 10 * 1024 * 1024 + 1 }]; f.emit('change')
  await settle()
  assert.match(ui.root.textContent, /不得超过 10 MiB/)
  assert.equal(ui.calls.some(c => c.path.endsWith('/import')), false)
  set(ui.root, '工作表名称', '日报')
  f = input(ui.root, '工时文件'); f.files = [{ name: 'logs.xlsx', size: 2048 }]; f.emit('change'); await settle()
  const imported = ui.calls.find(c => c.path === '/api/worklogs/import')
  assert.equal(imported.body.fileBase64, 'eGxzeA==')
  assert.equal(imported.body.sheetName, '日报')
  assert.equal(imported.body.sourceName, 'logs.xlsx')
  set(ui.root, '来源名称', '现场原始资料')
  button(ui.root, '生成预览').click(); await settle()
  assert.equal(ui.calls.filter(c => c.path === '/api/worklogs/import')[1].body.sourceName, '现场原始资料 (logs.xlsx)')
  ui.mounted.destroy()
})
test('paused 恢复要求重新预检，complete 恢复带两个授权标志', async () => {
  const paused = () => { const b = batch('b1', 'paused'); b.mode = 'complete'; b.timeConfirmed = true; return b }
  const ui = setup(p => {
    if (p === '/api/worklogs/b1') return paused()
    if (p.endsWith('/preflight')) return { batch: paused(), errors: [], warnings: [], summary: {}, confirmationToken: 'resume-token' }
    if (p.endsWith('/resume')) return batch('b1', 'running')
  }); await settle()
  assert.equal(button(ui.root, '确认授权并继续执行').disabled, true)
  assert.equal(input(ui.root, '工时').disabled, true)
  assert.equal(input(ui.root, '提交模式').disabled, true)
  assert.equal(button(ui.root, '添加项目规则').disabled, true)
  assert.equal(button(ui.root, '保存修改').disabled, true)
  assert.equal(button(ui.root, '按每日目标重新分配').disabled, true)
  assert.equal(button(ui.root, '预检').disabled, false)
  button(ui.root, '预检').click(); await settle()
  set(ui.root, '确认将本批次写入禅道', true)
  set(ui.root, '确认按表内工时登记实际耗时并完成任务', true)
  button(ui.root, '确认授权并继续执行').click(); await settle()
  assert.deepEqual(ui.calls.find(c => c.path.endsWith('/resume')).body, { revision: 1, confirmationToken: 'resume-token', confirmWrite: true, confirmActual: true })
  ui.mounted.destroy()
})
test('暂停与宿主认证回执下载；未直接 fetch 绕过 api', async () => {
  const downloaded = []
  const ui = setup(p => p === '/api/worklogs/b1' ? batch('b1', 'running') : p.endsWith('/pause') ? batch('b1', 'paused') : undefined, { download: async url => downloaded.push(url) })
  await settle()
  button(ui.root, '暂停执行').click(); await settle()
  assert.deepEqual(ui.calls.find(c => c.path.endsWith('/pause')).body, { revision: 1 })
  assert.equal(ui.timers.size, 0)
  button(ui.root, '导出 XLSX 回执').click(); await settle()
  assert.deepEqual(downloaded, ['/api/worklogs/b1/receipt?format=xlsx'])
  assert.doesNotMatch(source, /\bfetch\s*\(/)
  ui.mounted.destroy()
})

test('导入后可手工新增，空工时交给分配，提交备注默认为空', async () => {
  const empty = { ...batch('manual'), rows: [], source: { name: '手工录入' } }
  const ui = setup((p, o) => {
    if (p === '/api/worklogs') return { batches: [] }
    if (p.endsWith('/import')) return empty
    if (o.method === 'PATCH') return { ...empty, ...o.body, revision: 2 }
  })
  await settle()
  const file = input(ui.root, '工时文件'); file.files = [{ name: '日志.xlsx', size: 200 }]; file.emit('change'); await settle()
  assert.equal(input(ui.root, '提交备注').value, '')
  button(ui.root, '添加工时').click()
  set(ui.root, '工作事项', '核对焊缝')
  set(ui.root, '日期', '2026-10-15')
  set(ui.root, '项目', 'p1', 'change')
  assert.equal(input(ui.root, '执行').value, 'e1')
  button(ui.root, '添加工时').click()
  const names = nodes(ui.root).filter(n => n.tagName === 'label' && n.children[0].textContent === '工作事项')
  assert.equal(names.length, 2)
  const second = names[1].children[1]; second.value = '巡检'; second.emit('input')
  assert.equal(ui.mounted.hasUnsavedChanges(), true)
  set(ui.root, '查询工时', '巡检')
  assert.equal(input(ui.root, '工作事项').value, '巡检')
  set(ui.root, '工时', 2.5)
  set(ui.root, '提交备注', '夜班核对')
  button(ui.root, '保存修改').click(); await settle()
  const saved = ui.calls.find(c => c.method === 'PATCH')
  assert.equal(saved.body.rows.length, 2)
  assert.equal(saved.body.rows[0].hours, null)
  assert.equal(saved.body.rows[1].hours, 2.5)
  assert.equal(saved.body.rows[0].newRow, true)
  assert.notEqual(saved.body.rows[0].id, saved.body.rows[1].id)
  assert.equal(saved.body.comment, '夜班核对')
  assert.equal(ui.calls.some(c => c.path.endsWith('/submit')), false)
  assert.equal(ui.mounted.hasUnsavedChanges(), false)
  ui.mounted.destroy()
})

test('切换批次前保存失败保留当前修改和筛选，不加载目标批次', async () => {
  const ui = setup((p, o) => { if (o.method === 'PATCH') throw new Error('保存失败') })
  await settle()
  set(ui.root, '工时', 10)
  set(ui.root, '历史批次', 'new', 'change'); await settle()
  assert.equal(ui.calls.some(c => c.path.endsWith('/new')), false)
  assert.equal(input(ui.root, '工时').value, '10')
  assert.equal(ui.mounted.hasUnsavedChanges(), true)
  assert.match(ui.root.textContent, /保存失败/)
  ui.mounted.destroy()
})

test('旧日志文件可直接导入，规则通过结构化控件设置', async () => {
  const ui = setup(); await settle()
  const file = input(ui.root, '工时文件')
  file.files = [{ name: '旧日志.json', size: 50, text: async () => '[{"date":"2026-10-01","work":"旧日志"}]' }]
  file.emit('change')
  set(ui.root, '导入每日分配目标', 7.5)
  button(ui.root, '生成预览').click(); await settle()
  const body = ui.calls.find(c => c.path === '/api/worklogs/import').body
  assert.deepEqual(body.rows, [{ date: '2026-10-01', work: '旧日志' }])
  assert.equal(body.rules.dailyHours, 7.5)
  assert.equal(nodes(ui.root).some(n => n.tagName === 'label' && /JSON/.test(n.children[0].textContent) && n.children[1].tagName === 'textarea'), false)
  ui.mounted.destroy()
})

test('以汇总表查看每天和各项目工时，编辑后立即反映实际合计', async () => {
  const ui = setup(p => {
    if (p !== '/api/worklogs/b1') return
    const b = batch(); b.rows[0].projectName = '现场项目'
    b.rows.push({ ...b.rows[0], id: 'r2', name: '另一天', date: '2026-10-16', hours: 3.5 })
    return b
  })
  await settle()
  const dayTable = nodes(ui.root).find(n => n.tagName === 'table' && n.attributes['aria-label'] === '按日期汇总')
  assert.ok(dayTable)
  assert.match(dayTable.textContent, /2026-10-15.*8/)
  set(ui.root, '工时', 6)
  assert.match(dayTable.textContent, /2026-10-15.*6/)
  const projects = nodes(ui.root).find(n => n.tagName === 'table' && n.attributes['aria-label'] === '按项目汇总')
  assert.match(projects.textContent, /现场项目.*9.5/)
  ui.mounted.destroy()
})

test('编辑旧表普通工时后，新导入仍沿用目录中的站点规则', async () => {
  const ui = setup(p => p.endsWith('/catalog') ? { rules: { dailyHours: 7, mappings: [] } } : undefined)
  await settle()
  set(ui.root, '工时', 2)
  button(ui.root, '保存修改').click(); await settle()
  assert.equal(input(ui.root, '导入每日分配目标').value, '7')
  assert.equal('rules' in ui.calls.find(c => c.method === 'PATCH').body, false)
  ui.mounted.destroy()
})

test('历史编辑记录按需列出当时的前后值', async () => {
  const ui = setup(p => {
    if (p !== '/api/worklogs/b1') return
    const b = batch()
    function snapshot(hours) { return { rows: [{ ...b.rows[0], hours }], rules: b.rules, mode: b.mode } }
    b.history = [{ action: 'edit', revision: 1, before: snapshot(3) }, { action: 'edit', revision: 2, before: snapshot(4) }]
    return b
  }); await settle()
  const detail = nodes(ui.root).filter(n => n.tagName === 'details' && n.children[0]?.textContent === '查看变更')[1]
  assert.ok(detail)
  assert.equal(detail.children.length, 1)
  detail.open = true; detail.emit('toggle')
  assert.match(detail.textContent, /编辑前.*编辑后/)
  assert.match(detail.textContent, /现场核对.*工时.*34/)
  ui.mounted.destroy()
})

test('跨日同事项分别自动生成任务名，修改日期或工作内容保留自定义名', async () => {
  const b = batch()
  b.rows[0].work = '巡检'
  b.rows[0].name = b.rows[0].date + ' 巡检'
  b.rows.push({ ...b.rows[0], id: 'custom', work: '检查图纸', name: '自定义任务名' })
  const ui = setup((p, o) => p === '/api/worklogs/b1' && !o.method ? b : undefined)
  await settle()
  const rows = () => nodes(ui.root).find(n => n.tagName === 'table' && n.className === 'wl-rows').children[1].children
  assert.equal(input(rows()[0], '工作事项').value, '巡检')
  set(rows()[0], '日期', '2026-10-16')
  assert.match(input(rows()[0], '禅道任务名').placeholder, /2026-10-16 巡检/)
  set(rows()[1], '工作事项', '重新检查图纸')
  assert.equal(input(rows()[1], '禅道任务名').value, '自定义任务名')
  button(ui.root, '添加工时').click()
  set(rows()[2], '日期', '2026-10-17')
  set(rows()[2], '工作事项', '巡检')
  button(ui.root, '保存修改').click(); await settle()
  const { rows: sent } = ui.calls.find(c => c.method === 'PATCH').body
  assert.equal(sent[0].name, '')
  assert.equal(sent[2].name, '')
  assert.deepEqual([sent[0].date, sent[2].date], ['2026-10-16', '2026-10-17'])
  assert.deepEqual([sent[0].work, sent[2].work], ['巡检', '巡检'])
  assert.equal(sent[1].name, '自定义任务名')
  ui.mounted.destroy()
})

test('真实保存审计展示执行阶段、任务编号和批次状态，编辑与对应保存只显示一次', async () => {
  const ui = setup(p => {
    if (p !== '/api/worklogs/b1') return
    const b = batch(), row = b.rows[0]
    b.history = [
      { action: 'create', revision: 1 },
      { action: 'edit', revision: 1, before: { rows: [row], rules: b.rules, mode: b.mode } },
      { action: 'save', revision: 2, changes: [{ rowId: row.id, before: row, after: { ...row, hours: 5 } }], fields: [] },
      { action: 'save', revision: 3, changes: [{ rowId: row.id, before: { ...row, stage: 'created' }, after: { ...row, taskId: 27, stage: 'verified' } }], fields: [{ field: 'state', before: 'running', after: 'completed' }] },
    ]
    return b
  })
  await settle()
  const changes = nodes(ui.root).filter(n => n.tagName === 'details' && n.children[0]?.textContent === '查看变更')
  assert.equal(changes.length, 2)
  assert.equal(changes[0].children.length, 1)
  changes[0].open = true; changes[0].emit('toggle')
  assert.match(changes[0].textContent, /执行阶段已创建已核验/)
  assert.match(changes[0].textContent, /任务编号—27/)
  assert.match(changes[0].textContent, /批次状态执行中已完成/)
  ui.mounted.destroy()
})

test('选择 Excel 自动生成明细，修改规则后重新生成预览', async () => {
  const ui = setup((p, o) => {
    if (p === '/api/worklogs') return { batches: [] }
    if (p.endsWith('/import')) return { ...batch('imported'), rules: o.body.rules || batch().rules }
  }); await settle()
  const file = input(ui.root, '工时文件')
  file.files = [{ name: '日志.xlsx', size: 200 }]; file.emit('change'); await settle()
  assert.equal(ui.calls.filter(c => c.path.endsWith('/import')).length, 1)
  assert.ok(input(ui.root, '工作事项'))
  assert.equal(nodes(ui.root).some(n => n.tagName === 'button' && n.textContent === '新建工时表'), false)
  set(ui.root, '每日分配目标', 6)
  button(ui.root, '重新生成预览').click(); await settle()
  const imports = ui.calls.filter(c => c.path.endsWith('/import'))
  assert.equal(imports.length, 2)
  assert.equal(imports[1].body.rules.dailyHours, 6)
  assert.equal(imports[1].body.fileBase64, 'eGxzeA==')
  assert.equal(ui.calls.some(c => c.path.endsWith('/submit')), false)
  ui.mounted.destroy()
})
