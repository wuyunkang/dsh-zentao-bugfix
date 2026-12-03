# dsh-zentao-bugfix · 右侧栏面板界面

> 记录口径：每条 = 时间 + 改动人（git 用户）+ 改了什么、为什么。同一模块在文件末尾追加。
> 改动人取自 `git config user.name`：Wu

覆盖范围：`plugins/dsh-zentao-bugfix/web/panel.js`、`web/panel.css`、`lib/panel.js`（面板页壳）三处的界面与交互。

## 2026-09-28 09:10 · Wu

**右侧栏面板改版：撤掉「当前会话」卡片、整体美化、布局自适应、清理说明性提示词**

### 变更类型：修改

### 背景

面板原有四张卡片（禅道配置 / 当前会话 / 范围与筛选 / Bug 列表），每张卡片下面都挂一段解释性
`card-sub`，配置项下面还有「还没配置 / 已保存」这类微提示。侧边栏本来就窄，这些字把真正要操作的
控件挤得没地方；「当前会话」卡片则是一块只读信息 —— 投递目标永远是打开面板的那个会话，不需要
用户确认一遍。

### 改动点

- **移除当前会话卡片**（`#session-card` 整块，含 `renderSession`、`buildRetrySessionButton`、
  `.session-*` 样式）。会话状态改为只服务两件事：决定「填入输入框」能否点击，以及点不了时
  `title` 上写什么；问题原因由新增的 `noteSessionProblem()` **按变化去重**写一条日志
  （`loadSession` 每次刷新都会跑，不去重会把日志刷满）。投递失败时的闪烁目标改为 Bug 列表卡片。
- **清理提示词**：删除全部 `card-sub` 说明行、站点/账号「已保存」微提示、冗余 `hint` 段、
  弹层里重复嵌套的 `<details>` 摘要、开机日志中「文案模板」类说明；空状态只留一句状态
  （「还没登录禅道。」「当前筛选下没有命中的 Bug。」）。错误原因与下一步建议保留。
- **布局重排**：刷新按钮移入 Bug 列表卡片右上角；分页与「已扫描 N 页」合并成列表上方一行工具条
  （长列表不必先滚到底才能翻页）；筛选区按钮组由 `.field` 的列方向造成的竖排改回横排；
  整页只保留 `.stack` 一个滚动条 —— 列表长时不再被内部滚动裁掉半张卡片。
- **样式重写**（`web/panel.css`）：统一设计令牌（圆角 / 间距 / 中性色 + 强调色）、卡片标题加强调色
  竖条、按钮分主次、输入框焦点光圈、细滚动条、弹层圆角 + 淡入；链接色改为
  `color-mix(强调色, currentColor)`，修掉深色主题下 UA 默认蓝看不见的问题。
- **自适应**：≤640px 时 7 列表格自动变为「每条 Bug 一张卡片」，列名走 `td[data-label]::before`，
  不再横向滚动；≤440px 时按钮组整行占满。300 / 392 / 560 / 940px 四档均核对过。

### 顺带修掉的两个既有缺陷

1. `el()` 的 `dataset` 选项是坏的：`node.dataset['dataset'] = String(obj)` 只会产出
   `data-dataset="[object Object]"`（窄栏卡片布局的列名依赖它）。改为按 key 逐个写。
2. 窄栏卡片形态下 `.col-actions` 仍是 `width: 1%`，四个操作按钮被挤成一列并溢出。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：182 项全过。
- 用临时 DOM 替身跑真实渲染路径 + Edge 无头截图逐档核对（脚本与截图均为临时产物，用后即删）。

## 2026-09-28 11:55 · Wu

**「确认」「完成」不再使用 `window.prompt()` —— 备注改为面板内联填写**

### 变更类型：修改

### 背景

`window.prompt()` 在 **DSH 桌面版（Electron）里没有实现**：调用要么抛错、要么直接返回 `null`。
原来的 `askComment()` 用它收备注，于是桌面版上「确认」「完成」两个按钮点了等于没反应。

### 改动点

- 删除 `askComment()` 与两处 `globalThis.prompt` 调用。
- 新增 `requestComment()` / `settleComment()` / `submitComment()` / `cancelPendingComment()`：
  以 Promise 形式收集备注，返回备注文本或 `null`（取消）。
