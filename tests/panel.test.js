import { test } from 'node:test'
import assert from 'node:assert/strict'

import { panelBootPayload, renderPanelPage } from '../lib/panel.js'
import { resolveConfig } from '../lib/config.js'

test('面板页：以 ./ 相对路径引用 boot.js、样式与脚本（挂载前缀由运行时决定）', () => {
  const config = resolveConfig({ mountPath: '/my-mount' })
  const html = renderPanelPage(config)

  assert.match(html, /^<!doctype html>/)
  assert.match(html, /<script src="\.\/boot\.js"><\/script>/)
  assert.match(html, /<link rel="stylesheet" href="\.\/web\/panel\.css">/)
  assert.match(html, /<script src="\.\/web\/panel\.js"><\/script>/)
  // 页面里不能出现写死的挂载前缀 —— 除了以外没有任何地方该知道它
  assert.doesNotMatch(html, /\/my-mount/)
})

test('面板页：tab 名进 <title> 时被转义（配置里的尖括号不该变成标签）', () => {
  const html = renderPanelPage(resolveConfig({ tabLabel: '<img src=x onerror=alert(1)>' }))
  assert.match(html, /<title>&lt;img src=x onerror=alert\(1\)&gt;<\/title>/)
  assert.doesNotMatch(html, /<img src=x/)
})

test('boot 载荷：只带面板需要的布局参数', () => {
  const payload = panelBootPayload(resolveConfig({ mountPath: '/zt', tabLabel: 'Bug', pageSize: 20 }))
  assert.deepEqual(payload, {
    mountPath: '/zt',
    tabLabel: 'Bug',
    pageSize: 20,
    promptTemplate: null,
  })
})
