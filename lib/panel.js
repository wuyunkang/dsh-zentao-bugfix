/**
 * 面板页：右侧栏 iframe 里加载的那张 HTML 壳。
 *
 * 页面自己不含任何业务逻辑（逻辑在 `web/panel.js`），只做三件事：
 * 1. 以 `./` 相对路径引用样式与脚本 —— 面板地址是 `<mountPath>/panel`，
 *    挂载前缀由 DSH 的配置决定，页面里不能出现写死的路径；
 * 2. 先加载 `./boot.js`，它把挂载前缀等布局参数挂到 `globalThis.__DSH_ZENTAO_BUGFIX__`；
 * 3. 给出面板的 `<title>`（浏览器标签页与多标签排查时看得见是哪个插件）。
 */

/** 面板的 boot 载荷（boot.js 与页面共用一份，避免两处各写一套默认值）。 */
export function panelBootPayload(config) {
  return {
    mountPath: config.mountPath,
    tabLabel: config.tabLabel,
    pageSize: config.pageSize,
    promptTemplate: config.promptTemplate,
  }
}

/** 转义要用在 HTML 文本/属性里的字符串。 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 渲染面板页 HTML。 */
export function renderPanelPage(config) {
  const title = escapeHtml(config.tabLabel)
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + title + '</title>',
    '<link rel="stylesheet" href="./web/panel.css">',
    '<link rel="stylesheet" href="./web/worklogs.css">',
    '<script src="./boot.js"></script>',
    '</head>',
    '<body>',
    '<main id="app" class="zt-app" data-app="dsh-zentao-bugfix">',
    '<p class="zt-loading">加载中…</p>',
    '</main>',
    '<script src="./web/worklogs.js"></script>',
    '<script src="./web/panel.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
