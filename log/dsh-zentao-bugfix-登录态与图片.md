# dsh-zentao-bugfix · 登录态与图片代理

> 记录口径：每条 = 时间 + 改动人（git 用户）+ 改了什么、为什么。同一模块在文件末尾追加。
> 改动人取自 `git config user.name`：Wu

覆盖范围：`lib/zentao-client.js`（会话 Cookie 罐、二进制取回）、`lib/gateway.js`（Token 与会话 Cookie 的生命周期）、`lib/router.js`（`/api/attachment`、`/api/state`）、`lib/errors.js`（`E_NEED_LOGIN`），以及面板上与之相关的提示。

## 2026-09-29 10:05 · Wu

**Bug 截图打不开的根因：图片走的是禅道网页入口，只认会话 Cookie，而插件只带了 API Token**

### 变更类型：修改

### 根因（已实测确认，不是推测）

现场：Bug #579 详情里的图片显示「这张图在面板里打不开」，代理返回
`Content-Type: text/html`；用户反映「在新窗口打开原图」也看不到。

用 `curl` 直接打那张图的地址（`http://zentao.example.com/index.php?m=file&f=read&t=png&fileID=955`）：

```
HTTP/1.1 302 Found
Set-Cookie: zentaosid=2c0c4322...; path=/; HttpOnly
location: /index.php?m=user&f=login&referer=L2luZGV4LnBocD9tPWZpbGUmZj1yZWFkJnQ9cG5nJmZpbGVJRD05NTU=
```

也就是说：**这个地址是禅道的网页入口，没有会话就 302 去登录页**。而插件的
`fetchBinary()` 只发 `Token` 头，从未带过 Cookie；它当时用的是 `redirect: 'follow'`，
于是安静地跟到登录页、拿回 HTTP 200 的 HTML，最后被 `mediaTypeOf` 判成「不是图片」。
三条旁证：

- 带 `Token: <任意值>` 头、或 `&token=<任意值>` 查询参数重放，仍然 302 —— 网页入口不吃 Token；
- 同一地址带一个随便编的 `zentaosid` 仍然 302（那个会话没有登录态）；
- `GET /?mode=getconfig` 回 `"version":"22.1"`、`"sessionVar":"zentaosid"`，且会**原样回显**请求里带的
  `sessionID` —— 说明 `index.php` 与配置接口共用同一套 Cookie 会话。

结论：要打开图片，必须把**登录时禅道下发的 `zentaosid`** 留下来，取图时原样带回。

### 改动点

- **客户端加会话 Cookie 罐**（`lib/zentao-client.js`）：`call()` 与 `fetchBinary()` 都收下响应里的
  `Set-Cookie`（只取第一段 `name=value`：`Path`/`Expires`/`HttpOnly` 交给浏览器语义，服务端逐条回放
  容易在 `Expires` 的逗号上翻车），并在**同站**请求里带 `Cookie` 头。新增 `getCookieNames()`：
  对外只回名字，不回值 —— Cookie 的值等于登录态。
- **`fetchBinary()` 自己跟同站重定向**（原来是 `redirect: 'follow'`），两个原因：
  1. `follow` 时中间 3xx 的 `Set-Cookie` 拿不到，而禅道恰恰在重定向里换会话；
  2. `follow` 会把我们的头（含 Cookie）跟到**任意**主机，等于把会话送出去。
  现在最多跟 3 跳、跨站直接拒（`E_INVALID_PARAM`）、跟到登录页抛 `E_NEED_LOGIN`。
- **网关持有 Cookie 罐**（`lib/gateway.js`）：客户端是每次请求新建的，Cookie 放在客户端里等于登录完就丢。
  现在网关持有它，与 Token 同生命周期 —— 只在内存、按站点认、`logout()` 一并清空；登录时用一份**新的**
  罐（旧站点的会话不跟到新站点）。