- Bug 列表卡片里新增**内联备注条** `.action-bar`：点「确认」/「完成」后出现在列表上方，
  形如「确认 Bug #101：[备注] [提交确认] [取消]」；备注可留空，`Ctrl / Cmd + Enter` 提交、
  `Esc` 取消；打开时 `flash()` 闪烁并聚焦备注框。
- **同一时刻只保留一个待办动作**：点第二个动作时前一个按「取消」结束，不留悬空的 `await`；
  `renderBugs()` 重建列表前调用 `cancelPendingComment()`，避免行被刷掉后 Promise 永不结束。
- **等待备注不算 busy**：`buildActionButton` 对「确认 / 完成」不再在外层包 `withBusy`，改由
  `onConfirm` / `onResolve` 在真正发请求时用 `withBusy(actionKey(...))` 包住 —— 否则按钮会在
  用户思考备注的整段时间里显示为禁用，看起来像卡住了。忙碌 key 统一由 `actionKey()` 生成。
- 样式：`.action-bar` 系列（强调色描边 + 淡底），并把 `textarea` 纳入输入框公共样式；
  ≤440px 时备注框与按钮组整行占满。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：182 项全过。
- 临时验证 harness **故意不定义 `globalThis.prompt`**（模拟桌面版），26 条断言全过：备注条默认隐藏、
  点「完成」出现且标题/按钮文案正确、取消后收起且不发请求、提交后发出
  `POST /api/bugs/101/confirm {"comment":"已复现，转开发"}` 且备注条收起、等待备注时按钮不算忙碌、
  备注条开着时刷新列表会自动收起、全程未触碰 `window.prompt`。

## 2026-09-29 09:51 · Wu

**第二次体验优化：补顶部状态总览、修两处异步竞态、动作就近反馈与窄栏卡片减负**

### 变更类型：修改

### 背景

第一轮改版把布局和原生弹窗的问题解决了，但走查一遍窄栏实际用法后还剩三类问题：

1. **「能不能干活」要试了才知道**：登录态在折叠的配置卡片里，会话可用性只挂在「填入输入框」
   按钮的 `title` 上（触屏和键盘都看不到），失败原因只写进默认折叠的底部日志。
2. **两处异步竞态**：快速切换项目时，旧项目的执行列表响应会覆盖新项目的选项（下拉显示 B 的执行、
   请求发向 A）；快速点开不同 Bug 时，先点的那条慢响应会盖掉后点的那条详情。
3. **窄栏卡片读不动**：≤640px 的卡片里「状态」列没有 `data-label`，只显示孤零零的「激活」；
   7 个 `td` 各占一行把卡片撑得很高；列表还带一层纵向内滚，和整页滚动打架。

### 改动点

- **顶部工作台总览**（`.workspace-head`）：标题区（眉题 + tab 名 + 一句副标题）+ 两个状态胶囊
  （`禅道 · 已登录/未登录/连接中`、`会话 · 可投递/不可投递/检查中`）+ 「同步」按钮。
  胶囊带 `title` 写清原因，`role="status"` 让读屏也能念；「同步」走 `refreshAll('手动同步')`
  全量重读登录态 / 会话 / 项目 / 执行 / Bug，并在执行期间禁用自己。
  `syncOverview()` 是这三处的唯一入口，`syncConfigArea` / `syncListButtons` / `renderBugs`
  都会带它一起刷新，避免同一个事实在两处说法不一致。
- **修竞态 1（执行列表）**：新增 `state.executionLoadToken` + `state.loadingExecutions`。
  `loadExecutions()` 捕获发起时的 `projectId`，响应回来时令牌或项目对不上就直接丢弃；
  `onProjectChange` 先自增令牌作废旧请求。加载期间执行下拉禁用，避免选中过期选项。
- **修竞态 2（详情弹层）**：新增 `modal.requestToken`。`onDetail` 先取令牌再请求，
  回来时令牌变了或弹层已关就丢弃；`closeBugDialog` 也自增令牌，关掉之后旧响应不再往里写。
