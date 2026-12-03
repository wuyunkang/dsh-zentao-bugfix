import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveDshHome, resolveDataDir } from '../lib/paths.js'

test('DSH 主目录：优先 DSH_HOME，否则 ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'D:/dsh-home' }), 'D:/dsh-home')
  assert.equal(resolveDshHome({ DSH_HOME: '  D:/dsh-home  ' }), 'D:/dsh-home')
  assert.equal(resolveDshHome({}), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome(), process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
})

test('数据目录：默认 <DSH_HOME>/dsh-zentao-bugfix，config.dataDir 优先', () => {
  const env = { DSH_HOME: 'D:/dsh-home' }
  assert.equal(resolveDataDir(null, env), join('D:/dsh-home', 'dsh-zentao-bugfix'))
  assert.equal(resolveDataDir('', env), join('D:/dsh-home', 'dsh-zentao-bugfix'))
  assert.equal(resolveDataDir('E:/data/zt', env), 'E:/data/zt')
})
