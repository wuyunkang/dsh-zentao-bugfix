import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createSessionBridge } from '../lib/sessions.js'

/** 假的 Host sessionController：只实现插件用到的 list / projections / prompt。 */
function fakeController(options = {}) {
  return {
    calls: { prompt: [] },
    async list() {
      if (options.listThrows) throw new Error('list 挂了')
      return { items: options.items ?? [] }
    },
    async projections(request) {
      if (options.projectionThrows === request.sessionId) throw new Error('projections 挂了')
      const title = (options.titles ?? {})[request.sessionId]
      return title === undefined ? null : { asOfSeq: 1, values: { title } }
    },
    async prompt(request) {
      this.calls.prompt.push(request)
      if (options.promptThrows) throw options.promptThrows
      return { accepted: true }
    },
  }
}

const bridgeOf = (controller, options = {}) =>
  createSessionBridge({ getSessionController: () => controller, logger: { warn() {} }, ...options })

function summary(id, extra = {}) {
  return { sessionId: id, running: false, blank: false, updatedAt: 0, ...extra }
}

test('会话服务不可用：投递直接拒绝（不说「成功」），并且不抛未捕获错误', async () => {
  const bridge = createSessionBridge({ getSessionController: () => null })
  await assert.rejects(() => bridge.sendPrompt('s-1', 'hi'), (error) => error.code === 'session-unavailable')
})

test('describeSession：认出当前会话并给出标题 / 目录 / 是否在跑', async () => {
  const controller = fakeController({
    items: [
      summary('s-1', { cwd: 'E:/repo/proj', running: true, updatedAt: 2 }),
      summary('s-2', { updatedAt: 1 }),
    ],
    titles: { 's-1': '项目A 修 Bug' },
  })
  const info = await bridgeOf(controller).describeSession('s-1')
  assert.equal(info.available, true)
  assert.equal(info.found, true)
  assert.equal(info.title, '项目A 修 Bug')
  assert.equal(info.cwd, 'E:/repo/proj')
  assert.equal(info.running, true)
})

test('describeSession：当前会话不在列表里（被删或归档）时 found=false，而不是装作没事', async () => {
  const controller = fakeController({ items: [summary('s-2', { updatedAt: 1 })] })
  const info = await bridgeOf(controller).describeSession('s-9')
  assert.equal(info.available, true)
  assert.equal(info.found, false)
  assert.equal(info.sessionId, 's-9')
})

test('describeSession：会话服务不可用时明确回报，不把「查不了」当成「不存在」', async () => {
  const bridge = createSessionBridge({ getSessionController: () => null })
  const info = await bridge.describeSession('s-1')
  assert.equal(info.available, false)
  assert.equal(info.found, false)
  assert.match(info.error, /会话服务/)

  const empty = await bridgeOf(fakeController()).describeSession('')
  assert.equal(empty.found, false)
  assert.match(empty.error, /会话/)
})

test('describeSession：没有标题时回退到目录末段 / 短 id', async () => {
  const controller = fakeController({
    items: [summary('s-1', { cwd: 'E:\\repo\\proj', updatedAt: 2 }), summary('dddddddd-x', { updatedAt: 1 })],
  })
  const withCwd = await bridgeOf(controller).describeSession('s-1')
  assert.equal(withCwd.title, 'proj')
  const noCwd = await bridgeOf(controller).describeSession('dddddddd-x')
  assert.equal(noCwd.title, 'dddddddd')
})

test('describeSession：读标题失败不影响「这个会话存在」的判断（回退目录名）', async () => {
  const controller = fakeController({
    items: [summary('s-1', { cwd: 'E:/repo/proj', updatedAt: 1 })],
    projectionThrows: 's-1',
  })
  const info = await bridgeOf(controller).describeSession('s-1')
  assert.equal(info.found, true)
  assert.equal(info.title, 'proj')
})

test('sendPrompt：请求形状是 queue 模式的一条文本，requestId 每次都新', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  await bridge.sendPrompt('s-1', '修一下 #101')
  await bridge.sendPrompt('s-1', '修一下 #102')

  const [first, second] = controller.calls.prompt
  assert.equal(first.sessionId, 's-1')
  assert.equal(first.mode, 'queue')
  assert.deepEqual(first.content, [{ type: 'text', text: '修一下 #101' }])
  assert.equal(typeof first.requestId, 'string')
  assert.notEqual(first.requestId, second.requestId)
  assert.equal(controller.calls.prompt[0].requestId.length > 8, true)
})

