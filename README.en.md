# dsh-zentao-bugfix

DeepSeek Harness plugin: **brings the ZenTao bug-fixing loop into the right-hand sidebar.** Configure and sign in to ZenTao (afterwards the panel **signs in automatically** every time it opens) → list bugs by project / execution (by default only "assigned to me + unresolved") → hit **Fill input** to put the bug description (title / repro steps / expected result / context) into **the current session's input box**, review it, and press Enter yourself → when it is done, hit **Confirm** or **Complete** to write the status back to ZenTao.

The whole data path in one line:

```
Right sidebar "禅道 Bug" tab (iframe panel carrying the current session id)
   └─ same-origin HTTP  ─→  the plugin's Host half
                              ├─ ZenTao API v2          login, projects, executions, bugs, confirm / resolve
                              ├─ ctx.sessionController  identify the current session (the panel needs it)
                              └─ ctx.credentials        store the ZenTao password
   └─ postMessage  ─→  browser half client.js ──→ inputActions.setDraft on the current session
```

**Nothing to pick.** This sidebar tab is a DSH *session-scoped* panel, so the shell hands it the current session id: whichever session you are in when you hit **Fill input** is the one whose input box receives the text. No session binding is maintained, and there is no "the remembered session is gone" failure mode.

**It does not send by itself.** The text is only written into the input box (the whole draft when empty; inserted at the caret when you already have something, so your own writing is never overwritten). You review it, edit it, and press Enter.

## Worklog entry and task submission

Open **工时登记** in the ZenTao sidebar. Selecting an XLSX file immediately generates an editable preview. You can search, add, edit, split and remove items. After changing the rules, select **重新生成预览** to parse the selected file again. The previous edits are saved in batch history. To start from existing records, upload an XLSX workbook or JSON log file, or paste a table with headers from Excel. Configure source columns and keyword-to-project mappings in the table editors.

Each site has a daily allocation target, initially 8 hours. Saving distributes available time among blank entries in half-hour increments and preserves entered hours. A 3.5-hour day and a 9.5-hour day can both be submitted. Explicit redistribution recalculates existing allocations. The default minimum for a shipyard visit is 4 hours, shared across its project items. Project and execution choices come from the site catalog. Supplementary dates such as “补15” require confirmation of the year and month.

Default submission creates tasks with estimated hours. In completion mode, confirm the schedule and authorize recording the hours as actual time. The default schedule starts at 09:00 in Asia/Shanghai, skips lunch from 12:00 to 13:00 and ends when the day's hours have been allocated. The optional submission note starts empty. A supplied note goes into the description in create-only mode or the completion comment in completion mode. Dates use the business timezone. Scheduling requires a timezone with a stable UTC offset throughout the year.

Save → read-only preflight → review errors, warnings and totals → inline confirmation → submit. Confirmation expires after 10 minutes and is bound to revision and login generation. Failed preflight, edits, sign-out or re-login invalidate old authorization. Execution discovery uses global paginated lists for ZenTao 22.1 compatibility. Every write is followed by a detail read checking ownership, dates, hours and state. Write-time duplicate checks reject stale preflight snapshots; unknown outcomes pause instead of retrying creation or cumulative consumption.

JSON receipt import is local-only and immutable; historical batches cannot be submitted. The previous #361–#436 records are **not embedded or replayed**. Export Excel/JSON receipts with IDs, links, estimated/consumed hours, stages and daily/project totals. Files are stored under the plugin data directory, never in source control. Input formulas are not executed; unsupported/encrypted formats, ZIP64, more than 500 split tasks, or ZIP expansion beyond 16 MiB per entry/64 MiB total are rejected.

Cross-process locks protect storage CAS and per-site submissions. Abnormal process exit may leave a conservative lock: it is deliberately not auto-deleted. An operator must verify that all relevant writers are stopped and inspect the PID/nonce before removing a stale lock under the data directory's worklogs/locks folder. Recovery still reconciles outstanding writes before proceeding. This implementation does not deploy itself, restart DSH, alter profiles, modify ZenTao server constraints, or register automatic agent write tools. See the [Chinese guide](<README.md>) for endpoints and full behavior.

## What the panel does

