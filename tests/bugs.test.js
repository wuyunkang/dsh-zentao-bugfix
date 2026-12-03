import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  htmlToText, normalizeBug, buildPrompt, BUG_LABELS,
  splitSteps, extractImages, MAX_IMAGES,
} from '../lib/bugs.js'

test('splitSteps：把「期望结果」从重现步骤里切出来（禅道没有独立字段，只能这么拆）', () => {
  const text = '1. 打开登录页\n2. 点提交\n\n期望结果：跳转到首页'
  const parts = splitSteps(text)
  assert.equal(parts.steps, '1. 打开登录页\n2. 点提交')
  assert.equal(parts.expect, '期望结果：跳转到首页')

  // 标签的几种常见写法都认
  for (const label of ['预期结果', '期望效果', 'Expected result', '[期望结果]', '【预期结果】']) {
    const parsed = splitSteps('1. 点一下\n' + label + '：应该弹窗')
    assert.equal(parsed.steps, '1. 点一下', label)
    assert.match(parsed.expect, /应该弹窗/)
  }
})

test('splitSteps：没有标签就整段都是重现步骤 —— 不编造期望结果', () => {
  const parts = splitSteps('1. 打开\n2. 点按钮\n按钮没反应')
  assert.equal(parts.steps, '1. 打开\n2. 点按钮\n按钮没反应')
  assert.equal(parts.expect, '')

  assert.deepEqual(splitSteps(''), { steps: '', expect: '' })
  assert.deepEqual(splitSteps(null), { steps: '', expect: '' })
})

test('extractImages：相对路径补成绝对地址、去重、保留 alt', () => {
  const html = [
    '<p>看图：</p>',
    '<img src="/zentao/file-read-11.png" alt="报错截图">',
    '<img src="file-read-11.png">',
    '<img src="https://cdn.example.com/a.jpg" alt="外链">',
    '<img src="data:image/png;base64,AAAA" alt="粘贴的图">',
    '<img src="/zentao/file-read-12.gif">',
  ].join('')

  const result = extractImages(html, 'https://zt.example.com/zentao/')
  // total = 去重后确实出现过的图片数；images = 真正会带上/列出的
  assert.equal(result.total, 4)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.images, [
    { kind: 'remote', url: 'https://zt.example.com/zentao/file-read-11.png', alt: '报错截图' },
    { kind: 'remote', url: 'https://cdn.example.com/a.jpg', alt: '外链' },
    { kind: 'data', mediaType: 'image/png', base64: 'AAAA', alt: '粘贴的图' },
    { kind: 'remote', url: 'https://zt.example.com/zentao/file-read-12.gif', alt: '' },
  ])
  // 同一条地址写两次只算一张
  const urls = result.images.map((image) => image.url)
  assert.equal(urls.filter((url) => url === 'https://zt.example.com/zentao/file-read-11.png').length, 1)
})

test('extractImages：超过上限就截断，并如实回报还有多少没带上', () => {
  const html = Array.from({ length: MAX_IMAGES + 3 }, (_, index) => '<img src="/f-' + index + '.png">').join('')
  const result = extractImages(html, 'https://zt.example.com')
  assert.equal(result.images.length, MAX_IMAGES)
  assert.equal(result.total, MAX_IMAGES + 3)
  assert.equal(result.truncated, true)
})

test('extractImages：没有图片 / 非图片 src（脚本、附件链接）都不算', () => {
  assert.deepEqual(extractImages('<p>纯文本</p>', 'https://x.com'), { images: [], total: 0, truncated: false })
  const html = '<img src="javascript:alert(1)"><img data-src="/lazy.png"><a href="/a.zip">附件</a><img src="/ok.png">'
  const result = extractImages(html, 'https://x.com')
  assert.deepEqual(result.images, [{ kind: 'remote', url: 'https://x.com/ok.png', alt: '' }])
})

test('extractImages：非法站点地址不炸，只是拼不出绝对地址的那些被跳过', () => {
  const result = extractImages('<img src="/a.png">', '')
  assert.deepEqual(result.images, [])
  assert.equal(result.total, 1)
})

test('normalizeBug：带上期望结果、图片清单与更多现场字段', () => {
  const bug = normalizeBug({
    id: 7,
    title: '提交没反应',
    steps: '<p>1. 打开登录页</p><p>2. 点提交</p><p>期望结果：跳转到首页</p><p><img src="/file-read-9.png" alt="截图"></p>',
    openedBuild: 'trunk',
    os: 'windows',
    browser: 'chrome',
    lastEditedDate: '2026-02-01 09:00:00',
  }, { siteUrl: 'https://zt.example.com' })

  assert.equal(bug.steps, '1. 打开登录页\n2. 点提交')
  assert.equal(bug.expect, '期望结果：跳转到首页')
  assert.equal(bug.openedBuild, 'trunk')
  assert.equal(bug.os, 'windows')
  assert.equal(bug.browser, 'chrome')
  assert.equal(bug.lastEditedDate, '2026-02-01 09:00:00')
  assert.deepEqual(bug.images, [{ kind: 'remote', url: 'https://zt.example.com/file-read-9.png', alt: '截图' }])
})

