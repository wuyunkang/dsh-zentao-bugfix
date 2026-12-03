import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig, DEFAULTS } from '../lib/config.js'

test('默认配置：挂载 /dsh-zentao-bugfix，tab 叫「禅道 Bug」，密码引用名为 ZENTAO_PASSWORD', () => {
  const config = resolveConfig({})
  assert.equal(config.enabled, true)
  assert.equal(config.mountPath, '/dsh-zentao-bugfix')
  assert.equal(config.tabLabel, '禅道 Bug')
  assert.equal(config.credentialRef, 'ZENTAO_PASSWORD')
  assert.equal(config.dataDir, null)
  assert.equal(config.requestTimeoutMs, 15000)
  assert.equal(config.pageSize, 50)
  assert.equal(config.allowRemote, false)
  assert.equal(config.token, '')
  assert.equal(config.promptTemplate, null)
})

test('每次返回新对象；默认值常量不被污染', () => {
  assert.notEqual(resolveConfig({}), resolveConfig({}))
  assert.equal(DEFAULTS.mountPath, '/dsh-zentao-bugfix')
})

test('undefined / null 配置都按默认值处理', () => {
  assert.equal(resolveConfig(undefined).mountPath, '/dsh-zentao-bugfix')
  assert.equal(resolveConfig(null).mountPath, '/dsh-zentao-bugfix')
})

test('挂载路径：必须以 / 开头、不能是根、不能带结尾斜杠', () => {
  assert.equal(resolveConfig({ mountPath: '/other' }).mountPath, '/other')
  assert.throws(() => resolveConfig({ mountPath: 'nope' }), /mountPath 必须以 \/ 开头/)
  assert.throws(() => resolveConfig({ mountPath: '/' }), /mountPath 不能是根路径/)
  assert.throws(() => resolveConfig({ mountPath: '/dsh-zentao-bugfix/' }), /mountPath 不能以 \/ 结尾/)
  assert.throws(() => resolveConfig({ mountPath: 7 }), /mountPath 必须是字符串/)
})

test('凭据引用名：必须是合法的 POSIX 环境变量名，写错在加载期就报错', () => {
  assert.equal(resolveConfig({ credentialRef: 'ZENTAO_PASSWORD' }).credentialRef, 'ZENTAO_PASSWORD')
  assert.equal(resolveConfig({ credentialRef: '_X1' }).credentialRef, '_X1')
  assert.throws(() => resolveConfig({ credentialRef: '' }), /credentialRef 不能为空/)
  assert.throws(() => resolveConfig({ credentialRef: '1ABC' }), /credentialRef 必须是合法的环境变量名/)
  assert.throws(() => resolveConfig({ credentialRef: 'ZEN-TAO' }), /credentialRef 必须是合法的环境变量名/)
  assert.throws(() => resolveConfig({ credentialRef: '禅道' }), /credentialRef 必须是合法的环境变量名/)
})

test('数值项：必须是正有限数', () => {
  assert.equal(resolveConfig({ requestTimeoutMs: 1000 }).requestTimeoutMs, 1000)
  assert.equal(resolveConfig({ pageSize: 10 }).pageSize, 10)
  for (const key of ['requestTimeoutMs', 'pageSize']) {
    assert.throws(() => resolveConfig({ [key]: 0 }), new RegExp(key + ' 必须是正有限数'))
    assert.throws(() => resolveConfig({ [key]: -3 }), new RegExp(key + ' 必须是正有限数'))
    assert.throws(() => resolveConfig({ [key]: 'x' }), new RegExp(key + ' 必须是正有限数'))
    assert.throws(() => resolveConfig({ [key]: Infinity }), new RegExp(key + ' 必须是正有限数'))
  }
})

test('布尔与字符串项：类型写错在加载期就报错', () => {
  assert.equal(resolveConfig({ enabled: false }).enabled, false)
  assert.equal(resolveConfig({ allowRemote: true }).allowRemote, true)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /enabled 必须是布尔值/)
  assert.throws(() => resolveConfig({ allowRemote: 1 }), /allowRemote 必须是布尔值/)
  assert.equal(resolveConfig({ token: 'abc' }).token, 'abc')
  assert.throws(() => resolveConfig({ token: 5 }), /token 必须是字符串/)
})

test('tab 名不能为空', () => {
  assert.equal(resolveConfig({ tabLabel: 'Bug' }).tabLabel, 'Bug')
  assert.throws(() => resolveConfig({ tabLabel: '   ' }), /tabLabel 不能为空/)
  assert.throws(() => resolveConfig({ tabLabel: 1 }), /tabLabel 必须是字符串/)
})

test('dataDir：null/空串走默认目录，给了就必须是非空字符串', () => {
  assert.equal(resolveConfig({ dataDir: '' }).dataDir, null)
  assert.equal(resolveConfig({ dataDir: 'D:/tmp/zt' }).dataDir, 'D:/tmp/zt')
  assert.throws(() => resolveConfig({ dataDir: 5 }), /dataDir 必须是字符串/)
})

test('promptTemplate：null/空串走内置模板，给了就必须含 {id} 且非空', () => {
  assert.equal(resolveConfig({ promptTemplate: '' }).promptTemplate, null)
  const custom = '【{id}】{title}'
  assert.equal(resolveConfig({ promptTemplate: custom }).promptTemplate, custom)
  assert.throws(() => resolveConfig({ promptTemplate: '没有占位符' }), /promptTemplate 必须包含 \{id\}/)
  assert.throws(() => resolveConfig({ promptTemplate: 5 }), /promptTemplate 必须是字符串/)
})

test('配置不是对象时按加载期失败处理', () => {
  assert.throws(() => resolveConfig('nope'), /插件 config 必须是对象/)
})
