import { test } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeSiteUrl, apiBaseUrl, bugPageUrl } from '../lib/zentao-urls.js'

test('站点地址：去掉尾斜杠与首尾空白', () => {
  assert.equal(normalizeSiteUrl('https://zentao.example.com'), 'https://zentao.example.com')
  assert.equal(normalizeSiteUrl('  https://zentao.example.com/  '), 'https://zentao.example.com')
  assert.equal(normalizeSiteUrl('http://192.168.1.10:8080'), 'http://192.168.1.10:8080')
})

test('站点地址：没写协议时补 http://（内网禅道绝大多数没有证书）', () => {
  assert.equal(normalizeSiteUrl('zentao.example.com'), 'http://zentao.example.com')
  assert.equal(normalizeSiteUrl('192.168.1.10:8080/zentao'), 'http://192.168.1.10:8080/zentao')
})

test('站点地址：保留禅道子目录（/zentao 这类），只剥 API 后缀', () => {
  assert.equal(normalizeSiteUrl('https://x.com/zentao/api.php/v2'), 'https://x.com/zentao')
  assert.equal(normalizeSiteUrl('https://x.com/api.php/v1'), 'https://x.com')
  assert.equal(normalizeSiteUrl('https://x.com/zentao/'), 'https://x.com/zentao')
})

test('站点地址：明显不合法的输入直接拒绝', () => {
  assert.throws(() => normalizeSiteUrl(''), /不能为空/)
  assert.throws(() => normalizeSiteUrl('   '), /不能为空/)
  assert.throws(() => normalizeSiteUrl(undefined), /必须是字符串/)
  assert.throws(() => normalizeSiteUrl(5), /必须是字符串/)
  assert.throws(() => normalizeSiteUrl('ftp://x.com'), /http/)
  assert.throws(() => normalizeSiteUrl('https://'), /无法解析/)
  assert.throws(() => normalizeSiteUrl('https://x.com/zentao?foo=1'), /不要带查询参数/)
  assert.throws(() => normalizeSiteUrl('https://x.com/#/bug'), /不要带查询参数/)
})

test('API 基地址与 Bug 页面地址', () => {
  assert.equal(apiBaseUrl('https://x.com'), 'https://x.com/api.php/v2')
  assert.equal(apiBaseUrl('https://x.com/zentao'), 'https://x.com/zentao/api.php/v2')
  assert.equal(bugPageUrl('https://x.com/zentao', 123), 'https://x.com/zentao/bug-view-123.html')
  assert.equal(bugPageUrl('https://x.com', '45'), 'https://x.com/bug-view-45.html')
})
