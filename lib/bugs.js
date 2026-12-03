/**
 * Bug 字段归一化 + 投递文案。
 *
 * 两件事在这里做掉，别的模块就不用各自兜底：
 * 1. 禅道返回的原始 Bug 对象 → 面板与文案共用的稳定形状（所有字段都是字符串/布尔/数字，
 *    绝不出现 undefined，枚举另外附一份中文标签）；
 * 2. 投递到会话的提示词文本。
 *
 * `steps` 在禅道里是富文本 HTML，而会话里给 agent 看的是文本 —— 这里转成纯文本，
 * 同时保留原文供面板折叠展示。
 */
import { bugPageUrl } from './zentao-urls.js'

/** 枚举 → 中文。未登记的值原样显示，不猜也不吞。 */
export const BUG_LABELS = Object.freeze({
  status: Object.freeze({
    active: '激活',
    resolved: '已解决',
    closed: '已关闭',
  }),
  severity: Object.freeze({
    1: '致命',
    2: '严重',
    3: '一般',
    4: '轻微',
  }),
  pri: Object.freeze({
    1: '最高',
    2: '高',
    3: '中',
    4: '低',
  }),
  type: Object.freeze({
    codeerror: '代码错误',
    config: '配置相关',
    install: '安装部署',
    security: '安全相关',
    performance: '性能问题',
    standard: '标准规范',
    automation: '测试脚本',
    designdefect: '设计缺陷',
    codeimprovement: '代码改进',
    others: '其他',
  }),
  resolution: Object.freeze({
    fixed: '已解决',
    notrepro: '无法重现',
    bydesign: '设计如此',
    duplicate: '重复 Bug',
    external: '外部原因',
    postponed: '延期处理',
    willnotfix: '不予解决',
    tostory: '转为需求',
  }),
})

/** 空值在文案里的统一说法：让 agent 看得见「这里禅道没填」，而不是一片空白。 */
export const EMPTY_FIELD = '（禅道未填写）'

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
})

/** 解 HTML 实体：命名、十进制、十六进制。 */
export function decodeEntities(input) {
  const text = String(input ?? '')
  if (!text.includes('&')) return text
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
    if (body.charAt(0) === '#') {
      const isHex = body.charAt(1) === 'x' || body.charAt(1) === 'X'
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch {
        return match
      }
    }
    const named = NAMED_ENTITIES[body]
    return named === undefined ? match : named
  })
}

/**
 * 富文本 → 纯文本：块级标签与 `<br>` 变换行，其余标签去掉，实体还原，
 * 逐行 trim 并丢掉空行。**先处理标签再解实体** —— 顺序反了会把正文里的
 * `&lt;script&gt;` 变成标签再被删掉，等于吃掉用户内容。
 */
export function htmlToText(input) {
  if (input === undefined || input === null) return ''
  let text = String(input)
  if (text.trim() === '') return ''
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<\/(p|div|li|tr|h[1-6]|pre|blockquote|table|ul|ol)\s*>/gi, '\n')
  text = text.replace(/<(p|div|li|tr|h[1-6]|pre|blockquote|table|ul|ol)\b[^>]*>/gi, '\n')
  text = text.replace(/<[^>]*>/g, '')
  text = decodeEntities(text)
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n')
}

