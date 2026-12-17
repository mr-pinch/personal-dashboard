# personal-dashboard

Personal dashboard. This folder (`app/`) is the app; the repo root
holds the data (`TODO.md`, other `.md` files). Keep the repo private.

## Server layout (the server)

- `/opt/personal-dashboard/app` — this folder, rsynced (`--delete`), then
  `server-up.sh` (`docker compose up -d --build`). Normally by the
  auto-deploy on the server (`auto-deploy/README.md`: a systemd timer
  deploys every push to `main` that changes `app/`, after `check.sh`, with
  rollback); `deploy.sh` from the laptop is the manual way.
- `/opt/personal-dashboard/deploy` — the auto-deploy's clone (`repo/`),
  `last-good`, `prev-app/` snapshot, `lock`; its log is
  `logs/auto-deploy.log`.
- `/opt/personal-dashboard/data` — `devices/`, `repo/` (storage clone), `oauth/`
  (`clients/`, `requests/`, `codes/`: JSON files for the MCP login).
- `/opt/personal-dashboard/secrets` — `deploy_key`, `known_hosts`, `bank/`
  (`worker-secret`, `fnr-<connection>`). The PHP containers never mount all
  of it: web gets `deploy_key`, `known_hosts` (for
  `GIT_SSH_COMMAND`) and `bank/worker-secret` (as `/secrets/bank-worker-secret`),
  file by file, read-only, `create_host_path: false`; the checker gets none.
  PHP cannot read `fnr-*`.
- `/opt/personal-dashboard/logs` (`auto-deploy.log`), `run` (unused so far).
- `/opt/personal-dashboard/config.env` — public URL, commit address, repo URL
  (`setup-server.sh` writes it from the laptop's `app/deploy.env`).
- Compose paths are relative (`./src`, `../data`, `../secrets/<file>`).

## Stack

- Plain PHP 8.5, no framework, no Composer. `php -S` in Docker
  (`src/Dockerfile`, `docker-compose.yml`), host port 8181 on the server.
  Compose needs `CURRENT_UID`/`CURRENT_GID` (server-up.sh sets them).
- `src/webroot/index.php` is router + shared lib; endpoints in `src/api/`
  are `include`d and not web-accessible. App served at `/` and under
  `/personal-dashboard/`. All frontend URLs are relative (`./api/...`).
- Any PHP warning throws (strict error handler). Use `??` for optional input.
  `HttpException` (code = HTTP status) gives a JSON error response.
- Auth: `Authorization: bearer <device-uuid>`; `/api/authenticate`
  self-registers as NOT_YET in `/data/devices/`. `./approve-device.sh`
  (lists pending, or approves by name / id prefix) ssh's into the server and
  runs `src/bin/devices.php` in the container. Or in the app: `#/devices`
  (see Devices below).

## Devices (#/devices, src/common/devices.php)

- Approve / deny / revoke devices in the app, on the same device files and
  the same two levels as approve-device.sh: `approved` (authenticated
  SUCCESS) and `banking` (approved + `banking: true`, never on an OAuth
  connector). `deviceLevels()` is the list; `deviceLevelOf()` the level.
- API (all `mcp => false`): `GET /api/devices` -> `{pending, approved,
  levels: [{id, title, grantable}], myLevel, requestLifetime, audit (last 20
  device entries), now}`; `POST /api/devices/approve {ref, level, confirm?}`,
  `POST /api/devices/deny {ref}`, `POST /api/devices/revoke {ref}`.
- Rules (server side, `deviceApprove/Deny/Revoke()`): only an approved app
  device (OAuth connectors and `/mcp` get 403 `Devices can only be managed
  in the Personal Dashboard app.`); a grant, or a revoke, above the caller's own
  level -> 403 (checked first, before the target is looked at); banking
  needs `confirm` = the target's 8-char id prefix (typed in the page's
  confirmation box; the app has no password, so no re-auth exists) -> else
  400; pending requests expire after `DEVICE_REQUEST_LIFETIME` (24 h) ->
  410, they can only be denied, and `/api/authenticate` re-registers an
  expired NOT_YET app device (fresh time, IP, UA) so it can ask again;
  `bin/devices.php` neither lists nor approves an expired app request.
  Pending connectors (`source: oauth`) are not listed and cannot be approved
  here (only by the code on their login page); approved ones can be revoked.
  Revoking self -> 409. Deny/revoke delete the device file; revoking a
  banking device also locks the unlocks it opened (`unlockCloseOpenedBy`,
  event `revoke`). All under `devices.lock`.
- Audit: every approve/deny/revoke, and every refused attempt (`denied`,
  `details.tried`), goes to the bank audit log (`bankAudit()`, action
  `device`, device = caller name + id prefix, `details.target`, `level`).
  `bin/devices.php` approve/banking/unbanking audit too (device
  `approve-device.sh (cli)`).
- Tokens: the device id is the bearer token. The page and the audit get
  only the 8-char prefix and `ref` (a sha256 of the id); actions take `ref`.
  `authenticate.php` now logs only the prefix.
- CSRF: auth is a bearer header (no cookies); the POSTs also refuse
  `Sec-Fetch-Site` other than `same-origin`/`none` (403) and a non-JSON
  Content-Type (415) (`deviceRequireSameOrigin()`).
- `PD_DEVICE_DIR` overrides `/data/devices` (tests). Tests:
  `tests/device-admin-test.php` (rules), `tests/devices-api-test.sh` (HTTP
  through local `php -S`, no Docker; `PHP=<binary>`),
  `tests/devices-model-test.js` (the page's helpers in
  `src/frontend/devices-model.js`).

## Storage = git

- `/data/repo` on the server is a clone of your repo (`PD_REPO`), pushed
  with a write deploy key (`/secrets/deploy_key`, made by `setup-server.sh`).
- Every read/write: `fetch` + `reset --hard origin/main` (the clone never
  holds local-only state), under a flock.
- `POST /api/todo/save {baseSha, content, message}`: the client sends the
  full edited file and the commit it started from; the server 3-way merges
  (`git merge-file`) onto the latest, commits, pushes (retries a lost push
  race 3x). Overlapping edits -> 409. Replays are no-ops (identical changes
  merge cleanly) — keep it that way. `merge-file` also conflicts on edits
  to *neighbouring* lines, so on a conflict `mergeLines()`
  (`src/common/merge.php`, tests in `tests/merge-test.php`) retries line by
  line: identical edits count once, only the same base line changed
  differently (or different insertions at one point) is a conflict.
- A 409 conflict carries `details` (baseSha, headSha, commitsSinceBase,
  diff3 `hunks`, `savedAs`) and writes all three versions (ours/base/theirs
  + marked merge) to `/data/conflicts/<time>-<rand>.json` on the server.
- The container runs as the host uid, so `/etc/passwd` is mounted (ssh
  refuses to run as a uid with no passwd entry).

## .md files

- API (approved device needed): `GET /api/files` (tracked `.md` paths),
  `GET /api/file?path=<repo path>` (`{path, sha, content}`),
  `POST /api/file/save {path, baseSha, content, message}`. Same merge, 409
  and replay rules as `/api/todo/save`: both go through `repoSaveFile()` in
  `git.php`. Empty message -> `Update <path>`. Any path not in `mdFiles()`
  is a 404, so saving can't create files or reach outside the repo.
- `POST /api/file/create {path, content, message}` (`repoCreateFile()`):
  path must pass `validNewMdPath()` (ends in .md, each segment starts with
  a letter/digit, only letters, digits, space, `._-`), else 400. Taken path
  -> 409, unless it already has that exact content (replay: no-op).
  Folders are made as needed. Empty message -> `Create <path>`.
- `POST /api/file/delete {path, baseSha, message}` (`repoDeleteFile()`, MCP
  `file_delete`): `git rm` + commit + push. baseSha is the sha from the
  read: file changed since -> 409 (no merge for deletes). `TODO.md` -> 400.
  Already gone but present at baseSha -> no-op (`committed: false`); never
  there -> 409 (unknown baseSha), not a `.md` path -> 404. Empty message ->
  `Delete <path>`. No frontend button yet.
- Frontend: `#/files` list (with a "New file" form at the top: creates the
  file with `# <name>` and opens it), `#/file/<path>` plain textarea editor. Online
  only: not in `sw.js`, no pending slot; a failed save leaves the text in the
  editor. `render()` skips these views, and `fileDirty()` holds back the new
  build reload and asks before leaving, so unsaved text is not lost.
- Other TODO lists: `#/todo/<id>` (`TODO_LISTS` / `todoListForHash` /
  `todoListMessage` in todo-model.js; so far `work` -> `work/TODO.md`, header
  button "work" on the dashboard and `#/todo`). Same list UI as `#/todo`
  (`renderTodo`, edit dialog, snooze/due, Hide done, Later; edits work on
  `listLines()`), but read/saved through `GET /api/file` / `POST
  /api/file/save`, online only: edits wait in memory (`listView.unsaved`), one
  save at a time, message `Work TODO: Check: ...; Edit: ...`. A failed save
  keeps the edits and shows Retry / Discard in the sync line; a 409 reloads
  the list and lists the changes to redo. No pending slot, no sw.js cache, no
  Archive, no Rearrange, not on the dashboard.

## TODO items over MCP (one model: todo-model.js)

- No second parser: the MCP tools run the app's own model,
  `src/frontend/todo-model.js`, under node (`src/bin/todo-model-cli.js`, one
  JSON request on stdin; `todoModel()` in `src/common/todo-items.php` runs it
  with `TZ=Europe/Oslo`, since the container is UTC). The app image carries node
  (copied from `node:24-slim`, like the auto-deploy tools image).