test('normalizeBug：没有期望结果标签时 expect 为空串，图片清单为空数组', () => {
  const bug = normalizeBug({ id: 8, steps: '<p>就是没反应</p>' }, { siteUrl: 'https://x.com' })
  assert.equal(bug.expect, '')
  assert.deepEqual(bug.images, [])
})


test('htmlToText：段落与 <br> 变行，标签去掉，实体还原', () => {
  assert.equal(
    htmlToText('<p>1. 打开页面</p><p>2. 点按钮<br/>没反应</p>'),
    '1. 打开页面\n2. 点按钮\n没反应',
  )
  assert.equal(htmlToText('&lt;script&gt; &amp;&amp; &quot;x&quot; &#39;y&#39;'), '<script> && "x" \'y\'')
  assert.equal(htmlToText('&nbsp;缩进 &nbsp;'), '缩进')
  assert.equal(htmlToText(''), '')
  assert.equal(htmlToText(null), '')
  assert.equal(htmlToText(undefined), '')
  // 纯文本原样返回，不丢内容
  assert.equal(htmlToText('就是一段纯文本'), '就是一段纯文本')
  // 连续空行压成一个换行
  assert.equal(htmlToText('<p>a</p><p></p><p></p><p>b</p>'), 'a\nb')
})

test('normalizeBug：字段齐全时逐项落到稳定形状', () => {
  const bug = normalizeBug({
    id: 101,
    title: '按钮点不动',
    status: 'active',
    severity: 2,
    pri: 1,
    type: 'codeerror',
    assignedTo: 'dev1',
    openedBy: 'qa1',
    product: 3,
    productName: '产品A',
    project: 5,
    projectName: '项目A',
    execution: 31,
    executionName: '迭代一',
    module: 12,
    keywords: '登录 按钮',
    os: 'windows',
    browser: 'chrome',
    steps: '<p>1. 打开登录页</p><p>2. 点提交</p>',
    openedDate: '2026-01-02 10:00:00',
    resolution: '',
    confirmed: 0,
  }, { siteUrl: 'https://zt.example.com' })

  assert.equal(bug.id, '101')
  assert.equal(bug.numericId, 101)
  assert.equal(bug.title, '按钮点不动')
  assert.equal(bug.status, 'active')
  assert.equal(bug.statusLabel, '激活')
  assert.equal(bug.severityLabel, '严重')
  assert.equal(bug.priLabel, '最高')
  assert.equal(bug.typeLabel, '代码错误')
  assert.equal(bug.assignedTo, 'dev1')
  assert.equal(bug.projectName, '项目A')
  assert.equal(bug.executionName, '迭代一')
  assert.equal(bug.steps, '1. 打开登录页\n2. 点提交')
  assert.match(bug.stepsHtml, /<p>1\. 打开登录页<\/p>/)
  assert.equal(bug.url, 'https://zt.example.com/bug-view-101.html')
  assert.equal(bug.confirmed, false)
})

test('normalizeBug：字段缺失不崩，也不把 undefined 漏给上层', () => {
  const bug = normalizeBug({ id: 7 })
  assert.equal(bug.id, '7')
  assert.equal(bug.title, '')
  assert.equal(bug.status, '')
  assert.equal(bug.assignedTo, '')
  assert.equal(bug.steps, '')
  assert.equal(bug.projectName, '')
  assert.equal(bug.url, null)
  for (const [key, value] of Object.entries(bug)) {
    assert.notEqual(value, undefined, key + ' 不该是 undefined')
    // url 依赖 siteUrl、numericId 依赖禅道给的 id：这两个允许为 null，其余一律有值。
    if (key !== 'url' && key !== 'numericId') assert.notEqual(value, null, key + ' 不该是 null')
  }
})

test('normalizeBug：未登记的枚举值原样保留，不猜也不吞', () => {
  const bug = normalizeBug({ id: 8, status: 'weird', severity: 9, pri: 9, type: 'unknown-x', resolution: 'postponed' }, {})
  assert.equal(bug.statusLabel, 'weird')
  assert.equal(bug.severityLabel, '9')
  assert.equal(bug.priLabel, '9')
  assert.equal(bug.typeLabel, 'unknown-x')
  assert.equal(bug.resolutionLabel, '延期处理')
})

test('normalizeBug：confirmed 兼容 1/0 与 true/false', () => {
  assert.equal(normalizeBug({ id: 1, confirmed: 1 }).confirmed, true)
  assert.equal(normalizeBug({ id: 1, confirmed: '1' }).confirmed, true)
  assert.equal(normalizeBug({ id: 1, confirmed: true }).confirmed, true)
  assert.equal(normalizeBug({ id: 1, confirmed: 0 }).confirmed, false)
  assert.equal(normalizeBug({ id: 1 }).confirmed, false)
})