- **`ensureWebSession()`**：Cookie 为空时按需补一次登录（`{force:true}` = 丢掉旧 Cookie 重登）。
  Token 可能是这次改动之前登录的，那时没有收 Cookie，所以必须能自愈。失败不抛，调用方降级。
  **补登录有硬上限**：常规一次、force 一次，每个进程最多两次 —— 它用的是用户的密码，
  失败会计入禅道的失败登录次数，连着试有锁账号的风险；而「拿不到会话 Cookie」基本不是
  「再试一次就好」的事。额度在用户显式登录 / 退出后重置。
- **路由层两处接线**（`lib/router.js`）：
  - `/api/attachment`：取图前 `ensureWebSession()`；真被 302 到登录页时丢掉 Cookie **重登一次再试一次**
    （只一次 —— 反复登录会把禅道账号锁掉），仍失败就把 `E_NEED_LOGIN` 交给用户。
  - `/api/state`：登录了但手里没有会话 Cookie 时就顺手补一次，让面板上的状态与真实能力一致。
- **`E_NEED_LOGIN`**（`lib/errors.js`）：HTTP 401，文案说明「网页入口只认会话 Cookie，API Token 对它无效」，
  hint 指向「在面板顶部点一次登录 / 同步」。
- **面板提前说清**（`web/panel.js`）：`/api/state` 多回一个 `webSession`；登录了却没有会话 Cookie 时，
  顶部胶囊直接显示「禅道 · 已登录（截图不可用）」并说明原因 —— 这比让用户点开详情看到一张裂图再猜要好。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：**209 项全过**（本轮新增 12 项）。
- 新增测试：客户端侧 6 项（收 Cookie 并回放 / 取图带 Cookie / 重定向到登录页抛 `E_NEED_LOGIN` /
  同站重定向跟着走并更新 Cookie / 跨站重定向拒绝且**一个字节都不发** / 非本站请求不带 Cookie）；
  网关侧 5 项（Cookie 传给之后每个客户端且是同一个罐 / `ensureWebSession` 的补登与 force /
  **补登录有上限**、force 也只有一次、显式登录后额度重置 / 没登录或没密码时安静返回 false /
  `logout` 清空、重登换新罐）；路由侧 3 项（取图前确保会话 /
  过期时重登一次且只重试一次 / 补不到会话就不再打禅道并把原因给用户）。
- **另用真实 HTTP 跑了一遍完整链路**（本机假禅道 + 真 undici，临时脚本用后即删）：
  无会话时抛 `E_NEED_LOGIN` 而不是把登录页当图片；登录响应里三条 `Set-Cookie`
  （其中一条带 `expires=Thu, 29-Oct-2026 …` 的逗号）全部正确入罐；带着会话取图拿到
  `image/png`；会话失效时重新识别为 `E_NEED_LOGIN` 交给路由层重登。
  这一步是必要的：桩测试用的是假 headers 对象，`Headers.getSetCookie()` 在真 undici 上的行为必须单独确认。

### 仍未确定的一点（需要现场确认）

`POST /api.php/v1/users/login` 建立的会话，是否被 `index.php` 认作「已登录」，取决于禅道
`api.php` 这条路径有没有把用户写进 `$_SESSION`。本机无法验证（需要真实密码，且不建议为排查
反复尝试登录）。若实测仍打不开，面板会明确显示「禅道 · 已登录（截图不可用）」与
`E_NEED_LOGIN` 的原因，届时再按需补一条「网页表单登录」兜底（禅道 22.1 登录页的 JS
不会加密 `#password`，但同页还加载了 `md5.js`，方案需先确认再动，否则一次失败的登录尝试
会计入禅道的失败次数）。

## 2026-09-29 10:40 · Wu

**实测确认：API 登录的会话网页入口不认 —— 改为按禅道登录页的口径自己做网页表单登录**

### 变更类型：修改

### 现场结果（上一条留的「不确定」现在确定了）

上一条把 API 登录下发的 `zentaosid` 留着回放，赌「API 会话 == 网页会话」。重启 DSH 实测
Bug #579：**还是打不开**，面板给出 `E_NEED_LOGIN`（说明 Cookie 拿到了、也 force 重登过一次，
但 `index.php` 仍然把图片请求送去登录页）。