| Area | What it does |
|---|---|
| Configuration | Site URL, account, password; **Save** writes site/account into the plugin state and the password into DSH's credential service. **Opening the panel signs in once automatically** with the stored password (one attempt only — on failure the card expands for you to fix); after a successful sign-in it collapses to a one-line summary |
| Scope picker | Project → (optional) execution under it → refresh; "no execution" queries by project |
| Filters | Status (default **unresolved**), assignee (default **the signed-in ZenTao account**; empty or `all` means unfiltered), keyword (matches id or title) — plus Query / Reset, with a one-line summary of the active scope and filters below |
| Bug list | ID, title (opens the ZenTao page), status, severity, priority, assignee — plus per-row **Details / Fill input / Confirm / Complete**; **Refresh** in the card header and a pager row at the bottom (matches / pages). In a narrow sidebar each row turns into a small card, so there is no horizontal scrolling |
| Bug details | Click the title or **Details** for a preview: full fields + repro steps + expected result + **the screenshots from the page** (direct fetch → plugin proxy, two-stage) + the text that will be filled in |
| Activity log | Collapsed by default, with the latest entry summarized in the header plus an unread count; expand for timestamps, outcomes, failure reasons and advice — and on success **exactly what was written** |

> There is **no "current session" card**: the target is always the session the panel was opened from, so there is nothing for you to confirm. When the session is unavailable the **Fill input** button is disabled, its tooltip explains why, and the reason goes into the activity log — no dedicated card any more.

The three actions:

