/** 工时工作台。宿主提供认证 API、下载及挂载生命周期。 */
;(function () {
  'use strict'
  var BASE = '/api/worklogs'
  var STATES = { draft: '草稿', running: '执行中', paused: '已暂停', failed: '失败', completed: '已完成', history: '只读回执' }
  var STAGES = { creating: '创建中', created: '已创建', finishing: '完成中', finished: '已完成', verified: '已核验', failed: '失败', uncertain: '待核实', skipped: '已跳过' }
  var TASK_TYPES = { design: '设计', devel: '开发', request: '需求', test: '测试', study: '研究', discuss: '讨论', ui: '界面', affair: '事务', misc: '其他' }
  var COLUMNS = { date: '工作日期', work: '工作内容', hours: '工时', projectName: '项目名称', projectId: '项目编号', submittedDate: '原提交日期', sourceNumber: '日志序号', itemNumber: '事项序号', originalItem: '原事项内容' }
  var RULE_DEFAULTS = { dailyHours: 8, step: 0.5, tripMinHours: 4, startTime: '09:00', breakStart: '12:00', breakEnd: '13:00', timeZone: 'Asia/Shanghai' }
  var mountCount = 0
  function copy(value) { return JSON.parse(JSON.stringify(value)) }
  function node(tag, text, cls) {
    var el = document.createElement(tag)
    if (text != null) el.textContent = String(text)
    if (cls) el.className = cls
    return el
  }
  function add(parent, tag, text, cls) { return parent.appendChild(node(tag, text, cls)) }
  function choices(labels) { return Object.keys(labels).map(function (id) { return { id: id, name: labels[id] } }) }
  function button(parent, label, fn, disabled, cls) {
    var el = add(parent, 'button', label, cls)
    el.type = 'button'; el.disabled = !!disabled; el.addEventListener('click', fn)
    return el
  }
  function field(parent, label, value, change, type, disabled, hideLabel) {
    var wrap = add(parent, 'label', null, 'wl-field')
    add(wrap, 'span', label, hideLabel ? 'wl-sr-only' : '')
    var el = add(wrap, type === 'textarea' ? 'textarea' : 'input')
    if (type !== 'textarea') el.type = type || 'text'
    if (type === 'checkbox') el.checked = !!value
    else if (type !== 'file') el.value = value == null ? '' : String(value)
    el.disabled = !!disabled
    el.addEventListener(type === 'file' ? 'change' : 'input', function () {
      if (type === 'file') change(el.files && el.files[0] || null)
      else if (type === 'checkbox') change(el.checked)
      else if (type === 'number') change(el.value === '' ? null : Number(el.value))
      else change(el.value)
    })
    return el
  }
  function select(parent, label, value, options, change, disabled, hideLabel) {
    var wrap = add(parent, 'label', null, 'wl-field')
    add(wrap, 'span', label, hideLabel ? 'wl-sr-only' : '')
    var el = add(wrap, 'select')
    options.forEach(function (item) { add(el, 'option', item.name).value = String(item.id) })
    var selected = value == null ? '' : String(value)
    if (selected && !options.some(function (item) { return String(item.id) === selected })) add(el, 'option', selected + '（未在目录中）').value = selected
    el.value = selected; el.disabled = !!disabled
    el.addEventListener('change', function () { change(el.value) })
    return el
  }
  function table(parent, labels, cls, title) {
    var scroll = add(parent, 'div', null, 'wl-table-scroll')
    var el = add(scroll, 'table', null, cls || 'wl-compact')
    if (title) el.setAttribute('aria-label', title)
    var header = add(add(el, 'thead'), 'tr')
    labels.forEach(function (label) { add(header, 'th', label).setAttribute('scope', 'col') })
    return add(el, 'tbody')
  }
  function cell(tr, label, text) { var td = add(tr, 'td', text); td.setAttribute('data-label', label); return td }
  function messageOf(value) { return typeof value === 'string' ? value : value && (value.message || value.hint || value.code) || '' }
  function renderRecord(parent, value) {
    if (value == null) return
    if (typeof value !== 'object') { add(parent, 'span', value); return }
    var list = add(parent, 'dl')
    Object.entries(value).forEach(function (entry) {
      add(list, 'dt', entry[0])
      renderRecord(add(list, 'dd'), entry[1])
    })
  }
  function actualInput(value) { return (value || '').replace(' ', 'T') }
  function actualStamp(value) { return value ? value.replace('T', ' ') + (value.length === 16 ? ':00' : '') : '' }

  function mount(root, opts) {
    if (!root || !opts || typeof opts.api !== 'function') throw new TypeError('工作区需要 root 和 api')
    var s = { batch: null, catalog: {}, batches: [], dirty: false, busy: false, token: null, checkedRevision: null, preflight: null, write: false, actual: false, requestToken: 0, dead: false, timer: null, message: '', error: false, importText: '', columns: [], sourceName: '', sheetName: '', importRules: null, file: null, receipt: null, selected: '', query: '' }
    var shell = add(root, 'section', null, 'wl-workspace')
    shell.setAttribute('aria-label', '工时工作台')
    var projectList = 'wl-projects-' + ++mountCount
    var actions, feedback, timeConfirmationControl, total, refreshSummaries, rowNumber = 0, openDetails = new Set()
    function section(label) { var area = add(shell, 'section', null, 'wl-card'); add(area, 'h3', label); return area }
    function details(parent, title, key, cls) {
      var group = add(parent, 'details', null, cls)
      add(group, 'summary', title)
      group.open = openDetails.has(key)
      group.addEventListener('toggle', function () { if (group.open) openDetails.add(key); else openDetails.delete(key) })
      return group
    }
    function cancelPoll() { if (s.timer !== null) clearTimeout(s.timer); s.timer = null }
    function path(tail) { return BASE + '/' + encodeURIComponent(s.batch.id) + (tail || '') }
    function fail(error) {
      s.error = true
      s.message = error && (error.status === 401 || /401|not-logged-in|unauthorized|E_LOGIN/.test(error.code || ''))
        ? '登录已失效（401），请在禅道面板重新登录。'
        : String(error && error.message || error) + (error && error.hint ? ' · ' + error.hint : '')
      if (typeof opts.onError === 'function') { try { opts.onError(error) } catch (_) {} }
    }
    function invalidate(keepTimes) {
      if (s.batch && !keepTimes) {
        s.batch.timeConfirmed = false
        if (timeConfirmationControl) timeConfirmationControl.checked = false
      }
      s.dirty = true; s.token = null; s.checkedRevision = null; s.preflight = null; s.write = false; s.actual = false
      s.message = ''; s.error = false
      if (feedback) { feedback.remove(); feedback = null }
      if (total) updateTotal()
      if (refreshSummaries) refreshSummaries()
      updateActions()
    }
    function editable() { return !!s.batch && !s.busy && s.batch.state === 'draft' }
    function schedule() {
      cancelPoll()
      if (!s.dead && s.batch && s.batch.state === 'running') s.timer = setTimeout(function () { loadBatch(s.batch.id, true) }, 2000)
    }
    async function run(action) {
      if (s.busy || s.dead) return
      cancelPoll()
      var ticket = ++s.requestToken
      s.busy = true; s.message = ''; s.error = false; render()
      function current() { return !s.dead && ticket === s.requestToken }
      try { await action(current) } catch (error) { if (current()) fail(error) }
      finally { if (current()) { s.busy = false; render(); schedule() } }
    }
    function accept(batch) {
      if (s.selected !== batch.id) { s.query = ''; openDetails = new Set() }
      s.batch = copy(batch); s.selected = batch.id; s.dirty = false; s.token = null; s.checkedRevision = null; s.write = false; s.actual = false; s.preflight = null
      s.savedRules = JSON.stringify(s.batch.rules || s.catalog.rules || RULE_DEFAULTS)
      var item = { id: batch.id, state: batch.state, source: batch.source, account: batch.account, summary: batch.summary, createdAt: batch.createdAt }
      var index = s.batches.findIndex(function (b) { return b.id === batch.id })
      if (index < 0) s.batches.unshift(item); else s.batches[index] = item
    }
    async function loadBatch(id, poll) {
      if (s.dirty && !poll) {
        await run(async function (current) {
          if (!await save(current)) return
          var batch = await opts.api(BASE + '/' + encodeURIComponent(id))
          if (current()) accept(batch)
        })
        return
      }
      cancelPoll()
      var ticket = ++s.requestToken
      if (!poll) { s.busy = true; s.batch = null; s.token = null; s.preflight = null; s.query = ''; openDetails = new Set(); s.selected = id; render() }
      try {
        var batch = await opts.api(BASE + '/' + encodeURIComponent(id))
        if (s.dead || ticket !== s.requestToken) return
        accept(batch); s.message = ''; s.error = false
      } catch (error) { if (!s.dead && ticket === s.requestToken) fail(error) }
      finally { if (!s.dead && ticket === s.requestToken) { s.busy = false; render(); schedule() } }
    }
    async function refresh() {
      await run(async function (current) {
        var data = await Promise.all([opts.api(BASE), opts.api(BASE + '/catalog')])
        if (!current()) return
        s.batches = data[0].batches || []; s.catalog = data[1] || {}
        if (!s.batch && s.batches.length) {
          var batch = await opts.api(BASE + '/' + encodeURIComponent(s.batches[0].id))
          if (current()) accept(batch)
        }
      })
    }
    function checkMappings(rules) {
      if ((rules.mappings || []).some(function (m) { return !m.keywords.length || !m.projectName.trim() })) throw new Error('请在每条项目规则中填写关键词和项目名称，或删除空规则。')
    }
    function ruleFields(area, rules, disabled, prefix, changed) {
      var grid = add(area, 'div', null, 'wl-form-grid')
      ;[['dailyHours', '每日分配目标', 'number'], ['tripMinHours', '船厂出差最低工时', 'number'], ['startTime', '每日开始时间', 'time'], ['breakStart', '午休开始', 'time'], ['breakEnd', '午休结束', 'time'], ['timeZone', '时区', 'text']].forEach(function (item) {
        var key = item[0]
        var el = field(grid, prefix + item[1], rules[key] == null ? RULE_DEFAULTS[key] : rules[key], function (v) { rules[key] = v; changed() }, item[2], disabled)
        if (item[2] === 'number') { el.step = '0.5'; el.min = key === 'dailyHours' ? '0.5' : '0' }
      })
      var mappings = Array.isArray(rules.mappings) ? rules.mappings : []
      if (rules.mappings && !Array.isArray(rules.mappings)) rules.mappings = mappings
      add(area, 'h4', '关键词与项目')
      var body = table(area, ['匹配关键词', '目标项目', '操作'])
      mappings.forEach(function (mapping, index) {
        if (!mapping || typeof mapping !== 'object') mapping = mappings[index] = { keywords: [], projectName: '' }
        if (!Array.isArray(mapping.keywords)) mapping.keywords = mapping.keywords ? [String(mapping.keywords)] : []
        if (typeof mapping.projectName !== 'string') mapping.projectName = ''
        var tr = add(body, 'tr')
        var kw = field(cell(tr, '匹配关键词'), prefix + '匹配关键词', mapping.keywords.join('，'), function (v) { mapping.keywords = v.split(/[，,、；;\n]/).map(function (word) { return word.trim() }).filter(Boolean); changed() }, 'text', disabled, true)
        kw.placeholder = '多个关键词用逗号分隔'
        var target = field(cell(tr, '目标项目'), prefix + '目标项目', mapping.projectName, function (v) { mapping.projectName = v; changed() }, 'text', disabled, true)
        target.setAttribute('list', projectList)
        button(cell(tr, '操作'), prefix + '删除规则', function () { mappings.splice(index, 1); changed(); render() }, disabled)
      })
      button(area, prefix + '添加项目规则', function () { if (!rules.mappings) rules.mappings = mappings; mappings.push({ keywords: [], projectName: '' }); changed(); render() }, disabled)
    }
    function columnFields(area) {
      var rows = s.columns, body = table(area, ['工时字段', '原表列名', '操作'])
      rows.forEach(function (row) {
        var tr = add(body, 'tr')
        var available = choices(COLUMNS).filter(function (f) { return !rows.some(function (r) { return r !== row && r.key === f.id }) })
        select(cell(tr, '工时字段'), '工时字段', row.key, available, function (v) { row.key = v; render() }, s.busy, true)
        field(cell(tr, '原表列名'), '原表列名', row.name, function (v) { row.name = v }, 'text', s.busy, true)
        button(cell(tr, '操作'), '删除映射', function () { rows.splice(rows.indexOf(row), 1); render() }, s.busy)
      })
      button(area, '添加列映射', function () {
        var next = Object.keys(COLUMNS).find(function (key) { return !rows.some(function (r) { return r.key === key }) })
        if (next) { rows.push({ key: next, name: '' }); render() }
      }, s.busy || rows.length === Object.keys(COLUMNS).length)
    }
    function workbookBytes(file) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader()
        reader.onerror = function () { reject(new Error('文件读取失败')) }
        reader.onload = function () { resolve(String(reader.result).split(',')[1]) }
        reader.readAsDataURL(file)
      })
    }
    function parseFile(text, label) {
      try { return JSON.parse(text.replace(/^\uFEFF/, '')) } catch (_) { throw new Error(label + '格式错误，请选择有效的文件。') }
    }
    async function importWork(current, previewRules) {
      var body = { sourceName: s.sourceName.trim() || '粘贴日志', columnMap: {} }
      s.columns.forEach(function (r) { if (!r.name.trim()) throw new Error('请填写原表列名，或删除空映射。'); body.columnMap[r.key] = r.name.trim() })
      var importRules = previewRules || s.importRules
      if (importRules) { checkMappings(importRules); body.rules = copy(importRules) }
      if (s.file) {
        if (s.file.size > 10 * 1024 * 1024) throw new Error('工时文件不得超过 10 MiB')
        body.sourceName = s.sourceName.trim() ? s.sourceName.trim() + ' (' + s.file.name + ')' : s.file.name
        if (/\.xlsx$/i.test(s.file.name)) { if (s.sheetName.trim()) body.sheetName = s.sheetName.trim(); body.fileBase64 = await workbookBytes(s.file) }
        else if (/\.json$/i.test(s.file.name)) {
          body.rows = parseFile(await s.file.text(), '工时文件')
          if (!Array.isArray(body.rows)) throw new Error('请选择包含日志列表的文件；历史回执请从回执入口导入。')
        } else throw new Error('请选择 XLSX 工作簿或 JSON 日志文件')
      } else {
        if (!s.importText.trim()) throw new Error('请粘贴带表头的表格，或选择工时文件。')
        body.text = s.importText
      }
      if (!current() || !await save(current)) return
      var batch = await opts.api(BASE + '/import', { method: 'POST', body: body })
      if (current()) { accept(batch); s.previewFileBatch = s.file ? batch.id : null; s.message = '已生成 ' + batch.rows.length + ' 条明细。' }
    }
    function renderImport() {
      var area = section('导入日志')
      var grid = add(area, 'div', null, 'wl-form-grid')
      field(grid, '来源名称', s.sourceName, function (v) { s.sourceName = v }, 'text', s.busy).placeholder = '可选'
      var upload = field(grid, '工时文件', '', function (file) { s.file = file; s.previewFileBatch = null; if (file) s.importText = ''; if (file && /\.xlsx$/i.test(file.name)) run(importWork); else render() }, 'file', s.busy)
      upload.accept = '.xlsx,.json'
      var chosen = s.file && add(grid, 'small', s.file.name)
      field(grid, '工作表名称', s.sheetName, function (v) { s.sheetName = v }, 'text', s.busy).placeholder = '默认首个有数据的工作表'
      field(area, '粘贴表格（含表头）', s.importText, function (v) { s.importText = v; if (s.file) { s.file = null; upload.value = ''; if (chosen) chosen.remove() } }, 'textarea', s.busy).placeholder = '从 Excel 复制工作日期、工作内容等列'
      var columns = details(area, '自定义列映射', 'columns')
      columnFields(columns)
      var rulesArea = details(area, '导入规则', 'importRules')
      var rules = s.importRules || copy(s.catalog.rules || RULE_DEFAULTS)
      ruleFields(rulesArea, rules, s.busy, '导入', function () { s.importRules = rules })
      button(rulesArea, '保存导入规则', function () { run(async function (current) {
        checkMappings(rules)
        var saved = await opts.api(BASE + '/rules', { method: 'PUT', body: { rules: rules } })
        if (current()) { s.catalog.rules = saved; s.importRules = null; s.message = '导入规则已保存。' }
      }) }, s.busy)
      button(area, '生成预览', function () { run(importWork) }, s.busy)
      var history = details(area, '从文件导入只读回执', 'receipt')
      var file = field(history, '回执文件', '', function (v) { s.receipt = v; render() }, 'file', s.busy)
      file.accept = '.json'
      if (s.receipt) add(history, 'small', s.receipt.name)
      button(history, '导入本地回执', function () { run(async function (current) {
        if (!s.receipt || !/\.json$/i.test(s.receipt.name)) throw new Error('请选择 JSON 回执文件')
        if (s.receipt.size > 10 * 1024 * 1024) throw new Error('回执文件不得超过 10 MiB')
        var receipt = parseFile(await s.receipt.text(), '回执文件')
        if (!current() || !await save(current)) return
        var batch = await opts.api(BASE + '/receipts/import', { method: 'POST', body: { receipt: receipt } })
        if (current()) { accept(batch); s.message = '已导入本地只读回执。' }
      }) }, s.busy || !s.receipt)
    }

    function users() { return [{ id: '', name: '选择负责人' }].concat((s.catalog.users || []).map(function (u) { return { id: u.account, name: u.realname ? u.realname + ' (' + u.account + ')' : u.account } })) }
    function executions(projectId) { return (s.catalog.executions || []).filter(function (e) { return !Number(e.deleted) && String(e.project && e.project.id || e.projectId || e.project) === String(projectId) }) }
    function addRow() {
      var b = s.batch, last = b.rows[b.rows.length - 1]
      var date = last && last.date
      if (!date) {
        try { date = new Intl.DateTimeFormat('sv-SE', { timeZone: b.rules && b.rules.timeZone || 'Asia/Shanghai' }).format(new Date()) }
        catch (_) { date = '' }
      }
      var row = { newRow: true, id: 'manual-' + Date.now() + '-' + ++rowNumber, date: date, dateConfirmed: true, name: '', work: '', hours: null, projectId: last && last.projectId || null, projectName: last && last.projectName || '', executionId: last && last.executionId || null, assignedTo: last && last.assignedTo || b.account || '', type: 'devel', tripGroup: '', realStarted: '', finishedDate: '' }
      b.rows.push(row); s.query = ''; invalidate()
      return row.id
    }
    function updateTotal() {
      var rows = s.batch.rows, pending = rows.filter(function (r) { return r.hours == null }).length
      var hours = rows.reduce(function (sum, r) { return sum + (Number(r.hours) || 0) }, 0)
      total.textContent = rows.length + ' 条 · ' + hours + ' 小时' + (pending ? ' · ' + pending + ' 条待分配' : '') + (s.dirty ? ' · 未保存' : '')
    }
    function errorRows() {
      var errors = new Set()
      ;(s.preflight && s.preflight.errors || []).forEach(function (e) {
        if (!e || typeof e !== 'object') return
        var row = s.batch.rows[e.rowIndex]
        var id = e.rowId || e.id || row && row.id
        if (id) errors.add(String(id))
      })
      return errors
    }
    function renderRows() {
      var area = section('工时明细'), b = s.batch, disabled = !editable()
      var toolbar = add(area, 'div', null, 'wl-toolbar')
      var query = field(toolbar, '查询工时', s.query, function (v) { s.query = v; paintRows() }, 'search', false)
      query.placeholder = '搜索事项、日期、项目或负责人'
      button(toolbar, '添加工时', function () {
        var id = addRow(); render()
        var name = shell.querySelector && shell.querySelector('[data-edit-row="' + id + '"]')
        if (name) name.focus()
      }, disabled || b.rows.length >= 500)
      total = add(toolbar, 'strong', '', 'wl-summary')
      updateTotal()
      var labels = ['工作事项', '日期', '工时', '项目 / 执行', '负责人', '更多', '操作']
      var body = table(area, labels, 'wl-rows'), matches = add(area, 'small')
      var projects = (s.catalog.projects || []).filter(function (p) { return !Number(p.deleted) })
      var people = users()
      var projectNames = new Map(projects.map(function (p) { return [String(p.id), p.name] }))
      var employeeNames = new Map(people.map(function (p) { return [p.id, p.name] }))
      var executionNames = new Map((s.catalog.executions || []).map(function (e) { return [String(e.id), e.name] }))
      function paintRows() {
        body.replaceChildren()
        var search = s.query.trim().toLowerCase(), count = 0, errors = errorRows()
        b.rows.forEach(function (row, index) {
          var terms = [row.name, row.work, row.date, row.projectName, projectNames.get(String(row.projectId)), executionNames.get(String(row.executionId)), row.assignedTo, employeeNames.get(row.assignedTo), row.taskId]
          if (search && !terms.join(' ').toLowerCase().includes(search)) return
          count++
          var tr = add(body, 'tr', null, row.error || errors.has(String(row.id)) ? 'wl-row-error' : '')
          function change(key) { return function (v) { row[key] = v; invalidate() } }
          var work = cell(tr, labels[0])
          var taskName
          function defaultName() { return ((row.date || '') + ' ' + (row.work || '')).trim() }
          function syncName(key, value) {
            var automatic = !row.name || row.name === defaultName()
            row[key] = value
            if (automatic) { row.name = ''; taskName.value = '' }
            taskName.placeholder = defaultName() || '按日期和事项生成'
            invalidate()
          }
          var workInput = field(work, '工作事项', row.work, function (v) { syncName('work', v) }, 'text', disabled, true)
          workInput.placeholder = '填写工作事项'; workInput.setAttribute('data-edit-row', row.id)
          if (row.original || row.sourceRecord) {
            var original = details(work, '查看原文', 'original-' + row.id)
            renderRecord(original, row.original || row.sourceRecord)
          }
          var date = cell(tr, labels[1])
          field(date, '日期', row.date, function (v) { syncName('date', v) }, 'date', disabled, true)
          if (row.submittedDate && row.submittedDate !== row.date) add(date, 'small', '原日期 ' + row.submittedDate)
          if (row.dateConfirmed === false || row.dateCandidates || row.submittedDate && row.submittedDate !== row.date) field(date, '确认补录日期', row.dateConfirmed, change('dateConfirmed'), 'checkbox', disabled)
          var hours = field(cell(tr, labels[2]), '工时', row.hours, change('hours'), 'number', disabled, true)
          hours.min = '0.5'; hours.step = '0.5'; hours.placeholder = '自动分配'
          var project = cell(tr, labels[3])
          select(project, '项目', row.projectId, [{ id: '', name: '选择项目' }].concat(projects), function (v) {
            row.projectId = v || null
            row.projectName = projectNames.get(v) || ''
            var available = executions(v)
            row.executionId = available.length === 1 ? available[0].id : null
            invalidate(); renderExecution()
          }, disabled)
          var execution = add(project, 'div')
          function renderExecution() {
            execution.replaceChildren()
            select(execution, '执行', row.executionId, [{ id: '', name: '选择执行' }].concat(executions(row.projectId).map(function (e) {
              return { id: e.id, name: e.name + (e.begin || e.end ? ' ' + (e.begin || '…') + '～' + (e.end || '…') : '') }
            })), function (v) { row.executionId = v || null; invalidate() }, disabled)
          }
          renderExecution()
          select(cell(tr, labels[4]), '负责人', row.assignedTo, people, change('assignedTo'), disabled, true)
          var extra = details(cell(tr, labels[5]), '明细', 'more-' + row.id)
          if (row.consumed != null) add(extra, 'p', '实际耗时 ' + row.consumed + ' 小时')
          taskName = field(extra, '禅道任务名', row.name === defaultName() ? '' : row.name, change('name'), 'text', disabled)
          taskName.placeholder = defaultName() || '按日期和事项生成'
          select(extra, '任务类型', row.type || 'devel', choices(TASK_TYPES), change('type'), disabled)
          field(extra, '出差组', row.tripGroup, change('tripGroup'), 'text', disabled)
          ;[['realStarted', '实际开始'], ['finishedDate', '实际结束']].forEach(function (item) {
            field(extra, item[1], actualInput(row[item[0]]), function (v) { row[item[0]] = actualStamp(v); invalidate() }, 'datetime-local', disabled).step = '1'
          })
          var op = cell(tr, labels[6])
          if (row.stage) add(op, 'strong', STAGES[row.stage] || row.stage)
          if (row.taskId) add(op, 'span', '任务 #' + row.taskId)
          if (row.error) add(op, 'p', messageOf(row.error), 'wl-error')
          button(op, '拆分', function () {
            var next = copy(row)
            next.id = 'split-' + Date.now() + '-' + ++rowNumber; next.splitFrom = row.splitFrom || row.id; next.name = ''
            next.hours = row.hours >= 1 ? Math.floor(row.hours) / 2 : null
            if (next.hours != null) row.hours -= next.hours
            next.realStarted = ''; next.finishedDate = ''; delete next.manualTime
            b.rows.splice(index + 1, 0, next); invalidate(); s.message = '请为拆分后的事项填写不同名称。'; render()
          }, disabled || !!row.taskId || row.newRow || b.rows.length >= 500)
          button(op, '删除条目', function () { b.rows.splice(index, 1); invalidate(); render() }, disabled || !!row.taskId)
        })
        if (!count) { var empty = cell(add(body, 'tr'), '', search ? '没有匹配的工时。' : '暂无工时，可添加第一条。'); empty.colSpan = labels.length }
        matches.textContent = search ? '匹配 ' + count + ' / ' + b.rows.length + ' 条' : ''
      }
      paintRows()
    }
    function renderSummaries(batch) {
      var area = details(shell, '工时汇总', 'summaries', 'wl-card')
      var dates = table(area, ['工作日期', '条数', '工时'], 'wl-compact', '按日期汇总')
      var projects = table(area, ['项目', '条数', '工时'], 'wl-compact', '按项目汇总')
      function accumulate(groups, id, label, hours) {
        var group = groups.get(id)
        if (!group) { group = { label: label, count: 0, hours: 0 }; groups.set(id, group) }
        group.count++; group.hours += Number(hours) || 0
      }
      function paint(body, groups, heading) {
        body.replaceChildren()
        Array.from(groups.values()).sort(function (a, b) { return a.label.localeCompare(b.label) }).forEach(function (group) {
          var tr = add(body, 'tr')
          cell(tr, heading, group.label); cell(tr, '条数', group.count); cell(tr, '工时', group.hours)
        })
      }
      refreshSummaries = function () {
        var byDate = new Map(), byProject = new Map()
        batch.rows.forEach(function (row) {
          var project = row.projectName || (row.projectId ? '项目 #' + row.projectId : '待绑定项目')
          accumulate(byDate, row.date, row.date || '待填日期', row.hours)
          accumulate(byProject, row.projectId || project, project, row.hours)
        })
        paint(dates, byDate, '工作日期'); paint(projects, byProject, '项目')
      }
      refreshSummaries()
    }
    async function save(current) {
      if (!s.dirty) return true
      var b = s.batch
      checkMappings(b.rules)
      var body = { revision: b.revision, rows: b.rows, comment: b.comment || '', mode: b.mode || 'create', timeConfirmed: !!b.timeConfirmed }
      var rulesChanged = JSON.stringify(b.rules) !== s.savedRules
      if (rulesChanged) body.rules = b.rules
      var batch = await opts.api(path(), { method: 'PATCH', body: body })
      if (!current()) return false
      accept(batch)
      // 草稿可以暂存不完整的排程规则；目录返回服务端实际采用的站点默认值。
      if (rulesChanged) {
        var catalog = await opts.api(BASE + '/catalog')
        if (!current()) return false
        s.catalog = catalog
      }
      return true
    }
    function renderRules() {
      var b = s.batch, disabled = !editable()
      var area = details(shell, '分配与排程规则', 'rules', 'wl-card')
      ruleFields(area, b.rules, disabled, '', function () { invalidate() })
      button(area, '重新生成预览', function () { run(async function (current) {
        var rules = copy(s.batch.rules)
        await importWork(current, rules)
      }) }, disabled || !s.file || s.previewFileBatch !== b.id)
      if (s.file && s.previewFileBatch === b.id) add(area, 'small', '重新生成会按原文件和当前规则创建新的预览，当前修改会先保存。')
      button(area, '按每日目标重新分配', function () { run(async function (current) {
        if (!await save(current)) return
        var batch = await opts.api(path('/allocate'), { method: 'POST', body: { revision: s.batch.revision } })
        if (current()) { accept(batch); s.message = '已按每日目标重新分配工时。' }
      }) }, disabled || !b.rows.length)
    }
    function renderSubmission() {
      var b = s.batch, disabled = !editable(), area = section('提交工时')
      var grid = add(area, 'div', null, 'wl-form-grid')
      select(grid, '提交模式', b.mode || 'create', [{ id: 'create', name: '仅创建任务（预计工时）' }, { id: 'complete', name: '创建并完成（实际工时）' }], function (v) { b.mode = v; invalidate(); render() }, disabled)
      select(grid, '统一负责人', '', users(), function (v) { if (v) { b.rows.forEach(function (r) { r.assignedTo = v }); invalidate(true); render() } }, disabled || !b.rows.length)
      field(area, '提交备注', b.comment || '', function (v) { b.comment = v; invalidate(true) }, 'text', disabled).placeholder = '选填'
      if (b.mode === 'complete') timeConfirmationControl = field(area, '我已逐条确认实际时间安排', b.timeConfirmed, function (v) { b.timeConfirmed = v; invalidate(true) }, 'checkbox', disabled)
      actions = add(area, 'div', null, 'wl-actions'); renderActions(actions)
    }
    function updateActions() { if (actions && !s.dead) { actions.replaceChildren(); renderActions(actions) } }
    function renderActions(area) {
      var b = s.batch, checked = !!s.token && s.checkedRevision === b.revision && !s.dirty
      var tools = add(area, 'div', null, 'wl-toolbar')
      button(tools, '保存修改', function () { run(async function (current) { if (await save(current)) s.message = '修改已保存。' }) }, !editable() || !s.dirty, 'wl-primary')
      button(tools, '预检', function () { run(async function (current) {
        s.token = null; s.checkedRevision = null; s.write = false; s.actual = false; s.preflight = null
        if (!await save(current)) return
        var result = await opts.api(path('/preflight'), { method: 'POST', body: { revision: s.batch.revision } })
        if (current()) {
          accept(result.batch); s.preflight = result
          s.token = (result.errors || []).length ? null : result.confirmationToken || null; s.checkedRevision = s.batch.revision
          s.message = s.token ? '预检通过，请核对并确认提交。' : '预检未通过，请查看问题。'
        }
      }) }, s.busy || !b.rows.length || !['draft', 'paused', 'failed'].includes(b.state))
      if (s.preflight) {
        ;[['errors', '问题', 'wl-error'], ['warnings', '提醒', 'wl-warning']].forEach(function (group) {
          ;(s.preflight[group[0]] || []).forEach(function (item) {
            var row = item && item.rowId && b.rows.find(function (r) { return r.id === item.rowId })
            add(area, 'p', group[1] + ' · ' + (row ? (row.name || row.date) + ' · ' : '') + messageOf(item), group[2])
          })
        })
      }
      field(area, '确认将本批次写入禅道', s.write, function (v) { s.write = v; updateActions() }, 'checkbox', !checked || s.busy)
      if (b.mode === 'complete') field(area, '确认按表内工时登记实际耗时并完成任务', s.actual, function (v) { s.actual = v; updateActions() }, 'checkbox', !checked || s.busy)
      var resume = ['paused', 'failed'].includes(b.state)
      button(area, resume ? '确认授权并继续执行' : '确认授权并提交', function () { run(async function (current) {
        if (!s.token || s.checkedRevision !== s.batch.revision || s.dirty || !s.write || (s.batch.mode === 'complete' && (!s.actual || !s.batch.timeConfirmed))) throw new Error('请先预检，并完成当前版本的授权确认')
        var body = { revision: s.batch.revision, confirmationToken: s.token, confirmWrite: true }
        if (s.batch.mode === 'complete') body.confirmActual = true
        s.token = null; s.checkedRevision = null
        var batch = await opts.api(path(resume ? '/resume' : '/submit'), { method: 'POST', body: body })
        if (current()) accept(batch)
      }) }, !checked || !s.write || s.busy || (b.mode === 'complete' && (!s.actual || !b.timeConfirmed)) || ['running', 'history', 'completed'].includes(b.state))
      if (b.state === 'running') button(area, '暂停执行', function () { run(async function (current) { var batch = await opts.api(path('/pause'), { method: 'POST', body: { revision: s.batch.revision } }); if (current()) accept(batch) }) }, s.busy)
    }
    function renderExports(parent) {
      var toolbar = add(parent, 'div', null, 'wl-toolbar')
      ;['json', 'xlsx'].forEach(function (format) { button(toolbar, '导出 ' + format.toUpperCase() + ' 回执', function () { run(async function (current) {
        if (!await save(current)) return
        var url = path('/receipt?format=' + format)
        if (typeof opts.download === 'function') { await opts.download(url); return }
        var receipt = await opts.api(url)
        if (!current()) return
        var blob = new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' }), objectUrl = URL.createObjectURL(blob)
        try { var a = add(shell, 'a'); a.href = objectUrl; a.download = 'worklog-' + s.batch.id + '.json'; a.click(); a.remove() } finally { URL.revokeObjectURL(objectUrl) }
      }) }, s.busy || (format === 'xlsx' && typeof opts.download !== 'function')) })
    }
    var auditLabels = {
      name: '禅道任务名', work: '工作事项', date: '日期', hours: '工时', projectId: '项目编号', projectName: '项目', executionId: '执行编号',
      assignedTo: '负责人', type: '任务类型', tripGroup: '出差组', dateConfirmed: '日期确认', realStarted: '实际开始', finishedDate: '实际结束',
      stage: '执行阶段', taskId: '任务编号', state: '批次状态', mode: '提交模式', comment: '提交备注', rules: '分配规则', timeConfirmed: '排程确认',
      estimate: '预计工时', consumed: '实际耗时', actualHours: '实际工时', taskUrl: '任务链接', error: '错误', scheduleError: '排程问题',
      summary: '工时汇总', pauseRequested: '请求暂停', updatedAt: '更新时间', submittedDate: '原提交日期', order: '排列顺序',
      manualTime: '手工排程', finishUncertain: '完成结果待核实', preparationErrors: '导入问题'
    }
    function snapshotChanges(before, after) {
      function indexed(rows) { return new Map((rows || []).map(function (r) { return [r.id, r] })) }
      var oldRows = indexed(before.rows), newRows = indexed(after.rows)
      var ids = new Set(Array.from(oldRows.keys()).concat(Array.from(newRows.keys())))
      return {
        changes: Array.from(ids, function (id) { return { rowId: id, before: oldRows.get(id), after: newRows.get(id) } }),
        fields: Object.keys(before).filter(function (key) { return key !== 'rows' }).map(function (key) { return { field: key, before: before[key], after: after[key] } })
      }
    }
    function renderChanges(area, entry) {
      var body = table(area, ['事项 / 字段', '编辑前', '编辑后'])
      function display(key, value) {
        if (value == null || value === '') return '—'
        if (typeof value === 'boolean') return value ? '是' : '否'
        if (key === 'state') return STATES[value] || value
        if (key === 'stage') return STAGES[value] || value
        if (key === 'type') return TASK_TYPES[value] || value
        if (key === 'mode') return { create: '仅创建', complete: '创建并完成' }[value] || value
        return value
      }
      function diff(label, key, oldValue, value) {
        if (JSON.stringify(oldValue) === JSON.stringify(value)) return
        var tr = add(body, 'tr')
        cell(tr, '事项 / 字段', label)
        renderRecord(cell(tr, '编辑前'), display(key, oldValue))
        renderRecord(cell(tr, '编辑后'), display(key, value))
      }
      ;(entry.changes || []).forEach(function (change) {
        var old = change.before || {}, row = change.after || {}, item = change.after || change.before || {}
        var label = item.name || item.work || item.date || change.rowId
        if (!change.before) label += ' · 新增'
        if (!change.after) label += ' · 删除'
        new Set(Object.keys(old).concat(Object.keys(row))).forEach(function (key) {
          diff(label + ' · ' + (auditLabels[key] || key), key, old[key], row[key])
        })
      })
      ;(entry.fields || []).forEach(function (f) { diff(auditLabels[f.field] || f.field, f.field, f.before, f.after) })
    }
    function renderHistory(area, batch) {
      var events = { create: '创建批次', save: '保存批次', edit: '编辑明细', 'confirmed-submit': '确认提交', 'interrupted-recovery': '恢复中断批次', 'receipt-import-local-only': '导入本地回执' }
      var history = batch.history || []
      if (!history.length) return
      var body = table(area, ['操作时间', '操作', '版本', '记录'])
      var nextSnapshot = batch
      function paired(edit, save) {
        return edit && save && edit.action === 'edit' && save.action === 'save' && save.revision === edit.revision + 1 && (Array.isArray(save.changes) || Array.isArray(save.fields))
      }
      history.slice().reverse().forEach(function (entry, offset) {
        var index = history.length - offset - 1, after = nextSnapshot
        if (entry.before) nextSnapshot = entry.before
        if (paired(entry, history[index + 1])) return
        var tr = add(body, 'tr'), at = new Date(entry.at)
        cell(tr, '操作时间', Number.isFinite(at.getTime()) ? at.toLocaleString('zh-CN', { hour12: false }) : entry.at)
        cell(tr, '操作', paired(history[index - 1], entry) ? events.edit : events[entry.action] || entry.action)
        cell(tr, '版本', entry.revision || '—')
        var record = cell(tr, '记录')
        var stored = (entry.changes || []).length || (entry.fields || []).length
        if (stored || entry.before || entry.timeRule) {
          var detail = add(record, 'details')
          add(detail, 'summary', entry.timeRule && !stored && !entry.before ? '提交时规则' : '查看变更')
          var loaded = false
          detail.addEventListener('toggle', function () {
            if (!detail.open || loaded) return
            loaded = true
            if (stored) renderChanges(detail, entry)
            else if (entry.before) renderChanges(detail, snapshotChanges(entry.before, after))
            else renderRecord(detail, entry.timeRule)
          })
        }
      })
    }
    function render() {
      if (s.dead) return
      actions = null; total = null; refreshSummaries = null; timeConfirmationControl = null; shell.replaceChildren(); shell.setAttribute('aria-busy', String(s.busy))
      var header = add(shell, 'header', null, 'wl-header')
      add(header, 'h2', '工时工作台'); var controls = add(header, 'div', null, 'wl-toolbar')
      button(controls, '刷新列表', refresh, s.busy)
      feedback = null
      if (s.message || s.busy) {
        feedback = add(shell, 'p', s.message || '正在处理…', s.error ? 'wl-error' : 'wl-feedback')
        feedback.setAttribute('role', s.error ? 'alert' : 'status')
      }
      var available = s.batches.map(function (b) {
        var date = b.createdAt ? b.createdAt.slice(0, 10) + ' · ' : ''
        return { id: b.id, name: date + (b.source && b.source.name || b.id) + ' · ' + (STATES[b.state] || b.state) + ' · ' + (b.summary && b.summary.count || 0) + ' 条' }
      })
      var datalist = add(shell, 'datalist'); datalist.id = projectList
      ;(s.catalog.projects || []).forEach(function (p) { if (!Number(p.deleted)) add(datalist, 'option').value = p.name })
      renderImport()
      var previous = details(shell, '历史批次', 'batches', 'wl-card')
      select(previous, '历史批次', s.selected, [{ id: '', name: '选择批次' }].concat(available), function (id) { if (id) loadBatch(id, false) }, (s.busy && !!s.batch) || !s.batches.length)
      if (!s.batch) { if (!s.busy) add(shell, 'p', '选择 Excel 文件生成明细预览。', 'wl-feedback'); return }
      var b = s.batch
      b.rules = b.rules || copy(s.catalog.rules || RULE_DEFAULTS)
      renderRows(); renderSummaries(b); renderRules()
      if (b.scheduleError || b.error) add(shell, 'p', messageOf(b.scheduleError || b.error), 'wl-error')
      add(shell, 'p', [STATES[b.state] || b.state, b.site, b.account].filter(Boolean).join(' · '), 'wl-context')
      renderSubmission()
      var audit = details(shell, '批次信息与回执', 'audit', 'wl-card')
      add(audit, 'p', (b.source && b.source.name || '') + ' · 编号 ' + b.id + ' · 版本 ' + b.revision)
      renderExports(audit); renderHistory(audit, b)
    }
    render(); refresh()
    return { refresh: refresh, hasUnsavedChanges: function () { return s.dirty }, destroy: function () { s.dead = true; ++s.requestToken; cancelPoll(); shell.remove() } }
  }
  globalThis.DSHWorklogs = { mount: mount }
})()