结论：**`api.php` 的登录不建立网页会话**，两条路各认各的。这条路走不通，不改口径不行。

### 方案来源：读现场登录页，不猜

禅道 22.1 登录页把登录逻辑写在页面内的 `window.safeSubmit` 里，照抄即可：

```js
$.get($.createLink('user', 'refreshRandom'), function(rand) {
    password = md5(md5(password) + rand);
    $.post($.createLink('user', 'login'), {
        account, password,
        passwordStrength: computePasswordStrength(password),
        referer, verifyRand: rand, keepLogin, captcha
    }, ...)
})
```

三个细节都当场核对过，不是推断：

- `refreshRandom` 未登录可访问，返回纯数字；**同一个 Cookie 连取两次结果不同** —— `rand` 存在
  会话里，所以「取 rand」和「提交登录」必须共用同一个会话 Cookie；
- `#password` **不**参与 `encryptPassword()`（那个函数只管 `#verifyPassword` / `#password1` /
  `#password2`），加密就发生在 `safeSubmit` 里，且形态是 `md5(md5(明文) + rand)`；
- 探针用禅道自己的会话保活端点 `misc&f=ping`：未登录 **302**、已登录 200（实测）——
  「会话到底通没通」以它为准，而不是读登录回执里的字段。

顺带确认了两件否掉其它方案的事：`Token: <任意值>` 头与 `&token=` 查询参数对图片地址都不起作用
（仍 302），所以「换个头部带 Token」这条路不存在。

### 改动点

- **客户端新增 `loginWebSession(account, password)`**（`lib/zentao-client.js`）：按上面的口径走
  `refreshRandom` → `md5(md5(明文)+rand)` → POST 表单；`computePasswordStrength` 逐行照抄登录页脚本
  （这个值要发给禅道，编一个等于赌服务端不校验）。明文密码只在闭包里参与 md5，绝不进日志与错误消息。
- **新增 `webRequest()`**：网页入口专用通道 —— 共用 Cookie 罐、`X-Requested-With: XMLHttpRequest`
  （禅道按它决定回 HTML 还是回 JSON 回执）、**`redirect: 'manual'`**（没登录时那个 302 正是要看见的信号）。
- **新增 `webSessionAlive()`**：拿 `misc&f=ping` 当裁判，用于区分「会话没了」和「这张图本身取不到」。
- **`ensureWebSession()` 改走网页登录**（`lib/gateway.js`）：原来它调的是 API 登录（已被实测否掉）。
  新增 `webLoggedIn` 记「网页入口到底通没通」—— 与「Cookie 罐里有没有东西」是两回事，后者会被
  API 登录的 Cookie 骗到。新增 `webSessionError` 把失败原因带到面板上。
- **`getStatus().webSession` 的语义改了**：从「有 Cookie」改成「网页入口可用」。
- **`/api/state` 回 `webSessionError`**；面板把原因写进胶囊的 `title`。
- **`E_NEED_LOGIN` 的 hint 与 `not-an-image` 文案**跟着改：现在插件会自己建网页会话，
  再失败就不是「去点一下登录」，而是「点同步重试或重新保存密码」。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：**217 项全过**。
- 客户端新增 6 项：走完 refreshRandom → md5(md5(pw)+rand) → POST（含表单编码、
  `X-Requested-With`、`redirect: 'manual'`、`passwordStrength`）／两步共用同一个会话 Cookie／
  禅道说 fail 时把它的原话端出来／探针异常不否定明说的成功（假阴性会让截图整轮修不好）／
  回执没明说成功且探针说没登录时不冒充成功／拿不到数字 rand 就不发登录请求。
- 网关测试改写为新语义：`ensureWebSession` 走的是网页表单登录而不是再发一次 API 登录；
  失败时 `webSession` 为 false 且 `webSessionError` 带原因；补登录上限（常规一次 + force 一次）
  与显式登录后重置；`getStatus` 仍不回传任何凭据值。