test('buildPrompt：内置文案只带编号、标题、地址与重现步骤', () => {
  const bug = normalizeBug({
    id: 101,
    title: '按钮点不动',
    status: 'active',
    severity: 2,
    pri: 1,
    assignedTo: 'dev1',
    projectName: '项目A',
    executionName: '迭代一',
    steps: '<p>1. 打开登录页</p>',
  }, { siteUrl: 'https://zt.example.com' })

  const text = buildPrompt(bug, {})
  assert.match(text, /【禅道 Bug #101】按钮点不动/)
  assert.match(text, /https:\/\/zt\.example\.com\/bug-view-101\.html/)
  assert.match(text, /1\. 打开登录页/)
  assert.match(text, /请定位并修复/)
})

test('buildPrompt：标题 / 重现步骤 / 期望结果都在，但**不带**那几行元数据', () => {
  const bug = normalizeBug({
    id: 101,
    title: '按钮点不动',
    status: 'active',
    severity: 2,
    pri: 1,
    type: 'codeerror',
    assignedTo: 'dev1',
    openedBy: 'qa1',
    openedDate: '2026-01-02 10:00:00',
    projectName: '项目A',
    executionName: '迭代一',
    openedBuild: 'trunk',
    os: 'windows',
    browser: 'chrome',
    steps: '<p>1. 打开登录页</p><p>2. 点提交</p><p>期望结果：跳转到首页</p>',
  }, { siteUrl: 'https://zt.example.com' })

  const text = buildPrompt(bug, {})
  // 要的：重现步骤与期望结果分开写
  assert.match(text, /重现步骤：\n1\. 打开登录页\n2\. 点提交/)
  assert.match(text, /期望结果：\n期望结果：跳转到首页/)

  // 不要的：所属/产品、状态、严重程度、优先级、类型、指派给、创建者、创建时间、影响版本、环境
  for (const noise of ['所属', '产品：', '状态：', '严重程度', '优先级', '类型：', '指派给', '创建者', '创建时间', '影响版本', '环境：']) {
    assert.doesNotMatch(text, new RegExp(noise), '不该出现：' + noise)
  }
})

test('buildPrompt：占位符为空时压掉多余空行（没有图片就没有「图片」那一段）', () => {
  const bug = normalizeBug({ id: 7, title: '纯文字 Bug', steps: '<p>步骤</p>' }, {})
  const text = buildPrompt(bug, {})
  assert.doesNotMatch(text, /图片/)
  assert.doesNotMatch(text, /\n{3,}/)
  assert.equal(text, text.trim())
})

test('buildPrompt：没有期望结果时明确写「禅道未填写」，而不是留空让人以为漏了', () => {
  const bug = normalizeBug({ id: 9, title: 'x', steps: '<p>步骤一</p>' }, {})
  const text = buildPrompt(bug, {})
  assert.match(text, /期望结果：\n（禅道未填写）/)
})

test('buildPrompt：有图时把图片清单写清楚（图会随消息一起发）', () => {
  const bug = normalizeBug({
    id: 11,
    title: '带图的 Bug',
    steps: '<p>看截图</p><p><img src="/f-1.png" alt="图一"></p><p><img src="/f-2.png"></p>',
  }, { siteUrl: 'https://zt.example.com' })

  const text = buildPrompt(bug, {})
  assert.match(text, /https:\/\/zt\.example\.com\/f-1\.png/)
  assert.match(text, /图一/)
  assert.match(text, /图片/)
})

test('buildPrompt：缺失字段写「（禅道未填写）」，绝不出现 undefined', () => {
  const bug = normalizeBug({ id: 9 }, {})
  const text = buildPrompt(bug, {})
  assert.match(text, /【禅道 Bug #9】/)
  assert.doesNotMatch(text, /undefined/)
  assert.doesNotMatch(text, /null/)
  assert.match(text, /（禅道未填写）/)
})

test('buildPrompt：自定义模板替换占位符，未知占位符原样留下（不静默吞掉）', () => {
  const bug = normalizeBug({ id: 42, title: '标题', steps: 'abc' }, { siteUrl: 'https://x.com' })
  const text = buildPrompt(bug, { template: '修 {id} — {title} — {unknown} — {url}' })
  assert.equal(text, '修 42 — 标题 — {unknown} — https://x.com/bug-view-42.html')
})

test('枚举标签表：状态 / 严重程度 / 优先级 / 解决方案都有中文', () => {
  assert.equal(BUG_LABELS.status.closed, '已关闭')
  assert.equal(BUG_LABELS.severity[1], '致命')
  assert.equal(BUG_LABELS.severity[4], '轻微')
  assert.equal(BUG_LABELS.pri[4], '低')
  assert.equal(BUG_LABELS.resolution.fixed, '已解决')
  assert.equal(BUG_LABELS.resolution.wontfix ?? BUG_LABELS.resolution.willnotfix, '不予解决')
})
