import test from 'node:test'
import assert from 'node:assert/strict'
import { buildIndex } from '../scripts/market-index.js'

test('插件索引固定版本对应的 Git 提交，拒绝版本与标签不一致', () => {
  const sha = 'a'.repeat(40)
  const index = buildIndex([{ tag: 'v0.2.1', version: '0.2.1', commit: sha, time: 1796260000 }])
  assert.equal(index.format, 1)
  assert.equal(index.plugins[0].versions[0].source.commit, sha)
  assert.throws(() => buildIndex([{ tag: 'v0.2.2', version: '0.2.1', commit: sha, time: 1796260000 }]), /版本/)
  assert.throws(() => buildIndex([{ tag: 'v0.2.1', version: '0.2.1', commit: 'main', time: 1796260000 }]), /提交/)
})
