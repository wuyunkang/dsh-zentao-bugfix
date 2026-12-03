import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  AppError, badRequest, forbidden, unauthorized, notFound, conflict,
  notLoggedIn, notConfigured, sessionNotFound, respondError, errorBody,
  zentaoHint, httpStatusForZentaoCode,
} from '../lib/errors.js'

/** 极简 res 替身：记录状态码、响应头与响应体。 */
function createResponse() {
  return {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(payload) {
      this.body = payload === undefined ? '' : String(payload)
      this.writableEnded = true
    },
  }
}

test('AppError：默认 500，可带 hint 与 detail', () => {
  const plain = new AppError('boom', '炸了')
  assert.equal(plain.code, 'boom')
  assert.equal(plain.message, '炸了')
  assert.equal(plain.httpStatus, 500)
  assert.equal(plain.hint, null)
  assert.ok(plain instanceof Error)

  const rich = new AppError('x', 'y', { httpStatus: 418, hint: '提示', detail: { a: 1 } })
  assert.equal(rich.httpStatus, 418)
  assert.equal(rich.hint, '提示')
  assert.deepEqual(rich.detail, { a: 1 })
})

test('常用构造器给出一致的状态码', () => {
  assert.equal(badRequest('x').httpStatus, 400)
  assert.equal(unauthorized('x').httpStatus, 401)
  assert.equal(forbidden('x').httpStatus, 403)
  assert.equal(notFound('x').httpStatus, 404)
  assert.equal(conflict('x').httpStatus, 409)
  assert.equal(notLoggedIn().httpStatus, 401)
  assert.equal(notConfigured().httpStatus, 400)
  assert.equal(sessionNotFound('s-1').httpStatus, 409)
  // 错误码稳定：面板按它决定弹「去登录」还是提示会话没了
  assert.equal(notLoggedIn().code, 'not-logged-in')
  assert.equal(notConfigured().code, 'not-configured')
  assert.equal(sessionNotFound('s-1').code, 'session-not-found')
  assert.match(sessionNotFound('s-1').hint, /s-1/)
})

test('errorBody：hint 为空时不出现，detail 从不外泄', () => {
  assert.deepEqual(errorBody(badRequest('参数不对')), {
    ok: false,
    error: { code: 'bad-request', message: '参数不对' },
  })
  const withHint = errorBody(new AppError('c', 'm', { hint: 'h', detail: { secret: 1 } }))
  assert.deepEqual(withHint, { ok: false, error: { code: 'c', message: 'm', hint: 'h' } })
})

test('respondError：按 httpStatus 写 JSON，未知错误一律 500 且不外泄堆栈', async () => {
  const response = createResponse()
  await respondError(response, badRequest('参数不对'), null)
  assert.equal(response.status, 400)
  assert.equal(response.headers['Content-Type'], 'application/json;charset=UTF-8')
  assert.deepEqual(JSON.parse(response.body), { ok: false, error: { code: 'bad-request', message: '参数不对' } })
})

test('respondError：非 AppError 落成 internal，日志里记堆栈', async () => {
  const logs = []
  const logger = { warn: (line) => logs.push(line) }
  const response = createResponse()
  await respondError(response, new Error('底层炸了'), logger)
  assert.equal(response.status, 500)
  const body = JSON.parse(response.body)
  assert.equal(body.error.code, 'internal')
  assert.doesNotMatch(body.error.message, /底层炸了/)
  assert.equal(logs.length, 1)
})

test('respondError：业务失败也把原始响应记进服务端日志（面板只说一句人话，排查要原文）', async () => {
  const logs = []
  const response = createResponse()
  const failure = new AppError('E_API_FAILED', '解决版本不能为空', {
    httpStatus: 502,
    detail: { status: 'fail', error: { resolvedBuild: '解决版本不能为空' } },
  })
  await respondError(response, failure, { warn: (line) => logs.push(line) })
  assert.equal(response.status, 502)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /E_API_FAILED/)
  assert.match(logs[0], /resolvedBuild/)
  // 响应体里仍然只有人话，不塞原始 JSON
  assert.doesNotMatch(response.body, /resolvedBuild/)
})

test('respondError：带 code 的普通 Error 按错误码透传（外来的客户端/服务可能不是 AppError）', async () => {
  const response = createResponse()
  const foreign = Object.assign(new Error('Token 已失效，请重新登录'), { code: 'E_HTTP_401', httpStatus: 401 })
  await respondError(response, foreign, null)
  assert.equal(response.status, 401)
  const body = JSON.parse(response.body)
  assert.equal(body.error.code, 'E_HTTP_401')
  assert.match(body.error.hint, /重新登录/)
})

test('respondError：响应已落地时不再写第二遍', async () => {
  const response = createResponse()
  response.headersSent = true
  await respondError(response, badRequest('x'), null)
  assert.equal(response.status, 0)
  assert.equal(response.body, '')
})

test('禅道错误码 → 中文提示', () => {
  assert.match(zentaoHint('E_LOGIN_FAILED'), /账号或密码/)
  assert.match(zentaoHint('E_TIMEOUT'), /超时/)
  assert.match(zentaoHint('E_NETWORK'), /网络|地址/)
  assert.match(zentaoHint('E_HTTP_401'), /Token|登录/)
  assert.match(zentaoHint('E_HTTP_403'), /权限/)
  assert.match(zentaoHint('E_VERSION_UNSUPPORTED'), /版本/)
  assert.equal(zentaoHint('E_WHATEVER'), null)
  assert.equal(zentaoHint(undefined), null)
})

test('禅道错误码 → HTTP 状态：认证类 401/403，版本类 409，其余 502', () => {
  assert.equal(httpStatusForZentaoCode('E_LOGIN_FAILED'), 401)
  assert.equal(httpStatusForZentaoCode('E_HTTP_401'), 401)
  assert.equal(httpStatusForZentaoCode('E_HTTP_403'), 403)
  assert.equal(httpStatusForZentaoCode('E_VERSION_UNSUPPORTED'), 409)
  assert.equal(httpStatusForZentaoCode('E_API_FAILED'), 502)
  assert.equal(httpStatusForZentaoCode('E_TIMEOUT'), 504)
  assert.equal(httpStatusForZentaoCode('E_NETWORK'), 502)
  assert.equal(httpStatusForZentaoCode('随便'), 502)
})