- **详情弹层可访问性**：标题固定 `id`，弹层用 `aria-labelledby` 关联（关闭按钮补 `aria-label`）；
  打开时把 `#app` 设为 `inert`（关闭恢复），并在 `keydown` 里把 Tab 圈在弹层内
  （首尾循环，容器无可聚焦元素时焦点落到弹层本身）。
- **动作就近反馈**（`.action-feedback`）：`log()` 同步把 `ok/warn/error` 的结论写一行到 Bug 列表
  上方（`role="status"` + `aria-live="polite"`）。成功类 6 秒后自动收起，失败/提醒留着等下一条。
  日志卡片保持折叠当历史记录 —— 用户视线停在列表中间时，只写日志等于没反馈。
- **备注条更完整**：新增 `.action-bar-meta`，显示「Bug 标题 +（当前状态 → 已确认/已解决 fixed）」，
  写操作不再只给一个编号；占位符补「留空也会立即执行」。取消 / 提交后把焦点还给触发按钮
  （`restoreFocus`，按钮已被列表刷掉时退到 Bug 列表卡片）；换一条 Bug 操作时明确写一条日志说明
  上一个待办动作已取消，不再静默替换。
- **窄栏卡片减负**：状态列补 `data-label="状态"`（此前窄栏会出现没有上下文的「激活」）；
  卡片改为 flex 布局 —— ID 与标题同一行、四个短字段共享随后的行、操作按钮独占一行，
  不再 7 行堆叠；≤640px 时 `.table-scroll` 放弃纵向内滚，整页只留 `.stack` 一个滚动条。
- **触控尺寸**：`.btn-small` 由 `2px 8px / 11px` 调到 `4px 9px / 11.5px`，弹层关闭按钮
  24px → 30px；≤440px 时卡片操作按钮与「同步」整行平分，顶部工具区整行占满。
- **查询中的口径**：查询期间状态行写明「正在更新列表…旧结果仅供参考」；查询失败不再把旧结果
  留在表里冒充新范围，改为清空并提示点「刷新」重试（原因仍进日志）。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：**194 项全过**（原 182 + 新增 12 项结构合同测试）。
- 新增 `tests/panel-ui.test.js`：把面板源码当文本钉住几条「只在窄栏里才看得出」的约定 ——
  不许出现浏览器原生弹窗（`window.prompt/alert/confirm`，宿主的 `controller.prompt` 不算）、
  四个短字段列都要有 `data-label`、640px 断点内 `.table-scroll` 必须 `overflow-y: visible`、
  操作列必须 `flex: 1 1 100%` + `width: auto`、弹层要有 `aria-labelledby` 且打开时背景 `inert`、
  两处竞态守卫、动作就近反馈、备注条标题/按钮文案与焦点恢复、顶部总览三件套。
- 临时 DOM 替身（用后即删）跑真实渲染路径，结构断言全过：3 个状态胶囊显示
  「禅道 · 已登录 / 会话 · 可投递 / 1 条」、表格行 `data-label` 为
  `ID, 状态, 严重程度, 优先级, 指派给`、`scanned.truncated` 时 `.scanned-warn` 出现、
  点标题后弹层带 `aria-labelledby` 且 `#app.inert === true`、点「确认」后备注条标题为
  「确认 Bug #101」且 meta 含标题与「激活 → 已确认」、备注框自动聚焦、取消后焦点回到触发按钮、
  反馈行是 `role="status"`。
- 同一个 harness 里做了竞态回归，**并确认断言有牙**：旧项目（999）的执行响应延迟 120ms、
  新项目（11）延迟 5ms，最终执行下拉是「不使用执行（按项目查） / 迭代一」；
  把 `loadExecutions` 的令牌守卫临时改成 `if (false) return` 后，该断言立刻失败并显示
  「旧项目执行」—— 改回后全过。详情竞态同理：先开 #101（慢）再开 #202（快），
  最终弹层标题是 `Bug #202`。

## 2026-09-29 10:45 · Wu

**Bug 详情「图片」区域：单张图铺满整行，去掉地址之类的噪音**

### 变更类型：修改

### 背景

图片代理修好之后（见 `log/dsh-zentao-bugfix-登录态与图片.md`），Bug #579 的截图确实显示出来了，
但**小到看不清内容**，下面还挂着两行没人看的字：