/** 一律转成去掉首尾空白的字符串；0 / false 不丢。 */
function asText(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 枚举取标签；没有映射就原样返回。 */
function labelOf(table, value) {
  const key = String(value ?? '').trim()
  if (key === '') return ''
  const label = table[key]
  return label === undefined ? key : label
}

/** 禅道把「是否确认」写成 1/0、'1'/'0'、true/false 几种形态都见过。 */
function asBool(value) {
  if (value === true) return true
  if (value === false) return false
  const text = String(value ?? '').trim().toLowerCase()
  return text === '1' || text === 'true' || text === 'yes'
}

/**
 * @param {object|null|undefined} raw - 禅道 `data.bug` 或列表里的一行
 * @param {{ siteUrl?: string|null }} [options]
 * @returns 稳定形状（所有字段都有值；只有 `url` 可能为 null）
 */
export function normalizeBug(raw, options = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const numericId = Number(source.id)
  const id = Number.isFinite(numericId) && numericId > 0 ? String(numericId) : asText(source.id)
  const siteUrl = typeof options.siteUrl === 'string' && options.siteUrl !== '' ? options.siteUrl : null
  const stepsHtml = asText(source.steps)
  const stepsText = htmlToText(stepsHtml)
  const parts = splitSteps(stepsText)
  const extracted = extractImages(stepsHtml, siteUrl ?? '')

  return {
    id,
    numericId: Number.isFinite(numericId) && numericId > 0 ? numericId : null,
    title: asText(source.title),
    status: asText(source.status),
    statusLabel: labelOf(BUG_LABELS.status, source.status),
    severity: asText(source.severity),
    severityLabel: labelOf(BUG_LABELS.severity, source.severity),
    pri: asText(source.pri),
    priLabel: labelOf(BUG_LABELS.pri, source.pri),
    type: asText(source.type),
    typeLabel: labelOf(BUG_LABELS.type, source.type),
    resolution: asText(source.resolution),
    resolutionLabel: labelOf(BUG_LABELS.resolution, source.resolution),
    confirmed: asBool(source.confirmed),
    assignedTo: asText(source.assignedTo),
    openedBy: asText(source.openedBy),
    resolvedBy: asText(source.resolvedBy),
    closedBy: asText(source.closedBy),
    product: asText(source.product),
    productName: asText(source.productName),
    project: asText(source.project),
    projectName: asText(source.projectName),
    execution: asText(source.execution),
    executionName: asText(source.executionName),
    module: asText(source.module),
    keywords: asText(source.keywords),
    os: asText(source.os),
    browser: asText(source.browser),
    /** 重现步骤（已从「期望结果」标签处切开）。 */
    steps: parts.steps,
    /** 期望结果：禅道没有独立字段，只有能按标签识别出来时才有值。 */
    expect: parts.expect,
    /** 步骤里提到的图片（清单 + 内嵌 data URI），投递时随消息一起发。 */
    images: extracted.images,
    imagesTotal: extracted.total,
    imagesTruncated: extracted.truncated,
    stepsHtml,
    openedBuild: asText(source.openedBuild),
    openedDate: asText(source.openedDate),
    resolvedDate: asText(source.resolvedDate),
    closedDate: asText(source.closedDate),
    lastEditedDate: asText(source.lastEditedDate),
    url: siteUrl === null || id === '' ? null : bugPageUrl(siteUrl, id),
  }
}

/** 一次投递最多带上几张图：再多就不是「顺手看一眼」，而是把会话喂成图库了。 */
export const MAX_IMAGES = 4

/**
 * 「期望结果」在禅道里**没有独立字段**（bug 的 63 个字段里只有 `steps` 富文本），
 * 但填写习惯上它就写在重现步骤里。这里按标签把它切出来单独成段 ——
 * 找不到标签就返回空串：**宁可显示「禅道未填写」，也不去猜哪一句是期望结果**。
 */
const EXPECT_LABEL = /^\s*[[【(（]?\s*(期望|预期)(结果|效果|行为|表现)\s*[】\])）]?\s*[:：]?/i
const EXPECT_LABEL_EN = /^\s*expected\s*(result|behaviou?r)\s*[:：]?/i

/**
 * @param {string} text - 已经转成纯文本的重现步骤
 * @returns {{ steps: string, expect: string }} 期望结果为 '' 时表示禅道没写
 */
export function splitSteps(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw.trim() === '') return { steps: '', expect: '' }
  const lines = raw.split('\n')
  const at = lines.findIndex((line) => EXPECT_LABEL.test(line) || EXPECT_LABEL_EN.test(line))
  if (at < 0) return { steps: raw.trim(), expect: '' }
  return {
    steps: lines.slice(0, at).join('\n').trim(),
    // 标签行原样留着：会话里看到「期望结果：xxx」比单独一句 xxx 更清楚它是什么。
    expect: lines.slice(at).join('\n').trim(),
  }
}

