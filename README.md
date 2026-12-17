# Personal Dashboard

A self-hosted personal dashboard with an MCP server, so Claude can use the same
things you do in the app:

- **TODO lists and notes** kept as Markdown in this git repo (the app commits and pushes).
- **Service status**: checks your sites and hosts every 5 minutes.
- **Bank over MCP**: accounts, transactions, eFaktura and payments at Norwegian
  banks. A worker drives a real Chrome against the bank's own netbank; you
  approve logins with BankID.

PHP 8.5 without a framework, a Node worker for the bank part, Docker Compose.
How it all works, in detail: [`app/CLAUDE.md`](app/CLAUDE.md) (also what Claude
Code reads when you work on it).

## Before you start

- **Use your own private repo.** The app stores your TODO lists and notes in
  the same repo as the code, so a public fork would publish them.
- **The bank part can move real money** and relies on the banks' internal web
  APIs, which can change at any time. Check your bank's terms, start with the
  fake bank, and keep the payment limits low. No warranty.
- You need: a Linux server with Docker (compose plugin), ssh to it, a GitHub
  account with `gh` logged in on your laptop, and an https address for the app
  (e.g. a Cloudflare tunnel to port 8181) if Claude is to reach it over MCP.

## Set up the app

1. Copy this code to a new private repo of your own and clone it on your laptop.
2. `cp app/deploy.env.example app/deploy.env` and fill it in (git-ignored).
3. On the server: `sudo mkdir -p /opt/personal-dashboard && sudo chown $USER: /opt/personal-dashboard`
4. `./app/setup-server.sh`: makes the folders, a GitHub deploy key with write
   access, the worker secret, the internal Docker networks and
   `/opt/personal-dashboard/config.env`.
5. `./app/deploy.sh`: runs the tests, copies the app and starts it on port 8181.
6. Open the app, then approve the device with `./app/approve-device.sh`.
7. Put your own sites in `app/src/common/status/services.php` and deploy again.

Optional: the server can deploy every push itself, see
[`app/auto-deploy/README.md`](app/auto-deploy/README.md).

## Connect Claude

In claude.ai, add a custom connector with the URL `<PD_PUBLIC_URL>/mcp`. The
login page shows an `./approve-device.sh <code>` command: run it on your laptop.
Only approve a code you started yourself, just now.

## Set up the bank part

Try it first with made-up data, all on your laptop: `./app/bank/dev-up.sh --fake`.

For a real bank, on the server:

1. Copy `app/bank/config.example.json` to `/opt/personal-dashboard/data/bank/config.json`
   and put in your connections and accounts. `implementation` is `storebrand`,
   `sparebank1` or `flekkefjord`.
2. For each connection, put your fødselsnummer (11 digits, nothing else) in
   `/opt/personal-dashboard/secrets/bank/fnr-<connection id>`, mode 600.
3. `./app/bank/deploy-bank.sh`
4. Give your device banking: `./app/approve-device.sh --banking <device>`.
5. Unlock "Bank over MCP" in the app when Claude is to use it. It locks itself again.

Good to know:

- **SpareBank 1**: the region is `DEFAULT_SEGMENT` in
  `app/bank/worker/src/banks/sparebank1-api.ts`; change it to your bank's.
- **Another bank** needs its own implementation. `dev-up.sh --explore <name>`
  records what a bank's site does while you log in by hand.
- The **accounting subjects** are `privat`, `firma` and `firma2`. They are
  listed in `app/src/common/bank.php`, `app/src/common/routes.php`,
  `app/src/frontend/bank-model.js` and the worker's `types.ts` and `config.ts`.
- **Invoice sites** that eFaktura links lead to must be in
  `app/bank/allowlist/efaktura.txt`.

## Never commit

`app/deploy.env`, `config.json`, `fnr-*`, deploy keys, the worker secret, or
anything from `app/bank/.recordings/` and `app/bank/.dev/` (they hold real bank data).

## Tests

`./app/check.sh` (needs Docker, PHP, Node and jq). With `PD_BANK_TESTS=1` it also
runs the bank stack end to end against the fake bank.