- Shared with the GUI: `listVisibility()` (the full list's Hide done / Later
  filter, used by `renderTodo`), `locateLine()` (the GUI's `locate`),
  `taskAction()` (tick / Drop / Reopen / snooze / due line change plus the
  commit wording, used by the box, the Drop button and the dialog). For MCP
  only: `openItems()`, `itemUpdate()`, `itemId()`/`findItem()`, `parseWhen()`,
  `todoListPaths()`. Change the behaviour there and both change.
- `GET /api/todo/items?list=main|work[&include_snoozed=true][&section=]`
  (MCP `todo_items`): open items as the list shows them with Hide done on
  and Later off: `{id, line, text, section, parent?, due?, dueState?,
  notBefore?, snoozed?}` plus `sha`, `now`, `later` (the "Later (N)" count),
  `overdue`, `dueToday`. dueState = `dueState()`: overdue / today / later.
- `POST /api/todo/item {list, id, baseSha, action, until?}` (MCP
  `todo_item_update`): check, uncheck, drop, reopen, snooze, unsnooze, due,
  undue. The line is changed in the file at baseSha and saved with
  `repoSaveFile()`, so merge/409/replay are todo_save's. work messages get
  the `Work TODO: ` prefix (`todoListMessage`).
- Item id = `<line>-<lineHash(line)>` (FNV-1a); `findItem()` takes the named
  line if it is still that task, else the first task line with that hash,
  else 409.
- The `list` and `action` enums in routes.php must match `todoListPaths()` and
  `TASK_ACTIONS` (`tests/todo-items-test.php`). Rules: `tests/todo-model-test.js`;
  HTTP + MCP: smoke section `# --- todo_items`.

## Archive (src/common/archive.php)

- `POST /api/todo/archive {apply}` (MCP `todo_archive`): moves finished
  top-level TODO items to `archive/YYYY-MM.md` by the rules in
  `../archive/README.md`. `apply: false` = preview `{sha, items: [{month,
  section, path, lines}]}`; `apply: true` archives what is finished at that
  moment: one commit (TODO.md + month files), pushed, retried 3x like saves.
  Empty `## ` headings left after that are archived too (`headings` in the
  answer). Nothing finished and no empty heading -> no-op, `committed: false`.
- `archivePlan()`/`archiveApply()`/`archiveInsert()` are pure
  (`tests/archive-test.php`); `archiveCheckedMonth()` = newest commit that
  really added the exact line.
- Frontend: "Archive" header button on `#/todo`: preview in a confirm(),
  apply, `load()`. Refuses while the pending slot holds an unsynced edit
  (archiving removes lines that edit may touch).

## Offline (src/frontend/offline.js)

- One pending slot in IndexedDB, not a queue: later edits overwrite the
  content and append a message; baseSha stays the original server commit.
  Error blocks sync until Retry / Discard. Last server copy also in IDB.
- Debugging a failed sync: the banner's Details / Copy shows a text report:
  the queued messages, `diffText` (todo-model.js) of base -> this device's
  content and base -> latest GitHub copy, the server's conflict hunks, then
  `pending.errorDetails` + the last 40 sync events (`synclog` in IDB). The
  slot stores `baseContent`; older slots fetch it via
  `GET /api/todo?sha=<base>`. Keep logging out of the slot's
  read-then-write.
- `sw.js`: network-first, 3 s timeout, cache fallback for app shell +
  `GET /api/todo` + `GET /api/status(/<id>)`, plus `todo-model.js` and
  `unlocks-model.js` and `bank-model.js` (unlocks and bank API data are never cached); a cache fallback carries
  `X-PD-From-Cache: 1` (the status views treat it as offline).
- `PD_BUILD` (footer) = `<date>-<subject slug>-<sha>[-dirty]` (date and
  subject from the newest non-merge commit, sha = HEAD): `build-id.sh` (run by deploy.sh
  and the auto-deploy) writes ignored `src/BUILD`, index.php fills `{{PD_BUILD}}` in index.html
  (`dev` without the file). Nothing to bump by hand.
- Cloudflare caches `.js` and `.png` for 4 h despite our
  `no-cache` (HTML/JSON pass through). index.php's `cacheBust()` gives them
  content-hash `?v=` URLs in index.html and manifest.json; a new static file
  referenced from those needs adding there.
- Edits change single lines of `TODO.md` so merges stay minimal.
- Task markers: `[ ]` open, `[x]`/`[X]` done, `[-]` dropped (finished but
  not done: nothing more will be done on it). Dropped shows a dash in the
  box and struck-through italic text; it counts as finished everywhere
  (Hide done, front-page picks, sub-item counts, archive). Set and undone
  with the Drop/Reopen button in the edit dialog; ticking the box of a
  dropped item reopens it.
- Dates on items: leading `(not before YYYY-MM-DD[ HH:MM])` and/or
  `(due YYYY-MM-DD[ HH:MM])` in the text, any order (`taskDates()` in
  todo-model.js; a hand-written done-date `(dd.mm.yyyy)` among them is
  skipped and stays text; non-ISO or impossible dates are plain text).
  Not before still ahead (date alone = from 00:00, local time): hidden with
  its subtree on the dashboard (picks, sub-item counts and lists) and on the
  full list unless the "Later (N)" header button is on (✓, then greyed). Due: shown as a
  label, orange on the day, red once past (past the time if given) while
  open. The prefixes render as labels; the edit dialog shows the raw text.
  No timer: a re-render (sync, reload, navigation) picks up a passed date.
- Snooze (edit dialog): quick buttons in date order, rows (weeks Mon-Sun,
  `snoozeOptions()`): This weekend (Fri 16:00, Sat 07:00, Sun 07:00, only
  those still ahead), Next week (Mon 16:00), Next weekend (Fri/Sat/Sun of
  next week); a date + optional time picker, and Unsnooze when the
  item has a not-before. All set/remove only the not-before group
  (`setNotBefore()`: date groups rewritten in front, not before then due) on
  the line as it is now; unsaved text in the dialog is not kept. Commits
  `Snooze: <title> (until ...)` / `Unsnooze: <title>`.
- Due (edit dialog, under Snooze): quick dates Today, Tomorrow, Friday (this
  week's, the next one at the weekend), Next Monday, deduped and in date
  order (`dueOptions()`), a date + optional time picker, Remove due.
  `setDue()` sets/removes only the due group. Commits `Due: <title> (due
  ...)` / `Remove due: <title>`.
- Rearrange mode (full list only): drags edit a draft (`moveItem` /
  `moveIndentRange` in todo-model.js, item moves with its subtree, sideways
  drag changes the indent); Save queues one "Rearrange: ..." change against
  the sha rearranging started from, so the server merge keeps other edits.
- A base older than the text it goes with makes the merge keep both copies of
  a moved line. So when the server holds exactly the text an edit builds on,
  the base moves to that commit: the pending slot after a save
  (`todoPendingRebase`), rearrange in `refreshFromStore`.

## Service status

- Files: `src/common/status/` (`checks.php` pure mapping, `services.php`
  service list + `httpFetch`, `state.php` state/transitions/lock, `api.php`
  JSON views), `src/bin/checker.php`, `src/api/status-*.php`.
- Data in `/data/status/`: `service-<id>.json` (latest state incl. raw
  `responses` and `responsesAtLastOk`), `transitions.jsonl`, `status.lock`.
  Writes are atomic (tmp + rename) and run under the lock, so parallel
  "Check now" runs queue up.
- `personal-dashboard-checker` container (same image, `command: php
  /app/bin/checker.php`) checks all services every 5 min (HTTP timeout 20 s)
  and logs one line per run. The web container runs with
  `PHP_CLI_SERVER_WORKERS=4` so a slow check does not block the app.
- API (approved device needed): `GET /api/status`, `GET /api/status/<id>`
  (adds `responses`, `responsesAtLastOk`, `endpoints`; 404 unknown),
  `POST /api/status/check {"service": "<id>"|null}`. Never-checked services
  have `level: null`, `checkedAt: null`.
- Check ids: `<endpoint id>` for responds checks; `check.endpoint` links a
  check to its endpoint.
  UNKNOWN rule: if an endpoint's responds check is not OK, its child checks
  keep their last result as UNKNOWN (no transitions while unknown, ignored
  for the service level; `knownLevel`/`knownSince` remember the old level, so
  coming back writes a transition if it changed). An endpoint check (no
  `endpoint`) also keeps `downSince` (first failed run after an OK one) and
  `resultAt` (when the result it last served was made; `withResultAt()`); a
  check made with `errorAfter($check, N)` turns ERROR once `downSince` is N s
  old. Each service view has `down` (`statusDownEndpoints()`): endpoints not
  answering with checks left UNKNOWN (`since`, `lastOk`, `resultAt`, `unknown`
  count). The dashboard box and `#/service/<id>` say "Unreachable since HH:MM
  (…)" from it, one line "<endpoint> not answering since …; N checks unknown,
  last results from …", and fold the unknown checks; otherwise "<LEVEL> since
  …". No push notifications exist yet: the alert is the red box and
  `transitions.jsonl`.
- Service ids: `example`, `bank` (add your own). "Check now" waits max 60 s for the
  lock, then 503. Services with `lastChecked` > 15 min old render grey plus
  a "status is stale" box.
- Frontend: hash routes `#/` dashboard (status strip + top TODO from
  `pickTopTodo` in `todo-model.js`), `#/todo` full list, `#/service/<id>`
  details. Status loading never blocks the TODO code; last answers are
  kept in IndexedDB (`status`, `status-<id>`). Nothing is queued offline.
- Add a service: add an entry to `statusServices()` in `services.php`
  (id, short, name, site, repo, endpoints with id/url/kind/json). `kind` is
  `host-health`, `bank-deps` or `responds`. An endpoint
  with `file` instead of `url` is read from disk (no HTTP). Tests swap the list with env
  `PD_STATUS_SERVICES` (`tests/fixtures/services-test.php`, mock server in
  `tests/mock-http/`, container `personal-dashboard-test-mock`).

- Kind `host-health`: one endpoint per host (id = host name). Your own checker
  on the host serves its last result as JSON at `http://<host>:<port>/health`
  (no checker is included): `{version: 1, startedAt?, finishedAt, nextRunAt?,
  fresh?, commit?, hosts: [{host, reachable, hostStatus: {hostname, cpus, load:
  [1, 5, 15 min], disks: [{mount, size, used, avail}], mayBeFull?: [mount]}}],
  checks: [{status: OK|INFO|WARN|FAIL|SKIP, host, check, message}]}`.
  `checksHostHealth()`: no answer, not understood or a result older than 15 min:
  ERROR. `<id> responds`, `<id>: result age`, one check `<id>: <check>` per line
  (`healthLines()`: FAIL ERROR, WARN WARN, INFO OK with `INFO:`, SKIP dropped,
  unknown ERROR), except `load` and `disk space`: those come from `hostStatus`
  with `checksHostStatus()`: disk used >= 95% WARN, >= 98% ERROR; 15-min load per
  CPU >= 1.5 WARN, >= 3 ERROR (`HOST_*` constants in `checks.php`). Mounts in
  `mayBeFull` are always OK.
  Check now (`POST /api/status/check`, MCP `status_check`) first POSTs
  `/refresh` on the host (`hostFreshRequest()`; answers 202, or 200 `{reason:
  "fresh"|"pending"}`), then re-reads `/health` until the new result is in, up
  to `HOST_FRESH_WAIT` (`hostFreshWait()`). A host without `/refresh` still works.

## MCP

- Any action in the app/frontend is backed by an API. Any API should be
  accessible as MCP. This should be the rule.
- Routes live in one table, `apiRoutes()` in `src/common/routes.php`
  (`index.php` routes through `apiRouteMatch`/`apiRouteRun`). Add an API =
  add a route with a `tool`, or `mcp => false` with a `reason`; `check.sh`
  fails otherwise (`tests/routes-test.php`, also fails on a `src/api/` file
  not in the table). Keep `routes.php` free of other requires: the test loads
  it alone.
- Tool input = the API's input. `argsIn` says where the endpoint reads it
  (`query` = `$_GET`, `body` = `readJsonBody()`, which returns
  `$GLOBALS['pdApiBody']` when set). `pathArgs` values are checked against
  their capture group in the route's `pattern` (else tool error 400 `<arg> is
  not valid.`), like the HTTP router would.
- `apiRouteRun($route, $vars, $viaMcp)` sets `$GLOBALS['pdApiCall']`
  (route + whether it came through `/mcp`) for shared code such as
  `requireBankingDevice()`.
- Connecting: add `<PD_PUBLIC_URL>/mcp` as a connector in claude.ai. Its login
  page (`src/oauth/authorize.php`) shows `./approve-device.sh <8 hex>`: run
  that on the laptop and the page goes on by itself. Do not approve a code you
  did not just see: whoever started that flow gets full power over the `.md`
  files. A forwarded `?request=` link or a sent code can trick you into
  approving someone else's flow; the page says "Only approve if you started this
  from claude.ai yourself, just now." (accepted, no cookie). Pending connectors
  (`source: oauth`) are never in the picker.
- The access token is the id of a device, so `checkAuthAndGetDevice()` is the
  only token check. There is no refresh token and no expiry. Never log tokens.
- Revoking: delete `/data/devices/device-<id>.json` on the server. The connector
  then gets 401 and has to be connected and approved again.
- `/data/oauth/`: requests live 1 hour, codes 10 minutes (stored under the
  sha256 of the code), clients 90 days. `oauthCleanup()` removes expired ones on
  authorize, register and token, and deletes the device of an expired request
  only if it is `source: oauth` and still `NOT_YET`. An approved device is left
  alone. `src/oauth/` is not in `apiRoutes()`: it is login, not an API.

## Unlocks (src/common/unlocks.php)

- Named, time-limited unlocks guard groups of MCP tools. Registry
  `unlockRegistry()`: `bank-mcp` ("Bank over MCP", 15 / 60 / 240 minutes,
  needs device flag `banking`). UI: `#/unlocks` view and a dashboard warning
  (with Lock now) while unlocked, logic in `src/frontend/unlocks-model.js`
  (cached by sw.js). Endpoints `src/api/unlocks-get.php`,
  `unlock.php`, `lock.php`; tests `tests/unlocks-test.php` + smoke.
- Data in `/data/unlocks/` (`PD_UNLOCK_DIR`): `<id>.json` state (also
  `unlockedByDevice`, name + id prefix), `unlocks.lock`, `log.jsonl` (unlock /
  lock / expired / unbanking / mcp-call / mcp-refused; the last two carry
  `tool`, `device` and `via: mcp|http`). Never in git. Writes atomic (tmp +
  rename) under the lock.
- Rules: unlocked only in the app, never over MCP. An OAuth device
  (`source: oauth`) cannot unlock or lock. The banking flag is given with
  `./approve-device.sh --banking <device>` (`--no-banking` removes it;
  `devices.php banking|unbanking` does the same; `banking: true` in the device
  file). Unbanking also locks every unlock that device opened
  (`unlockCloseOpenedBy()`, prints `Locked: <title>`). The guard
  (`unlockGuard()`) applies to `/mcp` calls and OAuth devices
  on `/api`: a tool opts in with `'unlock' => '<id>'` in its route's `tool`
  entry. Guarded tools stay in `tools/list`; their description starts with
  `Requires '<title>' to be unlocked. `.
- API (approved device): `GET /api/unlocks` -> `{unlocks: [{id, title,
  unlocked, unlockedUntil, unlockedBy, unlockedAt, durations}], now}` (MCP
  `unlocks_get`), `POST /api/unlock {id, minutes}`, `POST /api/lock {id}` (both
  `mcp => false`, return the state). Unknown id 404, bad input 400.
- Refusals (403): `<title> is locked. Unlock it in the Personal Dashboard app.`;
  OAuth device on unlock/lock: `Unlocks can only be changed in the Personal
  Dashboard app.`; no flag: `This device does not have banking. Approve it with
  ./approve-device.sh --banking <id8>.` (`devicePermissionRefusal()`: the
  caller's own 8-char id prefix; `<device>` if it has none). The footer shows
  `device <name> (<id8>)` for the same reason.

## Tests

- `./check.sh`: php -l, node --check, `tests/*-test.php`,
  `tests/*-test.js` (node, e.g. `todo-model-test.js`), `tests/smoke-test.sh` (via
  `tests/harness.sh`: real image, throwaway /data, local bare repo as
  "GitHub", pre-approved device `eeeeeeee-…`). Bash gotcha in tests: `[ ]`
  in `${var/pattern/…}` is a glob — use sed.
- `check.sh` is quiet: only failing commands' output (minus passing lines)
  and one summary line; `-v` / `PD_CHECK_VERBOSE=1` prints everything. New
  tests: run them via `run <label> <cmd>` in check.sh, print `ok <name>` /
  `FAIL <name>` + details per case (counted), exit non-zero on failure.

## Bank

- Layout: `bank/` (separate compose project `pd-bank`: chrome, proxy, Node
  worker, see `bank/docker-compose.yml`) and the PHP side: `src/common/bank.php`
  + `src/api/bank-*.php`. PHP talks to the worker at `PD_BANK_WORKER_URL`
  (`http://bank-worker-ctl:8080`, network `pd-bank-ctl`) with the bearer secret
  from `/secrets/bank-worker-secret` (`bankWorker()`, never throws on network
  errors: `code => null` = unreachable).
- Guard: every `/api/bank/*` endpoint starts with
  `requireBankingDevice(<action>)`, the one place of the access rule;
  refusals are audited as `denied` (device name + 8-char id prefix), 401s
  are not. Allowed: approved AND (flag
  `banking` and not OAuth, else the banking 403) OR (OAuth device, the route's
  tool tagged `bank-mcp`, bank-mcp unlocked; else 403 `Banking is only
  available in the Personal Dashboard app.` or the locked text). `unlockGuard`
  runs first. Calls by an OAuth device or through `/mcp` are audited with
  `via: mcp` (`$GLOBALS['pdBankVia']`).
- Bank over MCP (all `'unlock' => 'bank-mcp'`): `bank_status`,
  `bank_job_start` (login: BankID on the phone; typed password/code only in
  the app), `bank_job_get` (poll), `bank_accounts`, `bank_transactions`, `bank_fetches`, `bank_audit`,
  `bank_signout_all` (up to ~90 s, `set_time_limit(150)`; locks bank-mcp),
  `bank_efakturas`, `bank_invoice_subject`, `bank_invoice_pay_from` (moves no
  money: it only records which account pays), and (see Payments over MCP
  below) `bank_manual_invoice_create`,
  `bank_manual_invoice_edit`, `bank_manual_invoice_delete`, `bank_manual_pay`,
  `bank_efaktura_pay`.
  `job/<id>/input`, `screenshot/<c>`, `invoice/<c>/<id>/document`,
  `invoice/<c>/<id>/payment-clear` and `invoice/<c>/<id>/payment-paid` are `mcp => false` and refuse OAuth
  devices even when unlocked. Payments are not `bank_job_start` jobs:
  its enum has no `pay`, and `POST job` refuses action `pay` / `payManual`
  from an OAuth device or through `/mcp` (also the app device's own bearer
  there) with 403 `Payments are not started with bank_job_start: use
  bank_efaktura_pay or bank_manual_pay.` (audited `denied`), and refuses
  `params.origin` for every action (400 `params.origin cannot be set.`).
- Payments over MCP (each payment is approved in BankID, so the app asks for no
  approval of its own while banking is unlocked): `bank_manual_pay` /
  `bank_efaktura_pay` `{invoices: [1-20 ids]}` -> `{job}` (`POST
  mcp-pay/manual|efaktura`, `bankMcpPay()` in bank.php, tests
  `tests/bank-mcp-pay-test.php` + smoke; worker `test/pay-mcp.test.ts`, e2e).
  Only over MCP (`bankViaMcp()`: through `/mcp` or an OAuth device; the app
  device over HTTP gets 403, the app pays through `POST job` with its own
  approval). PHP reads each filed invoice (`bankEfakturaApiItem`) and
  refuses (`bankMcpPayPlan()`, before the worker is asked) one not found,
  of the other kind, not `payable` (its reason), paying from another bank
  than the rest, a manual one whose paying bank lacks feature
  `bankIdPerPayment` (403), and any payment or the total over the paying
  connection's `maxMcpPaymentNok` (config, default 10 000; `/connections`
  reports it), and the daily MCP total: payments started over MCP from that
  bank in the last 24 hours (markers with `origin: "mcp"`, paid or unknown;
  failed / cleared do not count; `bankMcpSpentOre()`, worker
  `invoices.ts` `mcpSpentOre()`) plus this batch at most `maxMcpDailyNok`
  (config, default 20 000; checked in PHP and again in `#payBatch`; paid
  invoices that `pull.sh` moved away no longer count); then `POST /jobs` `pay` / `payManual` with params
  `{invoices, origin: "mcp"}` (only PHP sets it; the worker's API and
  `submit()` take `origin` only as `"mcp"` and only on a pay job). The
  worker (`payOrigin()`, `#perform`, `#pay` / `#payEach` with `mcp`):
  refuses a `payManual` with origin mcp unless the implementation reports
  `bankIdPerPayment` and pays one by one (`readApproval` + `approveManual`;
  audit `pay refused`); `buildManualBatch` / `buildBatch` keep the kinds
  apart; the limits are capped by `maxMcpPaymentNok` per payment and per
  batch (`#payBatch`); the approve-payment question is NOT asked: audit
  `approved` with `approvedBy: "bankid (mcp)"` and a progress event
  `Started over MCP: no approval in the app. Check the amount and account in
  BankID before approving it there.`; the markers carry `origin: "mcp"`.
  Approved without BankID: a bank may approve
  a payment with no BankID step (trusted recipients, small amounts:
  Flekkefjord's first approve call answering ok, SpareBank 1's
  `NO_SIGNING_REQUIRED`, a bundle signed without one). The first approve
  call itself approves, so it cannot be undone: for an MCP job a payment
  that comes back paid with no `bankid-waiting` event while it was
  approved / signed (the job watches the events it passes on) is recorded
  paid as usual, audited `pay` `approved-without-bankid` (ids only), a
  progress line `approved by the bank without BankID: <sender> — check the
  bank`, and the job stops there (the rest not sent, no markers; it fails
  with that line and `k of n paid`). Everything else is unchanged: the
  exact compare before each signing, markers, the receipt read back, unknown
  outcomes locked, the duplicate question (`confirm-duplicate`) and a BankID
  password (Storebrand's signing) answered only in the app (`job/<id>/input`
  stays app only; over MCP the job waits for it). Feature
  `bankIdPerPayment`: the bank normally signs each manual payment with its
  own BankID whose text shows the payment, and Personal Dashboard checks that
  text exactly (amount, account to pay to) against the invoice before BankID
  starts: Flekkefjord (its dynlink check). The bank may still approve one
  without BankID: then the alarm and stop above apply.
  Storebrand: no (its signing needs the BankID password typed in the app),
  SpareBank 1: no (manual payments not built). eFakturas over MCP: any
  connection with feature `payments`; SpareBank 1 may approve an eFaktura to
  a pre-approved recipient without BankID (accepted by the owner).
  The referenceWord of `bankid-waiting` events reaches the MCP caller through
  `bank_job_get` (the owner needs it); input-needed data stays redacted. The
  tool descriptions say plainly that the payment is approved only in the
  BankID app and that the amount and account must be checked there.
  Manual invoices over MCP: `bank_manual_invoice_create` (`POST
  manual-invoice`), `bank_manual_invoice_edit` (`POST manual-invoice/<id>`,
  every field; the document optional, kept without one),
  `bank_manual_invoice_delete` (`POST manual-invoice/<id>/delete`): JSON
  `{sender {name, orgNo?}, creditAccount, kid | message, amount, dueDate,
  subject, document? {filename, contentType application/pdf|image/jpeg|
  image/png, base64} (none: "No document", below), removeDocument? (edit
  only; not with a document), saveAnyway?}` through `bankManualToolInput()` (the
  form's `bankManualValidate`; unknown keys refused; base64 strict, at most
  20 MB decoded, 413; the type by its bytes, and it must be the
  contentType, else 415), then the form's `bankManualCreate` / `Edit` /
  `Delete` and the same rules (duplicate 409 unless `saveAnyway`, editable
  states, `bankManualRequireNoPayment()`: not while a pay job holds it).
  Over MCP an edit cannot change `subject` (it decides the paying account;
  `bankManualEdit(..., keepSubject)`, 400 `The subject of a manual invoice
  ... is changed only in the Personal Dashboard app`), and `payFromAccount` is
  no input (unknown key, 400): both only in the app.
  Audited `manual-invoice` like the form, `via: mcp`, ids only. php.ini
  `post_max_size = 32M`, `memory_limit = 256M` (`src/Dockerfile`) for the
  base64 body. Note (security review): both are global, so every request,
  unauthenticated ones too, may now send 32 MB to the single-threaded
  `php -S` (the slow-upload risk is a bit larger; no new access), and a
  model can hardly send a 27 MB argument anyway: a smaller MCP-only limit
  (e.g. 5 MB) with the global values back at 24M/128M is the alternative if
  that matters. `bank_job_get` over MCP or for an OAuth device replaces the
  `data` of every `input-needed` event with `{redacted: true}`
  (`bankJobForMcp()`: the pay questions' token and signing text are for the
  app only); the app device sees them.
- Endpoints: `GET status` (`{workerUp, connections, savedAt}`; worker down =
  saved `/data/bank/state/connections.json`, states `unknown`, the saved
  state in `lastKnownState`, plus `savedAt` per connection), `POST job`,
  `GET job/<id>`, `POST job/<id>/input {value, kind}` (204; the value is forwarded and
  dropped, never logged/audited/in errors; only `input given (<kind>)` is
  audited), `POST signout-all` (locks `bank-mcp` first, worker call up to 90
  s, returns `{results}`), `GET audit`, `GET screenshot/<connection>`,
  `GET transactions?connection=&account=` (from `/data/bank/transactions/`,
  all files, newest fetch first by `fetchedAt` (else mtime); superseding: a
  row from an older file is dropped when a newer file covers its date
  (reservations settle or vanish; see Fetch all below), the rest deduped on (account, id),
  the newest copy kept; plus `fetches` = `[{from, to, fetchedAt, count}]`
  per file, empty fetches too), `GET fetches?connection=` (per account with
  files: `{fetches, coverage, historyComplete, lastFetchedAt, missing}`,
  plus `today`). File reading, superseding and the missing periods live in
  `bank.php` (`bankTransactionFiles()`, `bankMergedTransactions()`,
  `bankFetchSummary()`; only real files/dirs below `transactions/`, no
  symlinks; tests `tests/bank-fetches-test.php`).
  `GET accounts?connection=` (`accounts-read`, audited with counts only):
  `{connection, accounts: [{number, name, balance?, currency?, subject?,
  paysEfaktura?, configured, fetched}], fetchedAt, configuredUnknown?}` =
  the last accounts job's list (`fetched`; the worker saves a done accounts
  job's result, and the account list a sync read, as `accounts/<c>.json` `{connection, fetchedAt, accounts}`,
  tmp + rename, `store.ts` `saveAccounts()`), then configured accounts not in
  it (worker `/connections`; down -> skipped, `configuredUnknown: true`),
  then account numbers that only have transaction dirs (name null)
  (`bankSavedAccounts()`, `bankAccountList()`, real files only; tests
  `tests/bank-accounts-test.php`). Accounts are matched on
  `bankAccountKey()` (an account number, `bankIsAccountNumber()`: digit
  groups split by single dots or spaces, is its digits: `1234.56.78901` =
  `12345678901`; anything else only itself, lowercased; worker `accounts.ts`
  `isAccountNumber` / `accountKeyOf`, the same rule), so one account is one row
  whatever the spelling in the config, the saved list or the transaction
  directories; configured numbers are shown `NNNN.NN.NNNNN` for 11 digits
  (`bankFormatAccountNumber()`). `bankTransactionFiles()` reads every
  directory of the account (all spellings) and `GET fetches` gives one entry
  per account under that form; an account the config
  marks `ignore: true` is left out of all three (worker down: not known, so
  listed); name = the config's, else the bank's; a configured account's
  subject only from the config. No subject: the card shows a `no subject`
  tag (`bankAccountTag()`); it can be fetched but never pays. The card renders its account rows from
  it in every state (logged out, unknown, worker down; `bankAccountRows()`:
  a just-ended accounts job's result shows at once until it is reloaded),
  reloaded on entering the page and when an accounts, transactions or sync
  job ends; balances get a muted "Balances as of …" line. Not logged in:
  Fetch transactions, its period select and Fetch all are disabled ("Log in
  first"); the fetch status line and "Saved →" still work. The saved view
  reads files only (works signed out) and shows the account name from GET
  accounts.
  The Banking page fetches Last 30 days / Last 12 months / All history
  (from 2000-01-01; `bankFetchRange()`); the saved view shows the merged
  fetched periods (`bankCoverage()`) and "No transactions in the fetched
  periods." when a fetch found nothing.
  Worker down: 503 `Bank worker unreachable.`
- Accounts (worker `accounts.ts`, tests `test/accounts.test.ts`): each
  implementation's `accounts()` returns EVERY account the bank reports
  (deposit accounts and, where the bank lists them, credit cards) with the
  bank's own name, merged with the config by `mergeAccounts(bank, config)`
  (configured ones first in config order, then the bank's others in its
  order; every 11-digit number written `NNNN.NN.NNNNN`, whatever the config
  or the bank writes, so an account has one spelling and one transaction
  directory; matched on `accountKeyOf`; configured ones the bank did not
  list are not in it; pay paths keep the config's own text). The config only adds:
  `name` (overrides), `subject`, `paysEfaktura` (needs a subject), `ignore:
  true` (left out of the list, `transactions()` refuses it "Account … is
  ignored in the config.", not in Fetch all; takes no subject or
  paysEfaktura); only `number` is required, each number once per connection
  (config.ts). The transactions job (jobs.ts, every bank, before the
  implementation is asked; the account comes from the request, MCP too)
  refuses a param that is not an account number (`Bad parameter: account (an
  account number: digits, dots or spaces).`), one the config ignores, and one
  not in `sol.accounts()` now (`Account … is not in the bank's account
  list.`), and fetches and saves it under the list's spelling. The
  implementations check again: sparebank1 refuses a non-account-number and
  keeps no key or card id for an ignored account, Storebrand keeps no key
  for one, the fake bank answers 404 for an unknown one. Payments and the
  pay-from rule are unchanged: only configured accounts with a subject, never
  an ignored one (`allPayAccounts`, PHP `bankPayAccounts`). The contract is
  spelled out at `accounts()` in `types.ts`. The worker itself (sync plan,
  saved-detail reuse) reads only the directory of the list's spelling: history
  saved under another spelling is fetched once more under `NNNN.NN.NNNNN`
  (PHP shows both directories as one account).
- Fetch all = job action `sync` (no params, any given are dropped; worker
  `src/sync.ts`, tests `test/sync.test.ts`): the accounts are the bank's
  list (`sol.accounts()` first: configured ones in config order, then the
  bank's others, ignored ones left out; saved like an accounts job's result,
  balances too), then each configured, not ignored account it did not list
  (it fails as not found); a listed account whose number is not an account
  number is skipped (`skipped: true`, `note`: `Skipped: its number is not an
  account number. If this account is not needed, set "ignore": true for …
  in the bank config.`, audit `account-skipped`), and an account where every
  period failed gets `note` `Nothing fetched (…). If this account is not
  needed, set "ignore": true …`; neither fails the job (it fails only when
  every tried account fetched nothing, or nothing could be tried: `Fetch
  all found nothing to fetch: …`); a list that cannot be read: the configured ones
  (progress `The account list failed: … Fetching the configured
  accounts.`), "Not logged in." stops the sync. For each the plan from the periods already on disk (file names): all
  history from `HISTORY_FROM` 2000-01-01 if not fetched back that far, each
  gap, and always the settle window from `min(today, last covered day) -
  SETTLE_DAYS` (30) to today (a long pause refetches the 30 days before the
  last covered day too, where old reservations sit), merged, then cut at
  each 1 January and at the window start; chunks newest first (the settle
  window first). Each chunk is saved like a transactions job; progress
  events `<name> <number>: <from> – <to> (n of m)` (no name: the number) with `data {account, from,
  to, n, of}`. A failing chunk is recorded (progress `…: <from> – <to>
  failed: <msg>`, audit `sync` `period-failed`) and the account goes on with
  its next chunk. "Not logged in." (or the in-sync keepalive finding the
  session gone) stops the whole sync: job `failed` "Fetch all stopped: the
  bank session ended (…)", state logged-out. The job also fails when nothing
  at all was fetched, else `done` with `{accounts: [{account, periods,
  fetched, transactions, failed: [{from, to, error}], error?,
  detailsMissing?, skipped?, note?}]}` (detailsMissing: rows saved with `detailsMissing`,
  only when any). It calls
  `keepalive()` between chunks at the keepalive pace (recorded as the
  connection's keepalive); the tracker's queued keepalive is not audited
  `keepalive-stuck` while a sync or transactions job runs
  (`runner.runningAction()`). Superseding (`bankMergedTransactions()`): a
  file covers only `[max(from, its earliest row date), to]`, and a file
  without rows covers nothing, so a short or capped newer fetch never hides
  older rows. So rows saved under an old id scheme (SpareBank 1's per-fetch
  ids before the stable ones) are replaced by the next fetch of the same
  period, not kept beside the new ids (test case in
  `tests/bank-fetches-test.php`). `missing` in `GET fetches` is the gaps without the last 30
  days (`bankFetchMissing()` in PHP = `missing()` in `sync.ts`: keep them
  in step, same test cases). The card's Fetch all button (logged in,
  feature `transactions`) starts it; each account row shows
  `bankFetchStatus()` (Never fetched / History before … missing / Gaps: … /
  Up to date through …, fetched …) or "Fetching <period>…" while a running
  job is on it (`bankJobAccount()`), reloaded when an accounts,
  transactions or sync job ends and when a sync moves to the next account.
  Dates are UTC days; the bank's are Oslo days (a sync just after midnight
  Oslo misses that day's rows until the next sync).
- eFaktura saving = job action `efaktura` (feature `eFaktura`; worker
  `jobs.ts` `#efaktura`, `efaktura-sites.ts`, `invoices.ts`; tests
  `test/efaktura*.test.ts`, `test/invoices.test.ts`). State model: the
  bank's eFaktura list is its UNPAID list (each bank's `eFakturas()` keeps
  only entries whose status is Unpaid/New, any case, or missing:
  `isUnpaidStatus`) -> saved to the inbox -> filed `NOT-PAID - ...` -> paid
  only by our own payment (metadata `paidBy: "personal-dashboard"`, set by the
  pay job (see Paying eFakturas); the bank's status word or an invoice leaving
  the list never makes it paid, nothing is written then) -> renamed without
  the prefix -> moved to the laptop by `pull.sh` and deleted on the server.
  `eFakturas()` lists,
  then each invoice not yet saved by ANY connection (the same eInvoice id
  is listed by every bank with the agreement: inbox
  `invoices/inbox/*/<id>/metadata.json`, each real `inbox/<c>/` with a valid
  connection name, or filed: a walk of `invoices/**/metadata.json` matched
  on eInvoiceId only, not the inbox, no dot entries or symlinks, stopping
  at the match; `savedInvoice(dir, id)` gives where, kind and the saving
  connection; connection + eInvoiceId live only in metadata.json, no index
  file; kind `none` is retried only by the bank that saved it, so an id
  never gets two inbox folders: `needsSaving`) is
  opened with `openEFaktura(id)` (the hotel tab, downloads watched from the
  start), captured by host (`pdfDownload`: the download; `htmlPrint`: CDP
  `Page.printToPDF`, which works in our headful bank-chrome; `multiDoc`
  (edok.ec.evry.com, fake `/hotel-multi/`): the page printed as
  document 1 "Faktura side" (link hrefs dropped first, also in same-origin
  frames, and frames it cannot reach removed: a printed PDF keeps links, and
  these carry the token); then the edok hotel's documents: its section links have
  `href=""` and a script opens a popup, so `visDokument.pdf?index=0,1,…`
  beside the invoice page is fetched in the page (same host, no redirect, no
  click or popup) until an answer is not a 200 `application/pdf` with
  `%PDF-` (or the document/byte cap or deadline), each a `pdf` document titled
  by its Content-Disposition file name (`dispositionName()`: no extension,
  `_` as space, token parts cut), unless that name is generic
  (`genericDocName`: dokument, document, file, faktura, invoice, pdf, ...
  maybe with a number, or only a number) or the same for several documents
  (`seriesTitles`): then the i-th `href=""` link's text in page order, else
  the name, else `Dokument <n>`; when that gives documents the other links are not
  followed; else each link on the hotel's host (deduped, never `href=""`,
  the page itself, external, mailto/javascript, or action-like:
  `looksLikeAction()` denies actions, not document titles: whole-word
  verbs in the text (`Bekreft`, `Betal`, `Si opp`, `Endre`, `Send`, `Logg
  ut`, ...; "Forsikringsbekreftelse" or "Abonnementsvilkår" are kept), whole
  tokens in the decoded path/query (`/unsubscribe`, `action=delete`;
  `type=ENDRINGSBEKREFTELSE` is kept) and any action/cmd/op/do/method/mode
  parameter that is not a viewing one; `.pdf` links and level two get only
  the hard core (pay, approve, delete, unsubscribe, confirm, cancel, log
  out); token parts cut out first; skipped links are counted, logged as a
  number with the host, and noted `Some links were skipped as possible
  actions.`) fetched in the page with its cookies, no redirect followed: a
  PDF saved as is, an HTML page (or a redirect) in a guarded tab of its own
  (an HTML page printed, plus only the `.pdf` links of that page, one level;
  the tab dropped if it lands off the hotel host, and closed when its time
  runs out), at most 20 documents and 60 MB, none started past a deadline
  25 s before the invoice's limit (partial: note `Not every linked document
  could be saved.`); titles are link texts without the token parts of the
  hotel URL or the link's own URL;
  else `none`: screenshot + HTML with a fixed note). Every hotel first: a
  download or the tab's own main-frame answer being a PDF (content type or
  `%PDF-` magic, max 30 MB; Chrome's inline viewer prints blank; a tab that
  shows a PDF whose answer was missed is fetched again in the page) is kind
  `pdf`. Pinning: everything after that is tied to the site of the hotel
  URL the bank handed over (`tab.url`), never the tab's current URL:
  `allowedUrl()` = http(s), same site (multiDoc: same host), never a bank
  host (`BANK_HOSTS`: storebrand.no, sdc.eu, sdc.dk, bankid.no,
  esign-stoe.cloud, sparebank1.no, flekkefjordsparebank.no, idp.edb.com, nettbank.edb.com,
  bankidp.evry.com (not all of evry.com: an invoice hotel is there); a new real bank's hosts must be added there); the
  hotel tab and our document tabs get a route (`guard`) that aborts each new
  request to a bank host and each new page load off the site. A route does
  not see redirect hops: a 302 to the bank inside a document tab's goto is
  loaded once (one GET with the bank's cookies) and then dropped by the
  landing check (same host for multiDoc, same site for pagePdf), nothing
  done on it. A hotel tab that is not on the site (checked after its first
  page loads) is not acted on (on a bank host nothing is stored: note `The
  site sent us to the bank, so nothing was saved.`). Then, for an HTML page (not multiDoc), before
  printing or the `none` fallback: a PDF inside a JSON answer (Compello's
  pdf.js viewer, whose "Last ned" is a FileSaver `<button>`; `JsonPdfs`: the
  hotel tab's and our document tabs' answers on the pinned site, never a bank
  host, `json`/`text/plain`, 2xx, max 30 MB, read one at a time; base64 runs
  starting `JVBERi0` (also URL-safe, JSON escapes) that decode to `%PDF-` ...
  `%%EOF`, the largest kept; looked at after the page settled, again after
  `pagePdf`; the JSON and its URL never logged or stored), else (`pagePdf`): an embedded PDF
  (embed/iframe/object src, or a PDF.js `file=`, same site = same last two
  host labels, fetched with the page's cookies), else a download link: only
  `<a href>` (never a button or form control) with `download`, text `Last
  ned` / `Download`, a text that is just `PDF` (`Vis PDF`, `Åpne PDF`, ...),
  or a `.pdf` href; an http(s) href on the site is
  fetched (a GET), only a `blob:` href of the site is clicked (download or
  PDF answer taken); at most 3 tries, never action-like links; Compello,
  Addoro (Angular: `SLOW_LINK_HOSTS` wait up to 20 s for the
  link). Popups of the hotel tab (opener = the hotel tab or one of its
  popups) are closed with the hotel tab; never the bank tab, a page on a
  bank host, or any other tab (noVNC tabs, a fresh bank page); our document
  tabs close themselves. A real hotel whose only download control is a
  `<button>` is not used (its JSON PDF, else print or `none`). Before any print,
  snapshot or screenshot the page gets up to 10 s to go network-idle
  (script-rendered hotels). Saved to the inbox as the folder
  `invoices/inbox/<c>/<id>/` (documents, then `metadata.json`, all written
  into a hidden tmp folder `.<id>.tmp/` renamed as a whole; a `none` copy's
  folder is replaced whole, keeping the other banks' `banks.<c>` entries of
  the copy it replaces, inbox or filed; under PHP's `invoices/.filing.lock`:
  `withFilingLock` holds it through a `flock(1)` child), and its tab closed.
  Files in an invoice folder: one document = `faktura.pdf` (kind pdf or
  html-print; html-snapshot: `faktura.mhtml` + `faktura.png`; none:
  `faktura.png` + `faktura.html`); several = `01 <title>.pdf`, `02
  <title>.pdf`, ... (`docFileName`: title through `safeText`, max 60
  characters; `DOC_FILE_RE`) listed in metadata.json `documents: [{file,
  title, kind: pdf|html-print}]` (host + titles only, never URLs). The hotel URL's
  token is never stored: Chrome's error page (refused host, failed load) is
  not kept at all (no HTML, picture or print; note `The site did not
  load.`), and the URL's parts are cut out of a stored HTML or MHTML. eInvoiceId must match
  `^[A-Za-z0-9_-]{1,64}$`. One failing invoice does not stop the rest; "Not
  logged in." does. Open + capture of one invoice has a time limit
  (`INVOICE_TIMEOUT_MS` 120 s, each page call 20 s): past it the invoice
  fails "Timed out saving the invoice.", its tab is closed (also one that
  opens late) and the job goes on. An inbox metadata.json that cannot be
  parsed counts as saved (kind `corrupt`): skipped, reported (`attention`),
  never overwritten (a filed one cannot be tied to its invoice: PHP lists it). Progress `<sender>: saved (<kind>) n of m`, each efaktura
  progress event with `data.counts` {found, toSave, saved,
  savedWithoutDocument, failed, savedBefore, statusUpdated}; result and
  audit (`efaktura` `summary`) carry counts, never KID/amounts. Per-bank
  listing: metadata `banks: {<c>: {seenAt, changedAt?, status, sender{name,
  orgNo}, amount, currency, dueDate, kid, creditAccount, documentType}}`
  (`BankListing`, `bankListing()`); the inbox folder's `<c>` = metadata
  `connection` = the bank that saved it ("the first bank"), whose entry
  `invoiceMeta` writes at save; the top-level fields stay the first bank's.
  For an invoice already saved (by any bank; inbox or filed, not corrupt)
  the job's bank gets its entry written when it is missing or any field
  differs (`seenAt` kept, `changedAt` set), and only the first bank's
  listing refreshes the top-level `status` + `statusAt` (the bank gave a
  different one) (`listingChanged` before the lock, then `recordListing`
  under `withFilingLock`, tmp + rename; documents untouched; never
  `paidBy`), count `statusUpdated` (progress `<sender>: status updated` /
  `<sender>: bank data updated`); this never makes it paid. Metadata from
  before `banks` gets `banks.<c>` the first time each bank lists it. Invoices that
  vanish from the bank's list are left as they are. Fetch all runs
  it after the transactions (`result.efaktura`, or `{error}` without failing
  the sync). Downloads: Playwright has Chrome save them into its artifacts
  dir, which over CDP must be visible to the worker too: the `downloads`
  tmpfs volume at `/downloads` in both bank-chrome and bank-worker
  (`connectOverCDP({artifactsDir: /downloads/<c>})`, `noexec,nosuid,nodev`,
  emptied at connect and after each invoice, each file deleted once read,
  read by path without following symlinks). `GET /connections` lists each connection's
  configured `accounts` `{number, name?, subject?, paysEfaktura, ignore?}` (optional
  config `name`, `subject`, `paysEfaktura`, `ignore`).
- eFaktura filing (PHP, `bank.php` `bankEfaktura*()`, tests
  `tests/bank-efaktura-test.php` + smoke): one list for every bank. `GET
  efakturas[?connection=<c>]` (MCP `bank_efakturas`, `connection` optional)
  -> `{connection (null = all), invoices, attention, filedNow, rulesProblem,
  payLimits: {<c>: {canPay, maxPaymentNok, maxBatchNok, maxBatch}}}` (one
  per connection of the worker's `/connections`, `bankWorkerConnections()`,
  one call; `{}` when it is unreachable), newest due first; without a
  connection every saved invoice, with one only those that bank listed
  (`bankEfakturaListedBy`: it saved it, or it has an entry in metadata
  `banks`); a bad connection -> 400; audit `efakturas-read` without a
  connection when all. Collecting (`bankEfakturaCollect($base, $rules)`)
  walks the inbox of every connection (`bankEfakturaInboxAll`: each real
  `inbox/<c>/` with a valid name; an id in two inbox dirs is filed from
  neither: attention `Saved twice (also <rel>): check it by hand.` per
  copy) and the filed copies by eInvoiceId only, whatever connection saved
  them (the same id filed twice, by one bank or two: attention `Filed
  twice`); old-layout inbox files of every connection. Each invoice = its
  metadata (also `paidAt` and `payment`, the pay
  job's marker) + `banks` (`bankEfakturaBanks`: metadata `banks`, the
  saving bank's entry first, made from the top-level fields (seenAt =
  savedAt) when missing) + `bankMismatch` (`bankEfakturaMismatch`:
  `[{field, values: {<c>: value}}]` where the banks disagree on amount (in
  øre), currency, dueDate, kid or creditAccount (digits); status, sender
  and document type ignored; the same rule as the worker's
  `listingMismatch`, same test cases) + `payable` / `notPayableReason` (see Paying eFakturas), `filed`, `folder` (category folder |
  null), `documents` (saved exts, best first: pdf, png, html, mhtml; a
  multi-document invoice: `pdf` = its first), `documentList` (`[{index,
  title, kind}]` of a multi-document invoice, else `[]`; no paths),
  `payFrom {connection, number, name, chosen}` | null and `payFromProblem`
  (`No subject yet` / `Bank worker unreachable` / R4's texts below):
  `bankEfakturaPayFrom($payAccounts, $subject, $chosen)`, the worker's
  `payFromAccount` rule and texts (same test cases) over every
  connection's configured accounts (`bankPayAccounts($conns)`: worker
  `/connections`, config order, `{connection, number, name, subject,
  paysEfaktura}`): candidates = accounts with the invoice's subject; (a)
  metadata `payFromAccount {connection, number}` (the owner's choice) ->
  that account while still a candidate (`chosen: true`), else `The chosen
  account is no longer set up for <subject>: choose again` (never another
  account); (b) one `paysEfaktura` candidate -> it, two or more -> `<n>
  accounts pay <subject> eFakturas (paysEfaktura): fix the bank config`;
  (c) none flagged -> the first; none -> `No account for <subject> in any
  bank`. Plus `payFromOptions [{connection, number, name, default}]`
  (`bankEfakturaPayFromOptions`: every candidate; default = the pick
  without a choice, none when two are flagged). `bankEfakturaApiItem($base,
  $item, $conns)`. `POST invoice/<c>/<id>/pay-from {account: {connection,
  number} | null}` -> `{invoice}` (MCP `bank_invoice_pay_from`, bank-mcp;
  `<c>` = the invoice's connection; null = back to the default):
  `bankEfakturaSetPayFrom` under the filing lock writes or removes metadata
  `payFromAccount` (metadata only, the folder stays), only for a filed
  invoice (inbox: 409 `Pick a subject first.`), not paid (409), no
  unresolved marker (409), the account a candidate (400; matched by its
  text or digits, stored as the config writes it, since the worker
  compares the text; worker down 503). Audit `invoice-pay-from`
  (eInvoiceId, `payFromConnection`; never account numbers). A new subject
  (pick or rule) drops `payFromAccount` (`bankEfakturaMove`); a filed
  kind-none copy replaced by the inbox copy keeps its choice with its
  subject, and its other banks' `banks.<c>` entries (the new copy's own win). Listing files on the way (under `invoices/.filing.lock`): an inbox
  invoice whose sender has a rule moves (its folder, one rename) to
  `invoices/[<folder>/]<subject>/<yyyy>/<NAME>/` (`<folder>` = the rule's
  Folder, e.g. `kredittkort`; yyyy from dueDate, none: savedAt's year),
  `subjectBy: rule`. NAME (`bankEfakturaName`) = `[NOT-PAID - ]<dueDate> -
  <amount> kr - <sender>`: dueDate `YYYY-MM-DD` or `no-due-date`; amount
  Norwegian (`bankEfakturaAmountText`: thousands split by a space, decimal
  comma, `,00` dropped: `303,16`, `2 412`; negative keeps `-`; unknown `?`);
  sender = the bank's name as is (case, spaces, æøå kept) through
  `bankEfakturaSafeText` (whitespace collapsed, `/ \ : * ? " < > |` and
  control characters as `-`, trimmed, max 80 characters, no leading dot;
  empty: `Unknown sender`). A clash with something else in that dir gets `
  (2)`, ` (3)` (`bankEfakturaFreeName`; `bankEfakturaNameIs` accepts them,
  so no rename loop). E.g. `privat/2026/NOT-PAID - 2026-12-20 - 1 234,50 kr -
  Fake Strøm AS/{faktura.pdf, metadata.json}`.
  `NOT-PAID - ` while not paid: `bankEfakturaPaid()` = metadata `paidBy` is
  `personal-dashboard` (our own payment; the bank's status, kept raw, never
  counts); the list carries `paid` and `statusAt`. Listing also renames
  (`bankEfakturaRename`, same all-or-nothing move) every filed invoice
  whose folder name is not the one its metadata gives
  (`bankEfakturaInPlace`: paid state changed), or whose category folder is
  not its sender's rule's Folder (rule changed or removed; read from the
  local checkout, no fetch; rules unreadable = nothing moved); a failed
  rename leaves it and goes to `attention`; audit `renamed`. Filed copies
  are found by reading each `metadata.json` (`bankEfakturaFiledAll`, a
  generator: a lookup stops at its match); no index or log file is kept in
  `invoices/` (only `.filing.lock`). Old-layout leftovers (a `.json` per
  invoice from before) are never read as invoices: each is listed once
  under `attention` with problem `old layout: delete and fetch again` (no
  migration); a filed metadata.json that cannot be read is listed too
  (eInvoiceId null).
  Rules: `bank/efaktura-rules.md` in the data repo (`| Sender org no | Sender
  name | Subject | Folder |`, Folder optional (`a-z0-9-`, not a subject or
  `inbox`; 3-column files work), tolerant parse; org no first, else the name
  as written there (`bankEfakturaCleanName`: one line, no `|`, whitespace
  collapsed) any case), read fresh (a git fetch) only when an inbox invoice
  needs a rule (a file with a table but no readable rule is logged). A picked subject keeps the filed copy's folder.
  `POST invoice/<c>/<id>/subject {subject, remember?}` -> `{invoice, changed,
  remembered, rememberError}`: moves it (`subjectBy: picked`, never changed by
  a rule); `remember` adds/replaces the sender's row (commit `eFaktura rule:
  <sender> → <subject>`; a replaced row keeps its Folder cell, a new row gets
  an empty one; a failed remember keeps the move). A filed kind-`none`
  copy is replaced by a new inbox copy (keeps a picked subject); a filed good
  copy plus an inbox copy, unreadable or mismatched metadata, an inbox copy
  whose kind needs a document that is missing (`bankEfakturaIncomplete`: never
  filed, never replaces a filed copy; a pick moves the filed copy), or a failed
  move -> `attention` `[{eInvoiceId, file, problem}]`, nothing moved. Moves are
  renames in the data dir: the folder as one rename, then metadata.json
  rewritten in it (tmp + rename), undone on failure; a replaced `none` copy
  is set aside as a dot folder and deleted after.
  `GET invoice/<c>/<id>/document[?format=pdf|png|html|mhtml][&doc=<n>]` (doc:
  the n-th listed document of a multi-document invoice, `0`-`99`, names checked
  against `NN <title>.pdf`; else `faktura.<ext>`) streams it
  inline (`nosniff`, `no-store`; html/mhtml with a CSP `sandbox;
  default-src 'none'`). Only real files/dirs (no symlinks). Audit
  `efakturas-read`, `invoice-document`, `invoice-subject` with ids and counts,
  never amounts or KID.
- Paying eFakturas = job action `pay` (feature `payments`; worker `jobs.ts`
  `#pay`, or `#payEach` for a bank that approves one eFaktura at a time
  (below), rules in `payments.ts`, `invoices.ts` `filedForPayment`,
  `markSigning`/`markPaid`/`markFailed`/`unresolvedPayments`;
  tests `test/pay.test.ts`, `test/payments.test.ts`). Params
  `{invoices: [eInvoiceId]}`, one job on the paying connection (the
  pay-from account's bank). Order, fixed: (1) each filed
  metadata.json, found by eInvoiceId whatever connection saved it
  (`filedForPayment(dir, id)`; filed twice -> `filed twice: check it by
  hand`, never one picked), read under the filing lock and `buildBatch()`:
  1-20 invoices, none twice, filed (subject), no `paidBy`, its document
  there (pdf / html-print `faktura.pdf`, or every listed `NN <title>.pdf`;
  not also in any bank's inbox), the banks agree (`listingMismatch(meta)`
  over metadata `banks`, the saving bank's entry made from the top-level
  fields when missing, as PHP: amount in øre, currency, dueDate, kid and
  creditAccount as digits; status, sender and document type ignored; else
  `The banks disagree on <fields>: check the invoice in each bank`),
  pay-from account (`payFromAccount`, same rule and texts as PHP, over
  every connection's accounts in config order, `allPayAccounts`, runner
  option `allConnections`: candidates = accounts with the subject; (a)
  metadata `payFromAccount {connection, number}` (the owner's choice) ->
  that account while still a candidate, else `The chosen account is no
  longer set up for <subject>: choose again` (never another account); (b)
  exactly one `paysEfaktura` candidate -> it, two or more -> `<n> accounts
  pay <subject> eFakturas (paysEfaktura): fix the bank config`; (c) none
  flagged -> the first; none -> `No account for <subject> in any bank`),
  that account in this job's connection (else `pays from <c2>, not <c>`),
  NOK, amount > 0 in whole øre, due date, KID, 11-digit
  `creditAccount`, each at most config `maxPaymentNok` (default 50 000) and
  the sum at most `maxBatchNok` (100 000); any problem refuses the whole
  batch (`Payment refused: ...`) before the bank is touched. Payment date =
  due date, today (Oslo) when due today or overdue (no weekend logic).
  (2) `registerPayments()`; the bank's duplicate warning asks the owner
  (input kind `confirm-duplicate`, data `{token, item, earlier}`; only `yes:<token>`
  resends). (3) `openSigning()` -> the raw signing text; the job parses it
  itself (`parseSigningText`: blocks Fra konto / Dato / Beløp / Til konto /
  KID / Egen tekst / Betalingstype) and `compareSigning()` must match
  exactly (counts; per payment from account, date, amount, to account, KID;
  no unknown text or extra lines like fees; the implementation's own reading
  must agree): else stop, cancel the signing page, nothing ticked. (4) the
  owner approves in the app: input kind `approve-payment`, data `{token,
  expected (PaymentItem + dueDate), signing (lines), matches, sumNok, text
  (the raw signing text), secondsLeft}`; only
  `approve:<token>` (a fresh random token per question) counts; anything
  else, the 2-minute timeout, or later than 200 s after the page opened
  stops. (5) the payment marker on each invoice (metadata.json `payment`,
  `invoices.ts` `PaymentMarker`, under the lock): `{state: "signing", connection,
  bundleId, startedAt, jobId, fromAccount, toAccount, amount, kid,
  paymentDate}`; from here the outcome may be "paid", so `buildBatch`
  refuses the invoice ("A payment of this invoice was started <time> and
  its result is unknown: check the bank (outgoing payments) before paying
  again.") until it is resolved; a marker write that fails rolls the
  ones already written back to `failed`/`NOT_SIGNED` and stops. Marker
  `connection` = the paying bank (the job's connection), which may
  differ from the invoice's `connection` (the bank that saved it); the
  marker functions find the invoice by id only and refuse an id filed
  twice. (6)
  `sign()` (re-checks the text is unchanged, ticks accept, BankID with the
  password via ask, consent); a failure before its first tick is a
  `SigningNotStartedError` -> markers `failed`/`NOT_SIGNED` at once, no
  receipt. (7) otherwise `paymentReceipt()`, read once also when `sign()`
  failed: each item matched to its payment (to account, KID, amount, from
  account exact; payment date from the expected day up to 7 days later,
  the bank's next banking day; never earlier): COMPLETED -> `paidBy:
  "personal-dashboard"`, `paidAt`, marker state `completed` (+ `status`,
  `resolvedAt`); a final rejection word (FAILED, REJECTED,
  CANCELLED/CANCELED, DECLINED, DELETED, any case) without success, and
  only when `sign()` did not report the signing done -> state `failed`
  (payable again); anything else (WAITING_FOR_SIGNING, unknown words) the
  marker stays and the job fails with what to check and where to settle it
  (the app's "Not paid — release so it can be paid again" / "It was paid —
  mark as paid" on the invoice). PHP then drops
  `NOT-PAID - ` of the paid ones. Unresolved markers paid from the
  connection (`unresolvedPayments(dir, c)`: marker `connection`, else, for
  markers from before, the invoice's `connection`) get their bundle's
  receipt read (read-only) at the start of every pay and efaktura job of
  that connection (`#resolveMarkers`; audit `marker-resolved`); another
  bank's jobs never read it. State
  `cleared` (+ `clearedAt`, `clearedBy`) = the owner checked the bank and
  cleared an unknown one by hand (PHP `payment-clear`, below; also
  `clearedFrom`): payable again. State `completed` with `resolvedBy:
  "owner"` = the owner saw in the bank that it was paid (PHP
  `payment-paid`, below).
  Receipt dates: receipt-v2's `executionResult.paymentDate` is `DD-MM-YYYY`
  in the real bank (`18-12-2026`); `receiptDate()` (storebrand-sdc.ts) takes
  that, `DD.MM.YYYY`, `YYYY-MM-DD` and ISO date-times (with a zone: the Oslo
  day), anything else null (no match -> unknown). The from account is
  `from.bankAccountNumber.accountNumber` when it is 11 digits itself (the
  4-digit `clearingNumber` is not prepended), else clearing + account; a
  different account than the registered one stays unknown.
  The duplicate question says what the metadata knows (no signing on
  record / an earlier try stopped before signing / the receipt's rejection word;
  otherwise "result unknown: check the bank before answering"; data `earlier`). The bank gets the account to pay to as digits;
  a config pay-from account that is not 11 digits refuses the batch.
  Weekend/holiday due dates: if the bank shows a moved date in the signing
  text, the compare stops (safe); in the receipt up to +7 days matches.
  Registered but unsigned payments are reported, never
  deleted. The pay job never calls keepalive and the
  queued keepalive waits for it (sessions.ts skips the stuck audit while
  `pay` runs). Approve answers are not secrets (not redacted, recording not
  paused) and implementations cannot ask those kinds. Audit action `pay`:
  `batch`, `registered` (amount, accounts, KID, date), `signing-verified` /
  `signing-mismatch` (fields), `duplicate-confirmed/-declined`, `approved` /
  `cancelled`, `signing-started`, `signed`, `sign-failed`, `receipt` (status +
  outcome per item), `marker-resolved`,
  `receipt-failed`.
  One at a time (`#payEach`, tests `test/pay-each.test.ts`; kind manual for
  payManual at a bank with `registerManualPayments` + `readApproval` +
  `approveManual`, Flekkefjord: every payment registered first (`#register`,
  shared with `#pay`), then the steps below on the registered payments,
  `approveManual` instead of `approveEFaktura`, markers with `message`,
  approval data `bankIdEach: true` (the app's note: a BankID request for each),
  stop texts add the registered-but-unsigned count; tests
  `test/flekkefjord-pay.test.ts`): a bank whose
  implementation has `readApproval` and `approveEFaktura` (sparebank1)
  is paid one invoice per approval with the same rules: (1) the batch as
  above (`#payBatch`, shared with `#pay`); (2) `readApproval()` of every
  invoice: the bank's own data for it as one signing line, parsed by the
  job and compared exactly (`compareSigning`; the implementation's
  reading must agree): any difference stops, nothing sent; (3) one
  `approve-payment` question for the whole batch (same data, plus
  `oneByOne: true`, which makes the app's approval panel say that SpareBank 1
  approves them one at a time, maybe with a BankID request each, and that
  this approval is the only confirmation where the bank asks for none
  (`efApproval` `oneByOneNote`); `secondsLeft` = the 2-minute input timeout; no signing
  window: each invoice is checked again); (4) per invoice, in order:
  `readApproval()` again and the same compare (a difference stops before
  that invoice is sent), its marker (`bundleId` `<jobId>-<n>`, one per
  invoice; a failed write stops), `approveEFaktura()` (its own BankID with
  the code word as `bankid-waiting` when the bank asks; the duplicate
  question as above), then `paymentReceipt()` of that invoice (also after
  a failure): paid -> the next; `SigningNotStartedError` -> marker
  `failed`/`NOT_SIGNED` (payable again), no receipt; a rejection -> failed;
  else unknown (locked as above). Anything but paid stops the rest (no
  marker, "N not started"); those paid stay paid; the job fails with `<why>.
  <k> of <n> paid.`. Result `bundleIds` (one per invoice). Audit as above
  (`batch` with `oneByOne`, `signing-mismatch` with `eInvoiceId`, per
  invoice `signing-started`/`signed`/`sign-failed`/`receipt`, `stopped`).
  The fake bank has the whole flow (create-v4,
  bundles/create-v2, initsign, `/sign` with `#signingText`, fake BankID,
  receipt-v2) and test switches `/test/duplicate`, `/test/tamper`,
  `/test/fail-receipt?on=1|error`, `/test/receipt-status?status=WAITING_FOR_SIGNING|REJECTED|PROCESSING`,
  `/test/fail-after-start` (signed, but
  the way back says `result=error`); `FAKEBANK_SIGN_APPROVE_SECONDS` (2),
  `FAKEBANK_SIGN_TIMEOUT_SECONDS` (260).
  The approve-payment data also carries `text` (the bank's signing text as
  read) and `secondsLeft` (the 200 s window or the 2-minute input timeout,
  whichever ends first, when asked); the worker's `/connections` gives each
  connection's `maxPaymentNok` / `maxBatchNok` / `maxMcpPaymentNok` /
  `maxMcpDailyNok` (config, else the defaults 50 000 / 100 000 / 10 000 /
  20 000).
  PHP side (`bank.php` `bankPay*`, `bankEfakturaPayable()`, tests in
  `tests/bank-efaktura-test.php` + smoke): `POST job` with action `pay`
  only from an approved app device with banking, never OAuth or `/mcp`
  (above); params `{invoices: [1-20 different eInvoiceIds]}`, nothing else
  passed on; audit `job-request` with the ids. `GET efakturas` marks each
  invoice `payable` (bool) + `notPayableReason` by the worker's
  `buildBatch` rules in the same order (filed with a subject, no `paidBy`,
  no unresolved marker (`bankPaymentUnresolved`: state not
  failed/cleared), not filed twice (`Filed twice: check it by hand.`;
  `filedTwice` set by collect, else `bankEfakturaFiledTwice`), not also in
  any bank's inbox, its document (`bankEfakturaHasPayDocument`
  = `filedForPayment`), the banks agree (`bankMismatch` empty, else `The
  banks disagree on <fields>: check the invoice in each bank.`), `payFrom`
  (else its problem), the pay-from connection has feature `payments` (else
  `<c> cannot pay eFakturas from Personal Dashboard yet.`), with 11 digits,
  NOK, amount > 0 in whole øre and at most that connection's
  `maxPaymentNok`, due date, KID digits, an 11-digit `creditAccount`);
  `bankEfakturaPayable($item, $invoice, $limitsByConn, $inInbox)`; worker
  down = not payable (`Bank worker unreachable.`); `payLimits {<c>:
  {canPay (feature payments), maxPaymentNok, maxBatchNok, maxBatch: 20}}`
  (a pay job goes to `payFrom.connection`). The worker checks it all again: PHP only decides what
  the app offers. `POST job/<id>/input` reads the pending question first:
  for approve-payment / confirm-duplicate it audits the answering device,
  outcome `approved` / `cancelled` (`payment approved by <device>`) or
  `duplicate-confirmed` / `-declined`, "yes" only when the value is that
  question's `approve:<token>` / `yes:<token>` (compared in PHP, never
  audited); other kinds stay `input given (<kind>)`; when PHP could not
  read the pending question: `answered (question unknown)` (never a later
  question). Every answer carries `kind` (the question it answers; the app
  sends it): missing -> 400, another question pending -> 409 `This job is
  not waiting for that input.` in PHP, and the worker's `provideInput`
  checks it again (409), so an `approve:<token>` never reaches BankID as
  the password and a stale Cancel never answers another question. `POST
  invoice/<c>/<id>/payment-clear {confirm: "<eInvoiceId>"}` -> `{invoice}`
  (app only, `mcp => false`): the owner checked the bank and the invoice
  was NOT paid: marker -> `cleared` (`clearedFrom`, `clearedAt`,
  `clearedBy` = device label) under the filing lock
  (`bankEfakturaPaymentClear`), only an unresolved marker (not failed,
  cleared or completed) of an unpaid filed invoice, and only when the job
  in the marker's `jobId` is not queued/running (worker asked; it cannot
  say -> 503); then it must have settled (`bankPaymentReleaseWait`): a job
  that ended by a worker restart, a lost browser or a sign-out abandon may
  have left the tab in BankID, so the marker's `startedAt` must be at least
  15 min old (`BANK_PAY_SETTLE_SECONDS`) and its `receiptCheckedAt` (the
  worker's `markChecked`: every successful receipt read that leaves it
  unknown, in the pay job and `#resolveMarkers`; a failed or refused read
  writes nothing) later than both that
  time and the job's end (its last event; unknown job: settle time only),
  else 409 `Wait: ... Run Fetch eFaktura (it checks open payments), then
  check the bank's outgoing payments.`; the marker must still be the one
  checked (bundleId + startedAt, else 409). Audit `payment-clear` (ids, bundleId, device; no
  amounts), under the paying bank (the marker's `connection`, else the
  invoice's; payment-paid too). The job check is `bankPaymentJobEnded()` (shared with
  payment-paid). `POST invoice/<c>/<id>/payment-paid {confirm:
  "<eInvoiceId>"}` -> `{invoice}` (app only, `mcp => false`, OAuth
  refused): the counterpart: the owner checked the bank and the invoice
  WAS paid. Same preconditions (unpaid filed invoice, unresolved marker:
  not failed/cleared/completed, else 409 `This invoice is already marked
  paid.` / `This payment is already completed.` / `... no payment with an
  unknown result.`; the marker's job not queued/running, 409; worker
  cannot say, 503; marker unchanged, 409) but no settle wait (marking paid
  never enables a second payment). Under the filing lock
  (`bankEfakturaPaymentPaid`): `paidBy: "personal-dashboard"`, `paidAt` (now),
  marker `state: completed`, `markedPaidFrom`, `resolvedBy: "owner"`,
  `resolvedAt`, `resolvedByDevice` (device label); the next list renames it
  (NOT-PAID dropped). Audit `payment-marked-paid` (ids, bundleId, device;
  refusals too).
- Manual invoices (paper, email, EHF): entered in the
  app's form, filed like eFakturas, paid by job `payManual`. Metadata `kind:
  "manual"`, id `m-<12 base32>`, no `connection`, `sender {name, orgNo}`,
  `amount`, `dueDate`, `kid` | `message` (exactly one), `creditAccount` (11
  digits), `subject` (`subjectBy: picked`), `createdAt/ByDevice`
  (`editedAt/ByDevice`); one document `faktura.pdf|jpg|png` (type by magic
  bytes, max 20 MB; php.ini limits in `src/Dockerfile`) or none ("No
  document", e.g. an account transfer: metadata
  `noDocument: true`, the folder holds only `metadata.json`; filing, names,
  rename and `pull.sh` as usual; `bankManualNoDocument()`). Per-invoice URLs use
  the reserved segment `manual` (`invoice/manual/<id>/document|pay-from|
  payment-*`; the worker's config refuses a connection named `manual`). PHP
  (`bank.php` `bankManual*`, tests `tests/bank-manual-test.php` + smoke):
  `POST invoice/manual` (multipart: `fields` JSON {senderName, senderOrgNo,
  creditAccount, kid, message, amount, dueDate, subject, allowDuplicate},
  `document` optional: without it "No document") -> `{invoice}`; `POST
  invoice/manual/<id>` (edit, document optional: without it the document, or
  having none, is kept; a new one drops `noDocument`; `fields.removeDocument:
  true` removes it, `noDocument` set; both together 400; on create 400) /
  `DELETE` (removes the folder); these multipart form endpoints
  are `mcp => false` app only, OAuth refused (over MCP: the JSON tools in
  Payments over MCP above), audited `manual-invoice` (created/edited/deleted/
  duplicate-warned/invalid, ids only). Validation (`bankManualValidate`, the
  app's `efManualErrors` the same): sender name, org no 9 digits, account
  mod 11 (`bankAccountCheckOk`), KID 2-25 digits mod 10 or mod 11
  (`bankKidCheckOk`) xor message (max 140), amount > 0 in øre, due date,
  subject; 400 with `details.errors`. A filed invoice (either kind, paid or
  not) with the same account, amount and KID/message -> 409
  `details.duplicates` unless `allowDuplicate` ("Save anyway"). Filed at once
  under the filing lock (a hidden tmp folder moved with `bankEfakturaMove`;
  the sender rule's Folder from the local rules); edit = the same move (all
  or nothing) plus the new document (it cannot be stored: the move is undone,
  500); edit/delete only while unpaid and with no `payment` marker or a
  `failed`/`cleared` one (payable again; else 409), and not while a pay or
  payManual job holds the id (worker `GET /active-payments`, queued/running
  pay jobs with their ids; 409; the worker cannot say: 503). The subject
  endpoint refuses `manual` (409: Edit in the app) and pay-from refuses it
  over MCP (403); MCP changes a manual invoice only through
  `bank_manual_invoice_edit` / `_delete`. List items: `kind` (`efaktura` |
  `manual`), manual ones `connection: null`, `message`, `editable`,
  `noDocument`,
  `firstToAccount` (no paid filed invoice to that account: the "First
  payment to this account from Personal Dashboard" note in the review and the
  approval; it sees only paid invoices still on the server, not those pull.sh
  moved to the laptop). Payable (`bankManualPayable`, = the worker's
  `buildManualBatch`): filed, unpaid, no unresolved marker, not filed twice,
  its document unless `noDocument` (a manual one whose file is gone without
  the flag is still refused; eFakturas always need theirs), pay-from whose bank has feature `manualPayments`
  (`payLimits.canPayManual`), limits, due date, KID check digit or a message
  (feature `manualPaymentsMessage`, `canPayMessage`), account mod 11.
  `POST job` `payManual` is app only like `pay` (over MCP: `bank_manual_pay`). Worker: `#pay` with kind
  manual (same order and safety; `registerManualPayments`), `pay` refuses
  `kind: manual` and `payManual` anything else; `filedForPayment` takes
  `faktura.pdf|jpg|png` (`buildManualBatch` accepts none when metadata
  `noDocument` is true); a message payment compares `Melding:` in the
  signing text (a KID payment must show none, a message payment no KID;
  whitespace runs collapsed), the receipt by its message (`ReceiptItem.message`);
  markers and audit `registered` carry `message`; batch audit `kind:
  manual`. Both pay jobs snapshot each invoice's payment fields when the batch
  is built (`invoices.ts` `paidFields`: kind, subject, payFromAccount,
  currency, amount, dueDate, kid, message, creditAccount) and `markSigning`
  refuses an invoice whose fields changed since (an edit while the job ran):
  the markers roll back, nothing is signed. Fake bank: both features (and,
  TEST ONLY, `bankIdPerPayment` with `readApproval` / `approveManual` for the
  connections in `PD_BANK_FAKEBANK_BANKID_EACH`, set only by
  `test/docker-compose.test.yml` for fakebank2: one bundle and one fake
  BankID per manual payment, `/sign/bankid-text` checked first by
  `bankIdTextProblem()`, no password; isolation-test checks the production
  worker has no such variable), create-v4 without `externalReferences`
  (giroData kid or message), `Melding:` line, receipt `advisText`. Storebrand:
  `registerManualPayments` (create-v4 without `externalReferences`, KID only)
  but NOT the feature until a recorded session confirms the body and
  signing text (then one line in `features`). Flekkefjord: both features, one
  BankID signing per payment (`#payEach` kind manual; its bank entry below). App: "New manual invoice" on
  the view (header "Invoices"), the form (camera on a phone via the file
  picker; the document optional; an edit of one with a document has "Remove
  the document (No document)"; disabled in demo mode), the row's document
  state "No document" (`efDocState`, no Open button), a kind badge and filter All kinds /
  eFaktura / Manual, Edit / Delete on manual rows, one kind per payment
  (`One kind per payment: pay the eFaktura selection first.`; `efSelection`
  -> `kind`, `action`).
- Demo mode (switch next to "Audit log →", localStorage `bankDemo` = `1`,
  a DEMO badge in the header on the bank views): masks at render time only
  (`demoDigits`/`demoText`/`demoScrub` in bank-model.js): account numbers
  and formatted amounts digit by digit (■), transaction texts all but
  spaces, job/error/audit texts via `demoScrub` (known account numbers,
  account-shaped numbers, 5+ digit runs, decimals); the screenshot is
  replaced by a note. Real values must not reach the DOM (also titles, aria,
  `data-*`: the fetch line keeps its account in a JS property).
- eFaktura view `#/bank/efaktura` (view `bankef`, header "Invoices": manual invoices too; one view for every bank;
  the old `#/bank/efaktura/<c>` is `location.replace`d to it; link
  "eFaktura →" on each bank card; logic in bank-model.js `ef*`, tests in
  `tests/bank-model-test.js`): the invoices of `GET efakturas` (no
  connection: all banks), newest due first, filters All / Needs subject /
  Unpaid (`efFilter`; unpaid = the list's `paid` false, else status not
  Processed/Paid/Deleted) plus a bank select "Pays from <c> (n)"
  (`efBankFilter`, by `payFrom.connection`; `ef.bank`, default `all`).
  Each row uses its own `connection` (the bank that saved it) for its
  document, subject, pay-from and payment-clear/-paid URLs, and shows the
  banks that list it (`efBanksText`: `In: storebrand, sparebank1`, saving
  bank first) and, as a warning, where they disagree (`efMismatchText`:
  `Banks disagree: amount 1 234,50 kr (storebrand) / 1 300 kr
  (sparebank1)`). A Paid / Not
  paid badge (`efPaidBadge`, the bank's word as its title), due date red when overdue, orange within 7
  days (`efDueState`, local day), document state (`efDocState`: PDF /
  Printed / Snapshot / No handler / Not saved / Attention), subject select +
  "Remember for this sender" (POST subject at once; ticking it with a
  subject set remembers that one; `rememberError` shown), "Pays from: <c> ·
  <name> <number>" (+ ` (chosen)`) or `payFromProblem` (`efPaysFromText`),
  and a "Pay from" select (`payFromOptions`, `efPayFromOptionText`: `<c> ·
  <name> <number>` + ` — default`; "Default (…)" first = POST `pay-from`
  `{account: null}`, else `{account: {connection, number}}`, at once, the
  answer's invoice replaces the row; a chosen account no longer set up
  (`efPayFromLost`) shows a disabled, selected "Chosen account no longer set
  up — choose again" first, so Default is a change), disabled while paid, with an
  unresolved payment or in demo mode. The top row has one Fetch eFaktura
  button per connection with feature `eFaktura` (`Fetch eFaktura (<c>)`
  when more than one), the banks' states and one job line per connection
  (`bank-job-<c>`). The job line of an efaktura job (and
  the eFaktura step of Fetch all, prefixed `eFaktura: `) comes from
  `efJobProgress` (`data.counts`): "Saving in progress: 9 found, 2 of 7
  saved (1 without a document), 2 saved before" while running, "Done: …,
  0 failed" after (`, 3 updated`: `counts.statusUpdated`, a status or
  another bank's listing of a known invoice changed), the latest
  per-invoice message muted under it.
  "Fetch eFaktura" (job `efaktura`) on
  the view and the card (logged in + feature `eFaktura`); the list reloads
  when an efaktura, sync or pay job of any bank ends (jobs are polled on both
  `bank` and `bankef`). Documents open in a viewer under the invoice
  (`efOpenOptions`): PDF/PNG fetched with the bearer into a blob URL (typed
  by us, never the server's type) with "Open in new tab"; the saved HTML
  ONLY in `<iframe sandbox="">` via `srcdoc` with a CSP meta (`efSrcdoc`),
  never a blob or same-origin window (it would run with the app's origin
  and could read the device token); MHTML not offered. A multi-document
  invoice lists each document (title + Open, `?doc=<index>`); the row shows
  `Folder: <folder>` when filed in a category folder. Demo mode masks
  amounts, KID and account numbers (sender names stay) and replaces the
  viewer with "Document hidden in demo mode" (nothing fetched).
  Paying (bank-model.js `ef*Pay*`, `efSelectState`, `efSelection`,
  `efApproval`, ...): a checkbox on each unpaid row, enabled only when
  `payable` (else disabled, `notPayableReason` as its title), its pay-from
  bank `canPay` (`payLimits[payFrom.connection]`, else `This bank cannot
  pay from Personal Dashboard.`) and, one bank per payment, it pays from the
  bank of what is already selected (else `One bank per payment: pay the
  <c> selection first.`); a selected row is always drawn ticked and can
  be unticked (its pay-from may have moved to another bank); a sticky bar "Pay N invoices — total X kr" +
  "Pays from <c>" (`efSelection` -> `connection`; two banks -> `One bank
  per payment.`, not ok; at most that bank's `maxBatch`, the sum at most its
  `maxBatchNok`) opens the review "Pay N invoices from <c>" (each: sender,
  amount, due -> payment date (`efPaymentDate`, the worker's rule with the
  Oslo day `efOsloDay`), from `<c> · <name> <number>`, to account, KID)
  with "Register and verify" (starts `pay` on `selection.connection`; that
  bank logged in, no job of it running) and Cancel. The job line
  (`efPayProgress`): Registering n of m / opening the signing page / Waiting
  for your approval / Signing with BankID / Reading the receipt. The
  approve-payment question shows a panel in the job line (`efApproval`):
  each expected payment next to the bank's line for it (paired by value),
  ✓/✗ (the worker's `matches` and the pairing), lines the bank added,
  the raw signing text in a `<pre>`, a countdown (`efCountdown`: the
  question's `secondsLeft` from its time and from when the page saw it,
  whichever ends first), "Approve and sign with BankID" (sends
  `approve:<token>`; enabled only when every row matches and time is
  left) and Cancel (`cancel`); then the usual BankID panel and password
  field. confirm-duplicate: the item, what we know of earlier payments
  (`efEarlierText`), "Pay anyway" (`yes:<token>`) / "Don't pay" (`no`).
  The token stays in JS (never in the DOM). When the job ends the list
  reloads (paid ones lose NOT-PAID); the receipt per invoice
  (`efPayResultLines`) under the job line. A row with an unresolved marker
  shows "Payment result unknown — check the bank" (`efPaymentState`) and,
  under "I've checked the bank:", two buttons (`EF_RESOLVE_KINDS`,
  `efResolveAction`, `efResolvePrompt`): "Not paid — release so it can be
  paid again" (`payment-clear`) and "It was paid — mark as paid"
  (`payment-paid`; the list reloads, so it is renamed). Each opens the same
  confirmation: type the last 4 characters of the invoice's id
  (`efReleaseCode`, or the whole id).
  Demo mode: amounts, accounts and KIDs masked in the bar, the
  review, the pay-from texts and options and the mismatch warning (dates
  stay); the approval panel shows only "Payment approval hidden in demo
  mode; turn demo mode off to approve" (and Cancel), the duplicate question
  only its own note (and Don't pay), and
  releasing or marking paid needs demo mode off. `demoScrub` also masks whole kroner before
  "kr".
- Chrome or the CDP link lost (worker `main.ts` drop()): the running job
  ends `interrupted` (audited), the state becomes `unknown`, keepalive
  tracking stops (audited `session-lost`), and the worker reconnects every
  5 s. Features stay the last known ones. The interrupted job is not
  retried.
- Re-tracking (worker `sessions.ts`): tracked sessions (deadline,
  bankSessionId) are saved to `worker-state/sessions.json` in the bank data
  dir on every change. After a worker restart (that file) or a Chrome
  reconnect (in memory), each session that was tracked gets an internal
  `status` job as soon as its browser is connected. Logged in: tracking
  resumes with the ORIGINAL 4 h deadline (a restart never extends it; past
  it, the max-session logout runs) and a keepalive is sent at once, audited
  `session` `session-resumed`. Logged out, or the check failing with "Not
  logged in.": state logged-out, audited `session-not-resumed` (reason
  `logged-out`). Other failures are retried on the next ticks, 3 tries,
  then `session-not-resumed` (reason `check-failed`). Connections that were
  not tracked get no check.
- Worker memory: Playwright keeps every Request/Response/Route it has
  reported to a listener while the context lives (up to 10000 of each,
  ~20 KB apiece), which filled the 256 MB heap after ~2.5 h of storebrand
  keepalive reloads. `capPlaywrightObjects()` (browser.ts, called at start
  in main.ts) lowers that to 1000 through Playwright's internal
  `setMaxDispatchersForTest`; `test/browser.test.ts` fails if a
  playwright-core upgrade breaks it. The worker logs `bank-worker: memory
  heap U/L MB (P%), rss R MB` at start and every 30 min (` - high` from 75%).
- Retention (worker `prune.ts`, at start and daily, debug on or off):
  `traffic/worker-*` 90 days, `debug/` 3 days, finished job files 30 days.
- bank-chrome has a managed policy (`chrome/policies/pd.json`: no password
  manager, no address/card autofill).
- Audit: `/data/bank/audit/app-YYYY-MM.jsonl` (PHP, `bankAudit()`) and
  `worker-YYYY-MM.jsonl` (worker), merged by `bankAuditRead()`. `bank-mcp`
  unlock events (`unlockLog()`) are mirrored there. Never in git.
- Tests: bank checks in `tests/smoke-test.sh` (`# --- bank ---`) against the
  mock worker `/worker/*` in `tests/mock-http/index.php` (secret
  `test-worker-secret`, mounted by `harness.sh`); worker unit tests via
  `bank/test.sh`; `bank/test/isolation-test.sh` and `bank/test/e2e-test.sh`
  build and run the stack (Docker, minutes each: the e2e waits out a 150 s
  keepalive), so `check.sh` runs them only with `PD_BANK_TESTS=1`
  (`PD_BANK_TESTS=1 ./check.sh`). No real data in tests: fake names,
  `1234.56.7890x` accounts, made-up amounts.
- Dependencies (`bank/DEPENDENCIES.json`): playwright-core, the two image
  digests, chromium (and the seccomp profile). Service `bank` (endpoint
  `bank-deps`, `file` = `/bank-deps.json`, mounted read-only into the web and
  checker containers) turns each `updated` date into a check `bank-dep-<name>`:
  OK up to 30 days, WARN 31-60, ERROR after. To update: bump the version where
  it is pinned (`worker/package.json` + `npm ci` lockfile, the `FROM` digests,
  `ARG CHROMIUM_VERSION` in `chrome/Dockerfile`), put the same version and
  today's date in `updated`, run `bank/test.sh` (`worker/test/deps.test.ts`
  fails when the manifest and the pins differ) and the e2e test.
- Scripts in `bank/`: `dev-up.sh [--fake|--down]` (laptop: whole stack on
  throwaway dirs in git-ignored `bank/.dev/`, local app on :8182, a
  pre-approved banking device, prints URL, device id and how to set it; noVNC
  at chrome's `pd-bank-browser` IP; `--explore/--blocked/--allow/--bank` below), `deploy-bank.sh [--force] [--fake] [-v]` (quiet: one line + the containers' state, the build log only on failure; after
  `app/deploy.sh`; refuses while a connection is logged in or has a job
  running, checks the three networks exist and are internal, then `compose up
  -d --build`), `vnc-tunnel.sh` (ssh tunnel to chrome's noVNC, open
  `http://localhost:6080/vnc.html`), `pull.sh [dir]` (MOVES the paid filed
  invoices to `~/bank-invoices/`: asks the app over
  ssh (`docker exec ... php /app/bin/bank-pull.php list`: the filed folders
  that are paid, `bankEfakturaPaid` and no `NOT-PAID - ` prefix, as
  `<fingerprint>\t<path below invoices/>`; fingerprint = sha256 over each
  file's name, size and sha256), rsyncs exactly those folders keeping
  `[<category>/]<subject>/<yyyy>/<NAME>/` (nothing on the laptop deleted),
  checks each with an `rsync --checksum` dry run that must list nothing,
  then sends the verified lines to `bank-pull.php done` (stdin), which under
  the filing lock deletes each folder that is still paid with the same
  fingerprint (paths checked: `[<folder>/]<subject>/<yyyy>/<name>`, real
  dirs, never the inbox) and the year/subject/category dirs it leaves empty;
  audit `efaktura-pull` with counts. Unpaid ones and the inbox never move;
  no log is kept: a pulled invoice is paid, so it is not in the bank's
  unpaid list and never fetched again). The user runs `deploy-bank.sh`,
  `vnc-tunnel.sh` and `pull.sh` (they ssh to the server); agents never do.
- Fake bank in production (to try Bank over MCP without a real bank, made-up
  data only): `bank/deploy-bank.sh --fake` (also with `--force`). Adds
  `bank/docker-compose.fake.yml`: service `fakebank` (same hardening as the
  test one, alias `fakebank.test`, no published ports, so not reachable from
  the LAN; the server itself can reach its bridge IP) and `PD_PROXY_PRIVATE_OK_HOSTS=fakebank.test` on
  bank-proxy. Its BankID wait approves itself after
  `FAKEBANK_AUTO_APPROVE_SECONDS=5`; password `fake-password-123` and one-time
  code `fake-code-482913` are typed in the app. If missing, the script writes
  `data/bank/config.json` (only `fakebank`, accounts `1234.56.78901` privat and
  `1234.56.78902` firma) and `secrets/bank/fnr-fakebank` (`01010112345`, 600);
  existing files are never overwritten. So `--fake` over an existing real
  `data/bank/config.json` starts the fake bank but adds no `fakebank`
  connection: move the real config aside first. Take it down: put the real
  `config.json` in place, then `deploy-bank.sh` without `--fake` (removes
  fakebank; says so first if the running stack has it). The test-only proxy
  env stays out of `docker-compose.yml`.
- Proxy allowlist = `bank/allowlist/bankid.txt` (BankID) +
  `bank/allowlist/efaktura.txt` (eFaktura hotels; per sender, not per bank)
  + each connection's own hosts. Shared hosts never go in a bank's list;
  after an explore `--allow`, move BankID/eFaktura hosts to these files.
- Explore mode (laptop only, to see what a real bank does before writing its
  implementation): `bank/dev-up.sh --explore <name>` uses the one connection
  in `bank/explore/<name>.json` (`implementation: explore`, `startUrl`,
  `allowlist`; `storebrand.json` so far), `debug: true`, and adds
  `bank/docker-compose.explore.yml` (`PD_BANK_EXPLORE=1` on bank-worker; never
  in `docker-compose.yml` or `deploy-bank.sh`). It asks for the fødselsnummer
  (`read -rs`, empty = no redaction) and writes `.dev/secrets/bank/fnr-<id>`
  (600) before compose up. Log in in the app opens `startUrl`; log in
  by hand in noVNC (same tab: other tabs are not recorded). `--blocked`: hosts
  the proxy refused (counts, newest first, from `traffic/proxy-*.jsonl`).
  `--allow <host>...`: hostname or `*.domain`, two labels or more, no IP or
  port, lowercased, no duplicates; rewrites `config.json` in place and
  restarts bank-worker. Recordings: `.dev/data/bank/traffic` and `debug`
  (no request bodies; cookie/authorization values, the fnr, every JWT and
  any token/secret/password-named field, header or query value redacted).
  They still hold names, accounts and transactions: copy shapes (hosts,
  paths, field names) into plans and tests, never values.
  `--down` or a new start first copies non-empty `traffic` and `debug` to
  `bank/.recordings/<time>/` (git-ignored, 700; `PD_BANK_RECORDINGS`
  overrides, for the test), then removes `.dev/` (fnr file, Chrome profile;
  the profile's own cache and session files can hold URLs with the fnr).
  If the copy fails, `.dev/` is left in place. Test: `bank/test/explore-dev-test.sh` (`PD_BANK_TESTS=1` in
  `check.sh`; refuses while a dev stack is up; the only place that sets
  `PD_BANK_EXPLORE_ALLOW_HTTP_FOR_TESTS=1`, for an http `startUrl` to the fake
  bank).
- A real implementation on the laptop: `bank/dev-up.sh --bank <name>[,<name>...]` (several: one config with all, the same fnr for each; for cross-bank tests) is
  `--explore` (fnr prompt, `debug: true`, recordings kept by `--down`)
  without the explore override, for the one connection in
  `bank/local/<name>.json` (git-ignored but its `README.md`: real account
  numbers; `PD_BANK_LOCAL` overrides, for the test); an `explore` file is
  refused. Every connection's capture (production too) redacts the fnr
  (from `fnr-<id>`, all its forms), every JWT and token-named value, and
  Cookie/Set-Cookie/Authorization header values; request bodies are kept
  (explore drops them). Test: `bank/test/bank-dev-test.sh`
  (`PD_BANK_TESTS=1`).
- An implementation may set `keepaliveSeconds` and `maxSessionMinutes`; a
  connection's config value overrides them, defaults 240 s and 240 min.
- `storebrand` (`bank/worker/src/banks/storebrand.ts`, mapping in
  `storebrand-sdc.ts`): drives the
  real netbank pages and reads the JSON the web app loads; transactions are
  replayed from the account page's own request (in memory only), 401 ->
  `accesstoken/renew` + one retry. Keepalive = a page refresh of `/nb/netbank`
  every 150 s (dismisses "Bli på denne siden" first; the page logs out after
  300 s without input, so leave `keepaliveSeconds` out of a storebrand
  connection, or keep it at 150 or less: `config.example.json`'s 240 is too
  slow). Logs `storebrand:` lines (login, `session lived N min (cause)`,
  `keepalive reload, lastInteraction age Xs -> Ys` (after near 0 = the
  refresh resets the page's idle timer), renew / renew failed / extend /
  logout / 401 / idle dialog; never values). eFaktura: the approval page's own
  `list-v2` answer is the list; opening replays `view-v2` (GET, list-v2's
  headers, 401 -> renew) and opens the hotel URL in a new tab (`openHotelUrl`);
  the URL holds a token, never logged. Payments (feature `payments`; pure
  bodies/parsers in `storebrand-sdc.ts`, tests `test/storebrand-pay.test.ts`,
  `test/storebrand-sdc.test.ts`): `create-v4` per item (in-page, the page's
  NEOS headers: list-v2's, else its newest NEOS request's; 401 -> renew; body
  exactly as recorded, `accountCombinedKey` from `accounts/list` by the
  configured number, missing -> refused before anything is sent; duplicate
  400 EB00999/KSOP665E -> the job's hook, only yes resends with
  `acceptDuplicate: true`), `bundles/create-v2` of the operations verbatim,
  `auth.sdc.dk/initsign` (answer not recorded: the one https
  `auth.sdc.dk/sign` URL in it, else "initsign answer not understood"), the
  bank tab to the sign page, `div#signingText`. `sign()` = `signPayment()`
  on a port: the bank tab's main-frame URLs since the sign page opened are
  kept; `SigningNotStartedError` only before the tick and only when that
  history never went past the sign page (else a plain Error); then
  `#acceptCheckbox`, `#startSigningBtn`, BankID (the national-id field if
  shown: "National ID number / What is your ID number? / 11 digits / Next"
  on `idp.esign-stoe.cloud`; `nationalIdField()` looks in every frame on a
  BankID host (https, `*.esign-stoe.cloud`, `bankid.no`, `*.bankid.no`) for
  a visible, enabled text/tel/number input by the login's ids (`#nnin`,
  `userId`), its label (ID number, fødselsnummer, personnummer, national
  id) or its placeholder (11 digits/siffer); `fillNationalId()` types
  `fnr()` (11 digits checked; a field holding another number is left and
  fails) and clicks `#nnin-next-button` or Next/Neste, else Enter; a plain
  Error, never NotStarted, and the number is never in an error),
  app -> `bankid-waiting`, password in the csfe frame via ask, consent
  `#consent-yes` + terms only on `idp.esign-stoe.cloud`), until
  `signing-receipt?result=` (also from the history). `cancelSigning()`: the
  sign page's `cancelForm`, any other flow page -> `/nb/netbank`.
  `receipt-v2` GET. isLoggedIn/keepalive never reload while the tab is on a
  signing host. Verify on the laptop with `bank/dev-up.sh --bank
  storebrand`.
- `sparebank1` (SpareBank 1 Sør-Norge; `bank/worker/src/banks/sparebank1.ts`,
  pure parts in `sparebank1-api.ts`, tests `test/sparebank1.test.ts`).
  Features `transactions`, `keepalive`, `eFaktura`, `payments` (one eFaktura
  per approval, below; tests `test/sparebank1-pay.test.ts`). One host, `www.sparebank1.no`, cookie session;
  allowlist `www.sparebank1.no`, `cdn.sparebank1.no`, `sign.sparebank1.no`
  (the approval's signing). Login: the direct
  BankID login URL -> app.bankid.no (`fillNationalId()`, shared with
  storebrand in `banks/bankid.ts`) -> the code word from BankID's
  `POST /oidc/v1/fallback` answer (`backchannel.userChallenge.value`, else
  `p#consumption_device_challenge_value`) as `bankid-waiting`
  `referenceWord` -> velg-avtale (a choice still showing after 20 s fails)
  -> `/{bank}/nettbank-privat/oversikt` within 3 min; declined in the app,
  a BankID error page or back on the start page fail at once. API calls
  are in-page GETs (`redirect: 'manual'`) with
  `application/vnd.sparebank1.v{N}+json` and `X-CSRFToken` from
  `SB1.config.server.xcsrftoken`; a redirect, 401/403 or a non-JSON 200 =
  "Not logged in.". isLoggedIn: `GET efaktura/agreement` from a netbank
  page, else a load of the overview (never away from BankID). Keepalive = a
  reload of the overview every 300 s (bank: idle logout 900 s); max session
  60 min (bank: 3600 s). Logout = `sesjon/loggut`, then the same probe must
  not answer logged in. Accounts: every account of
  `accounts?includePensionAccounts=true` (v5; `name`, else `description`;
  its `key` kept per account digits) and every card of `credit/accounts`
  (v4, card `number`, name `product.name` else `Credit card`, balance
  `{integer, fraction}`; its `id` kept for the card API), merged with the
  config; a card list that cannot be read leaves the cards out (logged)
  unless a configured account is then missing (then the job fails). Transactions (tests
  `test/sparebank1-transactions.test.ts`), paced at most one API call per
  250 ms, and a keepalive reload inside a fetch once the last page load is
  a keepalive interval old. Deposit account: `transactions/classified?
  fromDate&toDate&accountKey` (v1) per window of at most 3 calendar months
  (`monthWindows`). The bank's `transaction.id` is new on every fetch
  (reference §4.1.1), so each row gets our stable id (`toDepositRows`,
  `depositBaseId`): booked `sb1-` + 20 hex of sha256(account digits,
  `nonUniqueId` or '', Oslo day, amount, `description`), a reservation
  (`bookingStatus` PENDING or the bank's id `"0"`; a BOOKED row stays booked
  whatever `canShowDetails` says; `reservation: true`) `pending-` + the same
  without nonUniqueId. Twins (rows alike in all of that) get `-2`, `-3`, ...
  numbered over the whole fetch after the windows are merged (per base id the
  window holding most of them, so a row a window gives a few days before its
  start counts once), ordered by their steady fields (all but the bank's
  per-fetch `id`, `detailsUrl`, `classificationInput`, `source`), so they
  keep their numbers between fetches. Known limits: twins alike in every
  steady field too may swap numbers, and so their reused details; the id
  changes when `nonUniqueId` flips (null <-> set) or the bank rewrites the
  description: period superseding keeps that from making duplicates, and
  the details are fetched again. Rows deduped on it (a row in two windows),
  kept inside [from, to] by date (the Oslo day of the epoch-ms `date`),
  amount and `accountCurrency`, text `cleanedDescription`. The mapper also
  takes flat items (the plain `transactions?accountKey` list has the same
  fields unwrapped and the same unstable ids since 2024, so it is not
  called). Details for every transaction (owner's rule): each row with a
  usable bank id gets `transactions/{bank id of this fetch}/details/classified`
  (v1) unless `canShowDetails` is false (a reservation only when it is
  true; a booked row with it false gets none and is not marked missing): the fields the list row lacks (bookedDate, postingDate, valueDate,
  archiveReference, exchangeRate, ...) go under `raw.details`,
  `archiveReference` also on the row (Transaction field), the list row
  stays as it is. Details already saved for that stable id (the account's files
  overlapping the period, newest first: `store.ts` `savedTransactions()`;
  the factory gets `dataDir`) are reused, not fetched; a failing detail call
  leaves the row without them, `detailsMissing: true` (fetched again next
  time; the sync result counts `detailsMissing` per account); 3 failures in
  a row stop the detail calls for that fetch; "Not logged in." fails it.
  Credit card: `credit/accounts/{id}/transactions?fromDate&toDate&orderBy=TRANSACTION_DATE`
  (v3) per 2 calendar months, newest first; date `transactionDate`, amount
  `postedAmount` (the signed one), no detail calls; `links.first`'s
  `startDate` (the card's oldest data) is remembered and windows ending
  before it are not asked for, so Fetch all's history from `HISTORY_FROM`
  costs one call per card (card row ids are stable across sessions: kept
  as the bank gives them). `transactions/authorizations` is read when the
  period reaches yesterday or later: items in a guessed shape (id, a day,
  an `{integer, fraction}` amount) become reservations with id
  `authorization-<id>`, other items are logged as a count and left out
  (the shape was never seen). Logs counts only (`sparebank1: N
  transactions, details fetched F, reused R, missing M`).
  eFaktura: `efaktura/invoice?documentType=...` (v2, every status) ->
  status NEW only; opening = `efaktura/invoice-url/{id}?consentToFetchAcrossBanks=false`
  (v1) -> `{url}` in a new tab (`openHotelUrl`; never logged).
  Payments (reference § 6.1; the pay job's `#payEach`, see Paying
  eFakturas): an eFaktura is approved (accepted), never entered as a
  payment, one at a time. `readApproval()` = `efaktura/invoice/{id}` (v2)
  plus the eFaktura page's account list (`accounts?includeNokAccounts=...`,
  v5): one signing line `approvalLine()` (from account = ours when listed
  with `isPaymentFromEnabled` and not blocked, else empty; date = the bank's
  due date, today when due today/earlier or `shouldUseTodayAsDueDate`;
  amount, to account, KID, issuer, document type; extra lines (a mismatch)
  for status not NEW, a document type outside the list's, an
  `updatedPaymentDetails`) and its text (`approvalText`, read back by
  `parseSigningText`). `approveEFaktura()`: on `/efaktura/endre/{id}`
  the same read again, its text must equal the checked one (else, and for
  any failure before the call, `SigningNotStartedError`); then
  `initiateApproval?abortOnDuplicatePayment=true` (v2, body as the page's
  mapper: `{paymentSource{type: DEBIT_ACCOUNT, accountNumber}, amount
  "1234.50", dueDate only when after today, webClientSigningOptions
  {redirectUrl: .../efaktura/signering-fullfort} only when
  isSigningRequiredOnApproval}`); a 4xx = refused (`SigningNotStartedError`)
  only when the invoice, read back 5 times about 1 s apart, is still NEW
  without `updatedPaymentDetails` every time, else (or unreadable) a plain
  Error: unknown, locked (`errors[].code` `duplicate.payment`: the same read-back, then the
  owner is asked, yes resends with `false`); `NO_SIGNING_REQUIRED` = approved by that call (no BankID;
  many invoices say `isSigningRequiredOnApproval` false); `SIGNING_REQUIRED`
  -> `webClientSigningData.signingUrl` (must be https `sign.sparebank1.no`)
  (the netbank page's `@pm-betaling/SIGN_EFAKTURA*` sessionStorage keys
  removed first, so the page cannot confirm a stale approval; if that fails:
  `SigningNotStartedError`, since SIGNING_REQUIRED approved nothing and no
  signing started) -> BankID: its
  `/oidc/v1/authorization` answer's `permission.statement`
  (base64 JSON `{text}`: "Godkjenn eFaktura med beløp X") must state this
  amount before the national id is typed (else stop, plain Error) -> the
  code word as `bankid-waiting` -> back on `signering-fullfort` (BankID
  declined / error page / the sign service's `#errordiv` / elsewhere /
  3 min fail) -> the worker's own `confirmApproval` with `{signingProvider:
  "WEB_CLIENT", jwt}` (the jwt stays in the worker, never in the page's
  sessionStorage, so the page's own completion step cannot confirm). After
  the call every failure is a plain Error and the tab leaves BankID / the
  sign service for the invoice's page. `paymentReceipt()` = each invoice's
  GET: `PROCESSED` with `processedInBank` naming SpareBank 1 -> `COMPLETED`
  (money safety over record accuracy: also when this session did not make
  the approval: a later session, a restart, an approval that ended in an
  error). Only when this session's approval was answered OK is the from
  account ours; otherwise the receipt has no from account, `payerConfirmed:
  false` and the note "paid at SpareBank 1; the paying account was not
  confirmed" (`matchReceipt` then matches on amount, to account, KID and date
  only; the marker gets `payerConfirmed: false`, the result item
  `payerConfirmed`/`note`, the progress line the note). Processed in another
  bank: no from account, unknown. Amount from `updatedPaymentDetails`, else
  the original; date the bank's, but a date before ours when ours was today
  or earlier (overdue / due today: no date sent, paid at once) or none ->
  ours; the bank gives no account paid from, so the payment's own is used;
  `DELETED` a rejection, `NEW` unknown. isLoggedIn, keepalive, readApproval and paymentReceipt
  never navigate while the tab is on BankID or `sign.sparebank1.no`
  (`stageOf` `signing`). Logs
  `sparebank1:` lines (logged in, session lived N min, skips, approved
  without signing; never values). Not yet seen at the bank (reference § 8): the
  answers of `initiateApproval` / `confirmApproval` (JS only), an approval
  without signing, a declined one, the duplicate warning; the logout's answer,
  the idle dialog's extend call, a logged-in `login/api/options`, how far back deposit history goes (Fetch all asks 3
  months at a time from 2000), the authorizations item shape. Verify on
  the laptop with `bank/dev-up.sh --bank sparebank1`.
- `flekkefjord` (Flekkefjord Sparebank, TietoEvry/EDB "RetailOnline"
  netbank, bank 3030; `bank/worker/src/banks/flekkefjord.ts`, pure parts in
  `flekkefjord-api.ts`, tests `test/flekkefjord.test.ts`).
  Features `keepalive`, `transactions`, `eFaktura`, `manualPayments`,
  `manualPaymentsMessage`, `bankIdPerPayment` (manual payments may be started
  over MCP: normally each is its own BankID, the dynlink checked first; an
  approval without signing (not seen) trips the MCP alarm and stop) (eFaktura approval is built but feature `payments` is
  NOT reported yet: below). Payments tests `test/flekkefjord-pay.test.ts`.
  Allowlist `bank.flekkefjordsparebank.no`, `flekkefjordsparebank.idp.edb.com`
  (TietoEvry's `bankidp.evry.com` is in `bankid.txt`; the public site, where
  the logout lands, is not needed). Login: `/ebank/web/3030/` starts the EDB
  IdP's login -> `fnr()` in `input[data-test="ssn"]`, `ebank-button[data-test="next"]`
  (a method chooser's BankID button is clicked if shown: guessed) ->
  app.bankid.no without a national id page -> the code word (shared with
  sparebank1 in `banks/bankid.ts`: `watchCodeWord`/`readCodeWord`, the
  `/oidc/v1/fallback` answer, else `p#consumption_device_challenge_value`)
  as `bankid-waiting` -> back on `/ebank/web/3030/?code=` with `POST
  era/login` 200 within 3 min; declined in the app, a BankID error page,
  the public site, or the IdP still showing 30 s after BankID fail. API
  calls are in-page fetches under `/secesb/rest/` (`redirect: 'manual'`)
  with `X-EVRY-CLIENT-ACCESSTOKEN` (+ `CLIENTNAME: RetailOnline`, an 8-digit
  `REQUESTID`); the token rotates: every bank answer's
  `x-evry-esb-accesstoken` (also the SPA's own, seen by a response listener)
  replaces it, kept in memory only, never logged, and written back to the
  SPA's storage key `*esb-token`. A redirect, 401/403 (not `TSG-0001`) or an
  HTML 200 = "Not logged in." (the dead-session answer was never seen).
  isLoggedIn: `GET era/v3/signorders/status`, else a load of the netbank (an
  era answer 2xx = in; the SPA going to the IdP = out; never away from the
  IdP or BankID). Keepalive every 90 s = the SPA's pair `POST
  esb/v1/keepalive?authenticated=true` + `POST era/keepalive`, plus a
  synthetic mousemove for the SPA's own idle timer (guessed); max session 60
  min (bank: idle 900 s, hard 3600 s). Logout = `POST esb/v1/logout` (the
  probe must not answer logged in), then the IdP's logout URL. Accounts:
  `era/v3/accounts`, every account the bank reports (number = bban as
  `1234.56.78901`, `displayName`, `accountingBalance`) through
  `mergeAccounts`; the `transactionsSearch` link per `accountKeyOf` kept for
  the session (accountId changes each login; ignored accounts get none, and
  `transactions()` refuses them and non-account-numbers). Credit cards: not
  listed yet (the shape of `era-cards/v3/creditcardaccounts` is unknown). Transactions: `POST
  era/v3/accounts/{accountId}/transactions/search` `{fromDate, toDate,
  pageSize: 75[, pageToken]}` following `next.nextPageToken`; kept inside
  [from, to]; `status: reserved` -> `reservation`. Every row (reserved too)
  gets its details (`links.details`; the answer's `id` must be the row's);
  the detail-only fields go under `raw.details`. Ids: the `enc!!` ids change
  every session and are never saved (raw has no `id`/`links`); id =
  `arch-<reference.archive>` from the details (also `archiveReference`), else the list-only key
  `listKey` (`pending-`/`row-` + sha256 of bban, transactionDate,
  sequenceNumber, executedAmount, displayText, purpose; `-2`, `-3` for
  duplicates), saved on the row; saved details are reused by `listKey` (no
  call). Paced 250 ms, keepalive inside a long fetch, a failing detail ->
  `detailsMissing`, 3 in a row stop the detail calls, "Not logged in."
  fails the fetch. eFaktura: `POST era/ebills/search` `{eBillStatus: [new],
  documentTypes}`; eInvoiceId = the stable numeric `id`, sender `issuerName`
  (no org no), KID `remittanceInformationStructured`, `creditAccount.bban`.
  Opening: a fresh search gives the eBill's invoice link (ebillId is per
  session), `POST esb/v1/uritoken` a one-time URL on the bank host, opened
  in a new tab (`openHotelTab`): its 303's Location (the hotel, never a bank
  host) pins the hotel tab; neither URL is logged. Logs `flekkefjord:`
  lines (counts only). Not seen yet (reference § 8): the dead-session answer,
  whether our keepalive pair holds an idle session, the method chooser, a
  details call on a reserved row, a second page, the uritoken answer.
  Manual payments (job `payManual` through `#payEach` kind manual: the
  netbank signs one payment per BankID; reference § 6.1-6.3, one message
  payment seen): `registerManualPayments` = `POST era/payments` per item with
  the netbank's body (`manualPaymentBody`: dueDate, debitor account,
  creditor {message | -, account}, amount as a string `"500.00"` (the
  recorded length matches only that), `invoice {cid}` for a KID (JS only, not
  seen), domain, paymentType); pay-from must be listed with
  `rights.paymentFrom`; `PAY-0021` (duplicate) asks the owner, a yes resends
  with `?allow_identical_payment=true`. The answer (`toBankPayment`: stable
  11-digit `id`, the `enc` self link of this session, `paymentReference`) is
  kept in memory per invoice. `readApproval` = that payment read back as one
  signing line (`registeredLine`: KID or `Melding:`, status must be
  `pending_approval`). `approveManual`: re-read (same text, else
  `SigningNotStartedError`), `PUT era/v3/payments/approve {payments: [enc]}`
  -> 401 `TSG-0001` + `X-EVRY-REST-SIGNATURE` -> `POST era/transsign`
  (`toSigning`: web client, signUrl on the IdP returning to our `sign.html`)
  -> our iframe `#pd-signing-frame` on signUrl in the netbank page (as the
  netbank's modal) while `page.route` holds every IdP `auth-client/*` call
  but `initialization` (e.g. `no-bankid-substantial`, its BankID start) and
  every request to BankID's hosts (`heldUntilChecked`) until the IdP's
  `initialization` answer's dynlink passed `checkDynlink` (flow SIGNING, one
  PAYMENT, paymentCount 1, our paymentReference, amount/total, due date,
  from/to account, product `norwegian-domestic`, no other payment fields,
  and the text `Bekreft betaling til NNNN NN NNNNN (bank, name) på N,NN NOK`
  with this account and amount; KID/message are not in it: the read-back
  compares them); a mismatch aborts that request (BankID never asked), removes
  the iframe and stops -> BankID's code word (`notification-iframe`
  `userChallenge.value`, else `#challenge-value` in the BankID frame) as
  `bankid-waiting` -> the iframe ends on `sign.html?code` (`error` = stop) ->
  the same PUT with `X-EVRY-CLIENT-SIGNATURE` (transsign's signature) and
  `X-EVRY-IDP-CODE` (the code): only this replay approves. Any stop before it
  reads the payment back: still `pending_approval` without an approver ->
  `SigningNotStartedError` (payable again), else a plain error (unknown).
  The replay must answer 200 with `statusResult` errorCode `0`/`6592` for our
  id. `paymentReceipt`: the payment read back (`paymentReceiptItem`:
  `processing`/`pending_payment` + an approver or our ok replay = COMPLETED;
  `rejected` -> failed; anything else unknown). The stable id goes into the
  payment marker as `bankPaymentId` (from `readApproval`'s `page.data`, written
  with the marker before any approving call; `#resolveMarkers` passes it on as
  `PaymentItem.bankPaymentId`); in another session (enc ids change) the
  payments search (`searchPaymentsBody`, JS field names, not seen) finds the
  payment by that id only. A marker without the id: a row matched only by its
  values never gives failed (it may be another identical payment, e.g. an old
  unsigned registration): paid only when exactly one row matches and it is
  taken and signed, else unknown. Not found = unknown.
  eFaktura approval (`approveEFaktura`, JS only, NOT seen): `PUT
  era/ebills/{ebillId}` (the eBill's self link) `{status: approved, amount,
  dueDate: end of the Oslo day in ms, fromAccount: the account's id,
  receipt: NONE}`; a 2xx counts as approved without signing only when the
  answer is this eBill reading `approved` (`billApproved`), any other 2xx is
  unknown; 401 `TSG-0001` -> the eBill read again, its `links.payment` read
  for the `paymentReference` (none: stop before BankID) -> the same signing,
  reference checked -> the replay; unsigned = the eBill still `new`. Outcome: the eBill
  `approved`/`paid` and our approval ok, or its `links.payment` read back taken
  with exact values; else unknown. The switch: `features()` in flekkefjord.ts
  leaves out `payments` (the pay job refuses: `Not supported by <c>`) until one
  real eFaktura approval is recorded; then add `'payments'` there (one line),
  update this paragraph and reference § 6.4. No new hosts: signing uses the
  IdP and BankID hosts of the login.
  Verify on the laptop with `bank/dev-up.sh --bank flekkefjord`.
- Before the next app deploy re-run `./setup-server.sh` once: it creates
  `secrets/bank/worker-secret` and the three internal networks that
  `docker-compose.yml` now needs.
- First bank deploy: copy `bank/config.example.json` to
  `data/bank/config.json` on the server and edit it; create
  `secrets/bank/fnr-<id>` (mode 600) for each connection id; run
  `./setup-server.sh` once, then `bank/deploy-bank.sh`. deploy-bank.sh
  refuses without a regular `config.json` or a non-empty `fnr-<id>` per
  connection (bank-chrome mounts `config.json` with `create_host_path:
  false`, so it cannot become a directory).