/** 只在富文本里找图片；这些 src 值不算图。 */
const NON_IMAGE_SRC = /^(javascript:|vbscript:|about:|#)/i

/**
 * 从富文本里取出图片清单（去重、限量）。
 *
 * 三种形态都处理：站内相对路径（补成绝对地址，投递时由插件带着 Token 去取）、
 * 外链（原样）、data URI（直接可解，不用再请求）。
 *
 * @param {string} html - 原始 HTML（`bug.stepsHtml`）
 * @param {string} siteUrl - 禅道站点根地址
 * @returns {{ images: object[], total: number, truncated: boolean }}
 */
export function extractImages(html, siteUrl) {
  const text = typeof html === 'string' ? html : ''
  const base = typeof siteUrl === 'string' ? siteUrl.trim() : ''
  const found = []
  const seen = new Set()
  /** 去重后「确实出现过的图片」：用它和 images 的差额说明「有几张没能带上」。 */
  const unique = new Set()

  const push = (image) => {
    const key = image.url ?? image.base64 ?? ''
    if (key === '' || seen.has(key)) return
    seen.add(key)
    if (found.length >= MAX_IMAGES) return
    found.push(image)
  }

  const imgTag = /<img\b[^>]*>/gi
  for (const [tag] of text.matchAll(imgTag)) {
    // 只认 `<img` 自己的 src：`data-src` 这类懒加载占位不是图片地址（`-src=` 不是属性边界）。
    const srcMatch = /(?:^|\s)src\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
    if (srcMatch === null) continue
    const src = (srcMatch[2] ?? srcMatch[3] ?? srcMatch[4] ?? '').trim()
    if (src === '' || NON_IMAGE_SRC.test(src)) continue

    const altMatch = /(?:^|\s)alt\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
    const alt = decodeEntities((altMatch?.[2] ?? altMatch?.[3] ?? altMatch?.[4] ?? '').trim())

    if (/^data:/i.test(src)) {
      const dataMatch = /^data:([^;,]+);base64,(.+)$/i.exec(src)
      if (dataMatch === null) continue
      unique.add(src)
      push({ kind: 'data', mediaType: dataMatch[1].toLowerCase(), base64: dataMatch[2], alt })
      continue
    }

    let absolute = ''
    if (base !== '') {
      try {
        absolute = new URL(src, base.endsWith('/') ? base : base + '/').toString()
      } catch {
        absolute = ''
      }
    } else if (/^https?:\/\//i.test(src)) {
      absolute = src
    }
    // 「有几张图」按**解析后的地址**算：同一张图被写成相对路径与绝对路径两次，只是一张图。
    if (absolute === '' || !/^https?:\/\//i.test(absolute)) {
      unique.add(src)
      continue
    }
    unique.add(absolute)
    push({ kind: 'remote', url: absolute, alt })
  }

  return { images: found, total: unique.size, truncated: unique.size > found.length }
}

/**
 * 给会话看的图片清单。
 *
 * 没有图片时返回**空串**（而不是「（禅道未填写）」）：无图时这一段整段不该出现，
 * `buildPrompt` 末尾会把因此产生的多余空行压掉。有图时连标题一起给，
 * 这样占位符自己就能决定「这一段要不要存在」。
 */
function imageListText(images) {
  if (!Array.isArray(images) || images.length === 0) return ''
  const lines = images.map((image, index) => {
    const label = image.alt !== undefined && image.alt !== '' ? '（' + image.alt + '）' : ''
    const where = image.kind === 'data' ? '内嵌图片' : image.url
    return String(index + 1) + '. ' + where + label
  })
  return '图片（对照清单；图片本身请在禅道页面查看）：\n' + lines.join('\n')
}

/**
 * 内置文案：只留「是哪条 Bug、现象是什么、期望是什么、去哪儿看」。
 *
 * 刻意**不带**所属/产品、状态/严重程度/优先级/类型、指派给/创建者/创建时间、
 * 影响版本/环境这些元数据 —— 用户看过实际效果后点名不要它们：
 * agent 要修的是现象，元数据只会把这段内容撑长。
 */
export const DEFAULT_PROMPT_TEMPLATE = [
  '【禅道 Bug #{id}】{title}',
  '地址：{url}',
  '',
  '重现步骤：',
  '{steps}',
  '',
  '期望结果：',
  '{expect}',
  '',
  '{images}',
  '',
  '请定位并修复该 Bug；修好后按禅道要求补充解决说明与自测结果。',
].join('\n')

/** Bug → 模板占位符。 */
function placeholdersOf(bug) {
  const project = bug.projectName !== '' ? bug.projectName : bug.project
  const execution = bug.executionName !== '' ? bug.executionName : bug.execution
  let scope
  if (project !== '' && execution !== '') scope = project + ' / ' + execution
  else if (project !== '') scope = project
  else if (execution !== '') scope = execution
  else scope = EMPTY_FIELD

  const orEmpty = (value) => (value === '' ? EMPTY_FIELD : value)
  return {
    id: orEmpty(bug.id),
    title: orEmpty(bug.title),
    scope,
    project: orEmpty(project),
    execution: orEmpty(execution),
    status: orEmpty(bug.statusLabel),
    severity: orEmpty(bug.severityLabel),
    pri: orEmpty(bug.priLabel),
    type: orEmpty(bug.typeLabel),
    assignedTo: orEmpty(bug.assignedTo),
    openedBy: orEmpty(bug.openedBy),
    product: orEmpty(bug.productName !== '' ? bug.productName : bug.product),
    module: orEmpty(bug.module),
    keywords: orEmpty(bug.keywords),
    os: orEmpty(bug.os),
    browser: orEmpty(bug.browser),
    openedDate: orEmpty(bug.openedDate),
    openedBuild: orEmpty(bug.openedBuild),
    lastEditedDate: orEmpty(bug.lastEditedDate),
    resolution: orEmpty(bug.resolutionLabel),
    steps: orEmpty(bug.steps),
    expect: orEmpty(bug.expect),
    images: imageListText(bug.images),
    url: bug.url === null ? EMPTY_FIELD : bug.url,
  }
}

/**
 * 生成投递到会话的文本。
 * @param {ReturnType<typeof normalizeBug>} bug - 归一化后的 Bug
 * @param {{ template?: string|null }} [options] - 自定义模板（插件配置）
 */
export function buildPrompt(bug, options = {}) {
  const template = typeof options.template === 'string' && options.template.trim() !== ''
    ? options.template
    : DEFAULT_PROMPT_TEMPLATE
  const values = placeholdersOf(bug)
  // 未知占位符原样留下：静默替换成空串会让一条写错的模板看起来「生效了」。
  const filled = template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
  ))
  // 占位符可能整段为空（例如没有图片时的 `{images}`），于是留下多余空行；
  // 统一收一下尾：去掉行尾空白、把连续空行压成一个空行 —— 否则填进输入框的内容会很难看。
  return filled
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 面板列表行：只带渲染需要的东西，避免把整条 Bug 记录塞进每一行。 */
export function bugRowOf(bug) {
  return {
    id: bug.id,
    title: bug.title,
    status: bug.status,
    statusLabel: bug.statusLabel,
    severity: bug.severity,
    severityLabel: bug.severityLabel,
    pri: bug.pri,
    priLabel: bug.priLabel,
    type: bug.type,
    typeLabel: bug.typeLabel,
    assignedTo: bug.assignedTo,
    openedBy: bug.openedBy,
    projectName: bug.projectName,
    executionName: bug.executionName,
    resolution: bug.resolution,
    resolutionLabel: bug.resolutionLabel,
    confirmed: bug.confirmed,
    url: bug.url,
  }
}