```
[很小的截图]
index.php?m=file&f=read&t=png&fileID=955                    ← 图注
http://zentao.example.com/index.php?m=file&f=read&...   ← 原图地址
```

两条都查到根因了：

1. **图小**：`.image-grid` 用的是 `repeat(auto-fill, minmax(150px, 1fr))`。`auto-fill`
   **会保留空轨道** —— 弹层宽 600px 时它切出 4 列，一张图只占最左边那 150px，右边三列全空。
   再叠上 `.bug-image { max-height: 180px }`，界面截图里的字一个都认不出来。
2. **噪音**：禅道没填 `alt` 时后端拿地址末段顶上，所以图注就是那串 `index.php?m=file&f=read…`；
   原图地址（`.image-url`）本来是为「代理挂掉时能复制出去打开」留的，现在代理能用了就纯属占地方。

### 改动点

- **`auto-fill` → `auto-fit`**：空轨道会被折叠，**单张图直接铺满整行**；多张图才并排。
  实测 740px 下 3 张图一行排下、520px 两列、360px 一列。
- **`.bug-image` 的 `max-height` 180px → 62vh**（≤440px 时 52vh）：截图能看清细节，
  同时不至于把「重现步骤」挤出屏幕。要看全图点图片即可（新窗口打开原图）。
- **图注只在真有说明文字时显示**：新增 `meaningfulImageAlt()`，把「整条地址 / 带查询串 /
  纯文件名」三类挡掉 —— 它们不是说明，是地址。
- **删掉 `.image-url`**（连同 CSS 规则）：图片本身就是入口，点它在新窗口打开原图；
  失败时 `renderImageFailure` 里仍有「在新窗口打开原图」按钮，地址不再是必须露出来的东西。
- 给图片链接补 `title="在新窗口打开原图"`：说明放悬停提示里，不占版面。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：**220 项全过**（新增 2 项：图注噪音过滤 + 网格用 `auto-fit`）。
- 用真实 `panel.css` 把「单张图 / 三张图 / 打不开」三种形态在 360 / 520 / 740px 三档下渲染截图核对：
  单张图三档都铺满整行，三张图在 740px 一行排下，图注只在「报错弹窗」这条真说明上出现，
  地址文本已消失（临时预览文件用后即删）。

## 2026-10-22 21:57 · Wu
- 类型：修改 / 新增回归
- 模块：禅道 Bug 面板 / DSH 桌面消息桥与公开启动参数
- 内容：父端仅在 React commit 后登记已连接 iframe 的精确 contentWindow、sessionId 与输入框快照；写草稿前核验 origin、source、会话及 requestId，切会话/卸载清除旧绑定，未提交渲染不覆盖现用能力。子端 ACK 同时核验 parent、origin、requestId 和 sessionId。opaque origin 为 `null` 时，仅向已知 parent/绑定窗口使用 `targetOrigin='*'`，不再把 `null` 当作 targetOrigin；超时/同步发送失败继续走原有可见失败反馈并清理监听。
- 启动：按 live Host Event 的 `webserver/index-inject` 注册 `kind:'global'`，仅发布 `bootPayload()` 的 mountPath/tabLabel/pageSize/promptTemplate 白名单，让 desktop getBoot 与浏览器主页面使用同一公开参数；不发布 token、credentialRef、dataDir 等私有配置，不另外注入脚本。
- 保持：iframe 仍用 `MOUNT + '/panel'`，HTTP API 仍用原相对挂载路径；不改路由、认证/凭据、禅道业务与站外 HTTP 链接，独立浏览器页继续可用。客户端标识更新为 `2026-10-22.1`。
- 验证：定向 client/panel-ui/plugin **45/45 通过**；`pnpm --filter dsh-zentao-bugfix test` **293/293 通过**（0 失败、0 跳过）；新增已挂载/未提交/切会话/无 source 的父端回归、实际整页 panel.js 的 VM/DOM 投递及伪造 ACK/timeout/发送异常/独立页回归、Host global 白名单与卸载回归。`git diff --check` 通过。
- 边界：仅本地自动化/fixture 验证，未声明真实桌面点击验收；本次未安装/重启服务、未修改 profile/core、未访问实际凭据或部署代码。
