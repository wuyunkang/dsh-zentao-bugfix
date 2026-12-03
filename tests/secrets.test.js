import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSecretStore } from '../lib/secrets.js'

const REF = 'ZENTAO_PASSWORD'

/** 假的 credentials 服务：只实现插件用到的那三个方法。 */
function fakeCredentials({ value = undefined, source = 'env', writable = true, configured = value !== undefined, onSet } = {}) {
  let current = value
  return {
    calls: { set: [], unset: [] },
    async resolve(ref) {
      if (ref !== REF) throw new Error('意外的引用：' + ref)
      return current === undefined ? undefined : { value: current, source }
    },
    async describe(ref) {
      if (ref !== REF) throw new Error('意外的引用：' + ref)
      return current === undefined ? { configured: false, writable } : { configured, source, writable }
    },
    async set(ref, next) {
      this.calls.set.push([ref, next])
      if (!writable) throw new Error('不该在这里调用 set')
      if (onSet !== undefined) onSet(next)
      current = next
    },
    async unset(ref) {
      this.calls.unset.push(ref)
      current = undefined
    },
  }
}

async function tempStore(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-secret-'))
  const paths = { filePath: join(dir, 'secrets.json'), keyPath: join(dir, 'secret.key') }
  const store = createSecretStore({
    ref: REF,
    logger: { warn() {}, info() {} },
    ...paths,
    ...options,
  })
  await store.load()
  return { store, dir, ...paths }
}

test('credentials 可写：set 落到 credentials，不另写本地文件', async () => {
  const credentials = fakeCredentials({ value: undefined, writable: true })
  const { store, filePath } = await tempStore({ credentials })
  await store.set('秘钥-123')
  assert.deepEqual(credentials.calls.set, [[REF, '秘钥-123']])
  await assert.rejects(() => readFile(filePath, 'utf8'), /ENOENT/)
})

test('resolve 优先于本地文件', async () => {
  const credentials = fakeCredentials({ value: '来自环境', source: 'env' })
  const { store } = await tempStore({ credentials })
  assert.equal(await store.get(), '来自环境')
})

test('credentials 只读（密码来自环境变量）：写入降级到加密文件，且明确告知改不了', async () => {
  const credentials = fakeCredentials({ value: '环境里的密码', source: 'env', writable: false })
  const { store, filePath } = await tempStore({ credentials })

  const described = await store.describe()
  assert.equal(described.stored, true)
  assert.equal(described.source, 'env')
  assert.equal(described.writable, false)
  assert.match(described.note, /环境变量/)

  await store.set('面板里新填的')
  assert.equal(credentials.calls.set.length, 0)
  const raw = await readFile(filePath, 'utf8')
  assert.doesNotMatch(raw, /面板里新填的/)
  // 读取仍然以 credentials 为准（环境变量遮蔽），这正是我们要告诉用户的事实
  assert.equal(await store.get(), '环境里的密码')
})

test('没有 credentials 服务时：加密文件往返可用', async () => {
  const { store, filePath } = await tempStore({ credentials: null })
  assert.deepEqual(await store.describe(), {
    stored: false, source: 'none', writable: true, note: '',
  })
  await store.set('文件里的密码')
  assert.equal(await store.get(), '文件里的密码')

  const raw = await readFile(filePath, 'utf8')
  assert.doesNotMatch(raw, /文件里的密码/)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.v, 1)
  assert.ok(typeof parsed.iv === 'string' && parsed.iv !== '')
  assert.ok(typeof parsed.tag === 'string' && parsed.tag !== '')

  const described = await store.describe()
  assert.equal(described.stored, true)
  assert.equal(described.source, 'file')
  assert.equal(described.writable, true)
})

test('重启后仍能取回：新建 store 实例读同一个文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-zt-secret-'))
  const paths = { filePath: join(dir, 'secrets.json'), keyPath: join(dir, 'secret.key') }
  const first = createSecretStore({ ref: REF, credentials: null, ...paths })
  await first.load()
  await first.set('跨实例的密码')

  const second = createSecretStore({ ref: REF, credentials: null, ...paths })
  await second.load()
  assert.equal(await second.get(), '跨实例的密码')
})

test('密钥换了 / 文件被改坏：get 返回 null 而不是抛错', async () => {
  const { store, dir, filePath, keyPath } = await tempStore({ credentials: null })
  await store.set('原始密码')

  // 换一把密钥：GCM 校验失败，必须被兜住（否则整块面板会因为读不出密码而 500）
  await rm(keyPath)
  await writeFile(keyPath, Buffer.alloc(32, 7).toString('base64url') + '\n', 'utf8')
  const afterRotate = createSecretStore({ ref: REF, credentials: null, filePath, keyPath })
  await afterRotate.load()
  assert.equal(await afterRotate.get(), null)

  // 文件本身坏掉同理
  await writeFile(filePath, '不是 JSON', 'utf8')
  const afterCorrupt = createSecretStore({ ref: REF, credentials: null, filePath, keyPath })
  await afterCorrupt.load()
  assert.equal(await afterCorrupt.get(), null)
})

test('空值：不写入、读取时视作没有密码', async () => {
  const credentials = fakeCredentials({ value: undefined, writable: true })
  const { store } = await tempStore({ credentials })
  await store.set('')
  assert.equal(credentials.calls.set.length, 0)
  assert.equal(await store.get(), null)
  assert.equal((await store.describe()).stored, false)
})

test('clear：credentials 与本地文件都清掉', async () => {
  const credentials = fakeCredentials({ value: undefined, writable: true })
  const { store } = await tempStore({ credentials })
  await store.set('要清掉的')
  await store.clear()
  assert.equal(await store.get(), null)
  assert.equal((await store.describe()).stored, false)
})

test('credentials 抛错时降级到本地文件，不让整块面板瘫掉', async () => {
  const broken = {
    async resolve() { throw new Error('provider 挂了') },
    async describe() { throw new Error('provider 挂了') },
    async set() { throw new Error('provider 挂了') },
    async unset() { throw new Error('provider 挂了') },
  }
  const { store } = await tempStore({ credentials: broken })
  assert.equal(await store.get(), null)
  await store.set('兜底密码')
  assert.equal(await store.get(), '兜底密码')
})

test('引用名必须像环境变量名（配置层已经校验，这里再兜一层）', async () => {
  assert.throws(() => createSecretStore({ ref: 'bad-name', credentials: null, filePath: 'x', keyPath: 'y' }), /引用名/)
})