| Button | What it does | Notes |
|---|---|---|
| **Fill input** | Writes the current session's draft only | Composes title / repro steps / expected result / context / link into one message and puts it in **the current session's input box** — **no sending**; press Enter to send |
| **Confirm** | `PUT /bugs/{id}/confirm` | Marks the bug as confirmed; optional comment, assignee, type, priority |
| **Complete** | `PUT /bugs/{id}/resolve` | Marks it resolved: `resolution=fixed` by default, and the **resolved build is filled in automatically** (the bug's affected version, falling back to `trunk` — ZenTao requires it even though the official SDK omits it from `required`); optional comment |

Closing a bug is deliberately **not** in the panel: that is a tester's verification step and stays in ZenTao.

**The comment is collected inline — no browser dialog.** Pressing **Confirm** or **Complete** opens a strip above the list: `确认 Bug #101  [comment]  [Submit]  [Cancel]`. The comment may be empty; `Ctrl / Cmd + Enter` submits and `Esc` cancels. Why not `window.prompt()`: **the DSH desktop app (Electron) does not implement it**, so collecting the comment that way makes both buttons look dead there.

> The Host half still keeps the **direct delivery** path (`POST /api/bugs/:id/dispatch`) which downloads the images and delivers them as prompt attachments (falling back to text-only when the model refuses images). The panel does not call it today — the capability is there if a "send directly" button is ever wanted.

## What gets filled into the input box

One structured text (images are a URL list in the current implementation):

```
【禅道 Bug #101】按钮点不动
地址：https://zentao.example.com/bug-view-101.html

重现步骤：
1. 打开登录页
2. 点提交

期望结果：
期望结果：跳转到首页

图片（对照清单；图片本身请在禅道页面查看）：
1. https://zentao.example.com/zentao/file-read-11.png（报错截图）

请定位并修复该 Bug；修好后按禅道要求补充解决说明与自测结果。
```

Four things worth knowing:

- **No metadata**: the project/product, status/severity/priority/type, assignee/creator/created-at and affected-version/environment lines are **deliberately left out** — the agent's job is the symptom, and metadata just pads the message (it is all visible in the panel's list and details). When there are no images, the image section does not appear at all.
- **Expected result**: ZenTao has **no** such field among a bug's 63 fields — it is written inside the repro steps by convention. The plugin splits it out when it finds a label (`期望结果` / `预期结果` / `Expected result`) and otherwise writes "（禅道未填写）" — **it says "not filled in" rather than guessing which sentence is the expectation**.
- **Images**: what is filled in is **text** (a draft cannot hold attachments), so images are listed by URL; click a bug's **Details** to actually see them — that path tries the browser's own ZenTao session first and falls back to the plugin proxy. ZenTao's REST API has no attachment-download endpoint (the `file` module only has create/update/delete), and the image URL (`index.php?m=file&f=read`) goes through the **web** entry point — measured: the API token is useless there, and **not even the `zentaosid` handed back by the API login is accepted**; without a web login you just get a 302 to the login page. So the plugin performs a **web form login** itself, mirroring ZenTao's own `window.safeSubmit` (`refreshRandom` for the rand → `md5(md5(password)+rand)` → POST `m=user&f=login`), then fetches images with that session; if it goes stale it drops it, logs in once more and retries. That top-up login uses your password and is capped at **two attempts per process** (failures count towards ZenTao's failed-login counter). The browser-direct route only works when you are logged into ZenTao in that same browser — DSH Desktop has its own cookie jar, so in practice the plugin proxy is the route that works.
- **Want images delivered as attachments instead**: the server-side direct-delivery path downloads them (at most 4, 4 MiB each) and delivers them as prompt attachments, downgrading to text-only when the model refuses images.

The text can be overridden with `promptTemplate`; placeholders: `{id}` `{title}` `{scope}` `{project}` `{execution}` `{product}` `{module}` `{status}` `{severity}` `{pri}` `{type}` `{assignedTo}` `{openedBy}` `{openedDate}` `{openedBuild}` `{lastEditedDate}` `{os}` `{browser}` `{keywords}` `{resolution}` `{steps}` `{expect}` `{images}` `{url}`. Add metadata back yourself if you want it, e.g. `状态：{status}　严重程度：{severity}`.

## Why filtering happens inside the plugin

ZenTao's REST `filters` is a deepObject array whose `operator` values follow the ZenTao version and the server-side search configuration — neither the official SDK nor the CLI publishes the exact literals. Guessing wrong means **silently getting an unfiltered list** (the user believes they are looking at their own unresolved bugs, but they are not).

So the plugin reads the whole scope through ZenTao's own pagination (100 per page, at most 20 pages) and then filters on **certain** field values (`status: active/resolved/closed`, `assignedTo` being an account). The cost is extra requests on large scopes, so the response carries `scanned` (how many pages, how many bugs, whether anything was left unread) and the panel shows it — a partial result must be visible.

## Install

```sh
pnpm install --frozen-lockfile
dsh plugin --profile web add "<absolute path to this directory>"
```

Install dependencies from this directory and choose the DSH profile for your app. Restart `dsh web` for Web. For Desktop, use the `desktop` profile and reopen DSH. To uninstall, use `remove`.

Override configuration in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-zentao-bugfix
  config:
    mountPath: /dsh-zentao-bugfix
    tabLabel: 禅道 Bug
    credentialRef: ZENTAO_PASSWORD
    requestTimeoutMs: 15000
    pageSize: 50
    allowRemote: false
    token: ''
    promptTemplate: null          # custom text (must contain {id})
```

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | When off, the plugin registers nothing |
| `mountPath` | `/dsh-zentao-bugfix` | Mount prefix for the panel and API |
| `tabLabel` | `禅道 Bug` | Right sidebar tab title |
| `credentialRef` | `ZENTAO_PASSWORD` | DSH credential reference used for the password (a valid env-var name) |
| `dataDir` | `null` → `~/.dsh/dsh-zentao-bugfix` | Where the state file lives |
| `requestTimeoutMs` | `15000` | Per-request ZenTao timeout |
| `pageSize` | `50` | Bug list page size in the panel (reads always page through ZenTao 100 at a time) |
| `allowRemote` | `false` | Panel and API serve loopback only by default |
| `token` | `''` | Required once `allowRemote` is on; panel requests must carry it |
| `promptTemplate` | `null` | Template for the filled-in text; placeholders listed above |

## A typical run

1. Click **+** in the right sidebar and pick "禅道 Bug" (**whichever session you open it from is the one it fills**).
2. First time: enter the site (`https://zentao.example.com` or `http://192.168.1.10/zentao` — a missing scheme gets `http://`, a pasted `/api.php/v2` is stripped), account, password → Save. From then on the panel **signs in automatically** on every open and the configuration card collapses to a one-line summary.
3. Pick a project, optionally an execution → the list loads, already filtered to "assigned to me + unresolved".
4. Widen it when needed: status to "all", clear the assignee, or type a keyword (id or title) → Query.
5. To see what actually happened: click the bug title → a preview opens with the repro steps, the expected result and the screenshots.
6. Click **Fill input** → the text lands in **the current session's input box** (whole draft when empty, inserted at the caret otherwise). **It is not sent** — review it, edit if needed, then press Enter.
7. When it is done, click **Confirm** (if not confirmed yet) or **Complete** → the status goes back to ZenTao and the log (collapsed by default, with a summary and unread count in its header) shows the result.

## Data and security

| Thing | Where | Notes |
|---|---|---|
| Site, account, last project/execution | `<dataDir>/state.json` | Plain JSON, safe to inspect; **holds no session mapping** |
| ZenTao password | DSH credential service (`ctx.credentials`) | Never written into the plugin's own files |
| Password (fallback) | `<dataDir>/secrets.json` | Only when the credential service is unavailable or shadowed by an env var; AES-256-GCM with `secret.key` (0600) beside it |
| ZenTao token | **Memory only** | After a restart the plugin signs in again with the stored password |

- The panel and API serve **loopback only** by default; cross-site requests carrying an Origin are rejected. Turning on `allowRemote` requires a `token`.
- Neither password nor token ever appears in an HTTP response (`GET /api/state` reports only whether one is stored, where it came from, and whether it can be changed).
- Every DOM node is built with `textContent`, so HTML inside a ZenTao title stays a string.
- **The image proxy only talks to the configured ZenTao site**: `GET /api/attachment?url=` checks that the address shares the site's origin and answers 403 otherwise — otherwise the endpoint would be a "call your intranet with your token" pivot.
- **The panel→shell message bridge only accepts same-origin, channel-tagged messages**, so no other page can drive it.

## Requirements

- DSH: needs `webServer` (panel and API) and `sessionController` (identifying the current session). **The plugin still loads without the latter** — **Fill input** stays disabled with a tooltip explaining why and the activity log gets one entry saying the session service is unavailable, while everything else keeps working.
- ZenTao: REST API v2, i.e. ZenTao **22.0+** (bug list / detail / resolve). **confirm requires 22.5+** (`biz13.5 / max8.5 / ipd5.5` in the same series); when the server is too old the panel states the reason instead of failing silently.

## Development

```sh
pnpm test
pnpm test:verbose
```

```
index.js             Host half: wires state plus three capabilities (routes / sessions / credentials)
client.js            Browser half: right-sidebar tab, session id to the panel, panel text into the input box
lib/config.js        Config parsing and validation (bad config fails at load time)
lib/gateway.js       Login gateway: lifecycle of site / account / password / token
lib/zentao-client.js ZenTao API v2 client (zero deps, injectable fetch, binary fetch for images)
lib/zentao-urls.js   URL normalization and bug page links
lib/bugs.js          Bug normalization, rich-text flattening, expected-result split, image extraction, text
lib/bug-filter.js    Filter values, paging through the scope, filtered paging
lib/bug-images.js    Repro-step images into session attachments (server-side direct delivery only)
lib/sessions.js      Session bridge: identify the current session, deliver a prompt (text + images)
lib/store.js         State (site / account / last selection), atomic writes
lib/secrets.js       Password storage (credential service first, encrypted file as fallback)
lib/router.js        HTTP routes, uniform response envelope, image proxy
lib/panel.js         Panel HTML shell
lib/static.js        Static asset allowlist for the panel
web/panel.js         Panel front end (plain JS: auto sign-in, detail preview, collapsible cards, fill input)
```

## Known limits

- One ZenTao site at a time (there is a single `credentialRef`).
- No bug creation / editing / activation and no product-dimension browsing — this covers the "read and fix" path only.
- It never closes a bug.
- **Only text goes into the input box** (a draft cannot hold attachments); images are listed by URL and can be seen in the bug details. Only the server-side direct-delivery path sends images as attachments.
- When the input box already has content, the text is inserted at the caret; if the draft changes in between, the insert is refused and reported (better to retry than to overwrite what you were writing).
- The expected result is split out of the repro steps by label — ZenTao has no such field, so it reads "not filled in" when there is no label.
- Filtering runs inside the plugin, so a scope larger than 2000 bugs only scans the first 2000 (the panel says so prominently).