test('sendPrompt：按队列模式交给会话，并把模式如实回给面板', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  const receipt = await bridge.sendPrompt('s-1', 'x')
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.sessionId, 's-1')
  assert.equal(receipt.mode, 'queue')
})

test('sendPrompt：带图片时把 image part 一起发出去（文本在前、图片在后）', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  const receipt = await bridge.sendPrompt('s-1', {
    text: '修一下 #101',
    images: [
      { mediaType: 'image/png', data: 'AAAA', name: '截图' },
      { mediaType: 'image/jpeg', data: 'BBBB' },
    ],
  })

  assert.equal(receipt.imageCount, 2)
  assert.deepEqual(controller.calls.prompt[0].content, [
    { type: 'text', text: '修一下 #101' },
    { type: 'image', mediaType: 'image/png', data: 'AAAA', name: '截图' },
    { type: 'image', mediaType: 'image/jpeg', data: 'BBBB' },
  ])
})

test('sendPrompt：不受支持的图片类型与空 data 被丢掉，不让它们拖垮整条消息', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  const receipt = await bridge.sendPrompt('s-1', {
    text: '看下',
    images: [
      { mediaType: 'image/bmp', data: 'AAAA' },
      { mediaType: 'image/png', data: '' },
      { mediaType: 'application/pdf', data: 'AAAA' },
      { mediaType: 'image/png', data: 'OK' },
      null,
      'nope',
    ],
  })
  assert.equal(receipt.imageCount, 1)
  assert.deepEqual(controller.calls.prompt[0].content, [
    { type: 'text', text: '看下' },
    { type: 'image', mediaType: 'image/png', data: 'OK' },
  ])
})

test('sendPrompt：只有图片没有文字也是合法投递（附件本身就是内容）', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  const receipt = await bridge.sendPrompt('s-1', { text: '   ', images: [{ mediaType: 'image/png', data: 'AA' }] })
  assert.equal(receipt.imageCount, 1)
  assert.deepEqual(controller.calls.prompt[0].content, [{ type: 'image', mediaType: 'image/png', data: 'AA' }])
})

test('sendPrompt：文本为空或会话 id 缺失时直接拒绝（不发出去）', async () => {
  const controller = fakeController()
  const bridge = bridgeOf(controller)
  await assert.rejects(() => bridge.sendPrompt('', 'x'), /会话/)
  await assert.rejects(() => bridge.sendPrompt('s-1', '   '), /内容/)
  assert.equal(controller.calls.prompt.length, 0)
})

test('sendPrompt：会话不存在 → session-not-found（面板据此提示会话没了）', async () => {
  const controller = fakeController({ promptThrows: Object.assign(new Error('session/not-found'), { code: 'session/not-found' }) })
  await assert.rejects(() => bridgeOf(controller).sendPrompt('s-gone', 'x'), (error) => error.code === 'session-not-found')
})

test('sendPrompt：agent 忙 → session-busy；模型不可用 → 专门的码；其它错误原样包成 session-prompt-failed', async () => {
  const busy = fakeController({ promptThrows: Object.assign(new Error('agent busy'), { code: 'session/agent-busy' }) })
  await assert.rejects(() => bridgeOf(busy).sendPrompt('s-1', 'x'), (error) => error.code === 'session-busy')

  // Host 接纳 prompt 前校验 provider 有没有适配器；这一步失败时用户要知道去哪儿修
  const noModel = fakeController({
    promptThrows: Object.assign(new Error('no adapter serves provider "x"'), { code: 'session/model-unavailable' }),
  })
  await assert.rejects(() => bridgeOf(noModel).sendPrompt('s-1', 'x'), (error) => {
    assert.equal(error.code, 'session-model-unavailable')
    assert.match(error.hint, /模型/)
    return true
  })

  const other = fakeController({ promptThrows: new Error('莫名其妙') })
  await assert.rejects(() => bridgeOf(other).sendPrompt('s-1', 'x'), (error) => {
    assert.equal(error.code, 'session-prompt-failed')
    assert.match(error.message, /莫名其妙/)
    return true
  })
})
