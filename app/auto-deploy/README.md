# Personal Dashboard auto-deploy (the server)

**`install.sh` is run on the server itself** (as the user that owns
`/opt/personal-dashboard`), from the deploy clone `/opt/personal-dashboard/deploy/repo`
(the command below makes it). Not from the laptop.

The server deploys every push to `main` that changes `app/` by itself. No laptop, ssh or docker context needed: the server
fetches over the app's own deploy key (`secrets/deploy_key`), and docker and
the secrets are local. `../deploy.sh` still works as the manual way.

The host needs only **git, docker with the compose plugin, and systemd**
(plus coreutils/util-linux `flock`, always there). No php, node, jq, curl or
rsync: `check.sh`, the tests, the rsyncs and the health check's curl run in
the tools image `pd-auto-deploy-tools` (`tools/Dockerfile`: `php:8.5-cli`
like the app, node 24 like the bank worker, jq, curl, rsync, git, docker CLI).

## Install (once, on the server)

```
cd /opt/personal-dashboard && GIT_SSH_COMMAND="ssh -i $PWD/secrets/deploy_key -o UserKnownHostsFile=$PWD/secrets/known_hosts" git clone -q -b main git@github.com:YOUR-USER/personal-dashboard.git deploy/repo; deploy/repo/app/auto-deploy/install.sh
```

(If `deploy/repo` already exists the clone just says so and `install.sh`
fetches and fast-forwards it.) Needs `./app/setup-server.sh` to have run.
`install.sh` checks git, docker, `docker compose`, docker access and the
deploy key, updates the deploy clone, builds the tools image, and installs
`pd-auto-deploy@<user>.service` + `.timer` in `/etc/systemd/system` (asks
for sudo once). The first run, within ~2 min, deploys `origin/main`.

## What a run does (every 2 min, `auto-deploy`)

1. Takes `/opt/personal-dashboard/deploy/lock` (`deploy.sh` refuses while it is
   held). Checks the deploy clone `/opt/personal-dashboard/deploy/repo`: origin is
   `PD_REPO_URL` in `config.env`, branch `main`, no uncommitted or untracked files,
   HEAD = `deploy/last-good`. Fetches; `origin/main` must be a fast-forward.
   Otherwise it refuses, logs the reason once, and does nothing until fixed.
2. `app/` and `healthcheck/` (an optional folder for your own host checks) unchanged since `last-good`: fast-forwards the clone, no deploy
   (`healthcheck/` counts: `check.sh` runs its tests).
3. `app/` changed: fast-forward, build the tools image from that commit's
   `tools/Dockerfile`, then `app/check.sh` in the clone, inside the tools
   image (lint, unit, smoke and auto-deploy tests). The container runs as the
   deploy user on the host network, with the docker socket (the smoke tests
   start the app image through the host's docker), and `deploy/` and `app/`
   mounted at their host paths; test temp dirs go to `deploy/tmp` (removed
   after), so paths the tests hand to docker exist on the host. Image build
   or checks fail: clone back, nothing touched.
4. Writes `src/BUILD` (`build-id.sh`, git on the host), snapshots the running
   `/opt/personal-dashboard/app` to `deploy/prev-app/`, rsyncs `app/` over it
   (same excludes as deploy.sh; rsync in the tools image), runs `server-up.sh`
   on the host (secrets check, bank networks, `docker compose up -d
   --build`), health check (both containers running, `/` shows the new build
   id, `/api/todo` answers 401; curl in the tools image, host network,
   straight to `http://127.0.0.1:8181/`, `--noproxy`; 30 tries, 2 s apart).
   A failure note says why: URL, HTTP status and the first 200 characters of
   the answer (or which container is not running, or which build the page
   shows); the same reason goes under a `--- ... health check failed` header.
5. Success: `deploy/last-good` = that commit. Failure: snapshot rsynced back,
   `server-up.sh` again, clone back to last-good.

A failed `app/` tree (`deploy/failed-tree`) is not tried again until `app/`
changes, so TODO commits from the app do not re-run a broken deploy.

## Files on the server

- `/opt/personal-dashboard/logs/auto-deploy.log`: one `auto-deploy:` line per
  event (also in `journalctl -u pd-auto-deploy@<user>`), plus check.sh and
  compose output under `---` headers. Rotated at 5 MB (one `.1`).
- `/opt/personal-dashboard/deploy/`: `repo/`, `last-good`, `failed-tree`,
  `refused` (last refusal reason), `prev-app/`, `lock`, `tmp/` (only while
  checks run).
- Docker image `pd-auto-deploy-tools` (rebuilt, cached, on every app
  deploy), plus the test images the checks build.

## Operating

- Status: `systemctl list-timers 'pd-auto-deploy@*'`,
  `tail /opt/personal-dashboard/logs/auto-deploy.log`.
- Deploy now: `sudo systemctl start pd-auto-deploy@$USER.service`.
- Stop: `sudo systemctl disable --now pd-auto-deploy@$USER.timer`.
- A refused clone: fix it by hand (e.g. `git -C /opt/personal-dashboard/deploy/repo
  status`, `reset --hard "$(cat /opt/personal-dashboard/deploy/last-good)"`).
- The script runs from the clone, so a change to it ships with the push.
  A change to the unit files needs `install.sh` again.
- `deploy.sh` from the laptop still deploys (also uncommitted changes). The
  next app change on `main` overwrites that with `main`.
- `bank/deploy-bank.sh` (the bank stack) stays manual.
- A failed tree is retried only when `app/` changes; to retry now (e.g.
  after a network blip broke the image build): `rm
  /opt/personal-dashboard/deploy/failed-tree`.
- Tests: `auto-deploy/test.sh` (stub docker that runs the tools-image
  commands locally, stub curl, throwaway repos), in `check.sh`.