- **真实 HTTP 全链路**（临时脚本，用后即删）：本机起一个**按 22.1 真实口径校验**的假禅道
  （rand 绑会话、密码按 `md5(md5(明文)+rand)` 比对、登录成功才写网页会话、图片入口没会话就 302）。
  跑通：API 登录拿到 Token → 只有 Token 时取图 302 → 网页登录被服务端校验通过 → 取图拿到
  `image/png` → 密码错时 `E_LOGIN_FAILED` 且带「用户名或密码错误」→ 清空会话后探针识别为不可用。
  这条链路覆盖了桩测试测不到的表单编码、Cookie 连续性与 md5 顺序。

## 2026-09-29 10:25 · Wu

**实测第二轮：请求格式对了但被禅道的 CSRF 校验挡在门外 —— 网页登录必须带同源 `Referer`**

### 变更类型：修改

### 现场结果

上一条的网页登录上线后重启实测，Bug #579 的图片**仍然打不开**，面板给 `E_NEED_LOGIN`。
由于 `ensureWebSession()` 失败时只返回 false（不抛），面板上看不出到底是「网页登录没成功」
还是「登录成功了但会话仍不被认」—— 两者表现完全一样。

### 定位过程（全程用一个不存在的账号，不碰真实账号）

1. 直接按 `safeSubmit` 的口径手工重放登录请求，拿到的是 **HTTP 200 + 一整页登录页 HTML**，
   不是 JSON 回执 —— 说明提交**根本没有被处理**；
2. 二分出差异在 `Referer` 头：
   - 不带 `Referer` → 返回登录页 HTML；
   - 带同源 `Referer` → 返回 `{"result":"fail","message":"登录失败，请检查您的用户名或密码是否填写正确。"}`
     —— **进到了账号密码判断**，也就是格式完全正确；
   - 带站外 `Referer` → 又被挡回去。
3. 再把三种同源写法都试了一遍：站点根 `/`、登录页地址、裸 `index.php` **都放行**。

结论：**禅道 22.1 对登录 POST 做同源校验，没有 `Referer` 就静默不处理这次提交**（渲染回登录页，
HTTP 还是 200）。浏览器里 `$.post` 自带 `Referer`，所以这个坑只有服务端调用才会踩到；
`E_NEED_LOGIN` 那句「网页登录没有建立会话」正是它造成的。

### 改动点

- **`webRequest()` 带同源 `Referer`**（`Referer: <站点根>/`）：这是**必须**的，不是礼貌。
- `fetchBinary()` 也带上同源 `Referer`：取图是 GET、通常不校验，但更像浏览器，省得以后再踩。
- **失败原因送到图片错误里**（`lib/router.js` 的 `withWebLoginReason`）：`E_NEED_LOGIN` 原本只说
  「禅道把请求送去登录页」，真正的原因（密码不对 / 要验证码 / 取不到随机数）只有网关知道。
  现在补登录仍失败时会把 `webSessionError` 拼进消息 —— 否则用户只能看到同一句话，
  实际原因躺在服务端日志里。
- **面板把原因写进操作日志**（`noteWebSessionProblem`，按变化去重）：与 `noteSessionProblem` 同一套路。

### 验证

- `pnpm --filter dsh-zentao-bugfix test`：**218 项全过**（新增「必须带同源 Referer」一项）。
- **拿插件的真实代码打真实禅道**（用不存在的账号 `__dsh_probe_no_such_user__`，不影响真实账号）：

  ```
  code   = E_LOGIN_FAILED
  message= 禅道拒绝了网页登录：登录失败，请检查您的用户名或密码是否填写正确。
  ```

  能走到「用户名或密码不正确」这句，说明请求格式已被禅道接受 —— 只差正确的密码（插件里有）。

## 2026-11-25 17:58 · Wu

- 类型为修改，归属禅道插件数据目录回归。默认调用的断言按隔离进程内的 `DSH_HOME` 计算期望值，缺省和空白配置继续使用显式输入验证回退。整包隔离测试 293 项通过。
