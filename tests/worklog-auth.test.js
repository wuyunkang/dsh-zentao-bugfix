import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createZentaoGateway } from '../lib/gateway.js'

test('同站切账号持久化窗口不得将旧Token误报成新账号登录态', async () => {
  const data = { site: 'https://zt.test', account: '' }
  let entered, release
  const wait = new Promise(r => { entered = r }), block = new Promise(r => { release = r })
  const store = { getState: () => ({ ...data }), setSite: async site => { data.site = site }, setAccount: async account => { data.account = account } }
  const secrets = { get: async () => 'test-password', set: async () => { if (data.account === 'second') { entered(); await block } } }
  const gateway = createZentaoGateway({ store, secrets, createClient: options => ({ login: async account => 'token-' + account, owner: options.token, getToken: () => options.token }) })
  await gateway.login({ account: 'first', password: 'test-password' })
  const generation = gateway.getIdentityGeneration()
  const switching = gateway.login({ account: 'second', password: 'test-password' })
  await wait
  assert.equal(gateway.getStatus().account, 'second')
  assert.equal(gateway.getStatus().loggedIn, false)
  await assert.rejects(() => gateway.client(), e => e.code === 'not-logged-in')
  assert.ok(gateway.getIdentityGeneration() > generation)
  release(); await switching
  assert.equal((await gateway.client()).owner, 'token-second')
  const newer = gateway.getIdentityGeneration(); gateway.logout()
  assert.equal(gateway.getStatus().loggedIn, false); assert.ok(gateway.getIdentityGeneration() > newer)
})
