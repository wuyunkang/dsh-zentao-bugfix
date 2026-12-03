import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStateStore, STATE_VERSION } from '../lib/store.js'

async function tempStore(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-store-'))
  const store = createStateStore({ filePath: join(dir, 'state.json'), logger: { warn() {}, info() {} }, ...options })
  await store.load()
  return { store, dir, filePath: join(dir, 'state.json') }
}

test('空目录：读到默认状态，版本号已就位', async () => {
  const { store } = await tempStore()
  const state = store.getState()
  assert.equal(state.version, STATE_VERSION)
  assert.equal(state.site, '')
  assert.equal(state.account, '')
  assert.equal(state.selection.projectId, null)
  // 投递目标是「当前会话」，状态里不该再留任何会话映射
  assert.deepEqual(Object.keys(state).sort(), ['account', 'selection', 'site', 'version'])
})

test('站点 / 账号 / 选择：写进去能读回来，并落盘', async () => {
  const { store, filePath } = await tempStore()
  await store.setSite('https://zt.example.com')
  await store.setAccount('admin')
  await store.setSelection({ projectId: 5, projectName: '项目A', executionId: 31, executionName: '迭代一' })

  const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(onDisk.site, 'https://zt.example.com')
  assert.equal(onDisk.account, 'admin')
  assert.equal(onDisk.selection.projectId, 5)
  assert.equal(onDisk.selection.executionName, '迭代一')

  // 重新 load 一份实例，确认不是只活在内存里
  const reopened = createStateStore({ filePath })
  await reopened.load()
  assert.equal(reopened.getState().site, 'https://zt.example.com')
  assert.equal(reopened.getState().selection.projectId, 5)
})

test('选择：没给的字段保持原值，非法 id 落成 null', async () => {
  const { store } = await tempStore()
  await store.setSelection({ projectId: 5, projectName: '项目A' })
  await store.setSelection({ executionId: 31, executionName: '迭代一' })
  const kept = store.getState().selection
  assert.equal(kept.projectId, 5)
  assert.equal(kept.projectName, '项目A')
  assert.equal(kept.executionId, 31)

  await store.setSelection({ executionId: 0 })
  assert.equal(store.getState().selection.executionId, null)
})

test('畸形 JSON：告警后按空状态启动，绝不删用户文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-store-'))
  const filePath = join(dir, 'state.json')
  await writeFile(filePath, '{ 这不是 JSON', 'utf8')
  const warnings = []
  const store = createStateStore({ filePath, logger: { warn: (line) => warnings.push(line) } })
  await store.load()

  assert.equal(store.getState().site, '')
  assert.equal(warnings.length, 1)
  assert.equal(await readFile(filePath, 'utf8'), '{ 这不是 JSON')
})

test('旧版本状态：缺的字段用默认值补齐，不认识的键被忽略', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-store-'))
  const filePath = join(dir, 'state.json')
  await writeFile(filePath, JSON.stringify({
    site: 'https://old.example.com',
    // 旧版本存过的会话绑定：现在不认了，但也不该让读取失败
    bindings: { 'project:1': { sessionId: 's-1' } },
  }), 'utf8')
  const store = createStateStore({ filePath })
  await store.load()

  const state = store.getState()
  assert.equal(state.site, 'https://old.example.com')
  assert.equal(state.version, STATE_VERSION)
  assert.equal(state.account, '')
  assert.equal(state.selection.projectId, null)
  assert.equal(state.bindings, undefined)
})

test('getState 返回快照：外部改它不会污染内部状态', async () => {
  const { store } = await tempStore()
  await store.setSite('https://x.com')
  await store.setSelection({ projectId: 5 })
  const snapshot = store.getState()
  snapshot.site = 'https://evil.com'
  snapshot.selection.projectId = 999
  assert.equal(store.getState().site, 'https://x.com')
  assert.equal(store.getState().selection.projectId, 5)
})

test('并发写：两次 set 都会落盘，后一次不覆盖前一次的其它字段', async () => {
  const { store, filePath } = await tempStore()
  await Promise.all([store.setSite('https://x.com'), store.setAccount('admin')])
  const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(onDisk.site, 'https://x.com')
  assert.equal(onDisk.account, 'admin')
})
