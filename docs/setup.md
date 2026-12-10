# Setting up Argus

The names below are made up: **builder** is the main host (the coordinator runs there, and most
sessions start their jobs there), **vm** and **laptop** are workers. Every machine runs as the same
user, and the workers mount the builder's project folders (NFS or sshfs) at the same paths.

What runs where:

| Machine | Runs | Settings |
|---------|------|----------|
| builder | `argusd` (user unit), the agent (user unit), the `argus` command line | `~/.config/argus/config.json`, `server.env`, `client.json` |
| each worker | the agent (user unit), `argus-remote-run` (called over ssh) | `~/.config/argus/client.json` |

Everything is installed under `~/opt/argus`, a copy of the checkout, so working on the checkout does
not change what runs.

## Needs

- Linux, Node 22.13 or later (a plain ssh login without node on `PATH` is fine: `bin/argus` looks
  in nvm's folder), `flock`, `taskset`, `setsid`, `ss` (util-linux and iproute2).
- On the builder: pnpm or npm. No database server is needed: Argus keeps its record in SQLite by
  default (Node's own), or a JSON file, or Postgres if you have one.
- ssh from the builder to each worker, without a password (the same as `ssh vm true` working).

## The coordinator (builder)

1. Where Argus keeps its record (jobs, events, logins): `ARGUS_STORE` in
   `~/.config/argus/server.env`. Without it, SQLite in `~/.local/state/argus/argus.db`, and there
   is nothing to set up.

   | `ARGUS_STORE=` | |
   |---|---|
   | `sqlite:~/.local/state/argus/argus.db` | the default: one file, Node's own SQLite |
   | `json:~/.local/state/argus/argus.jsonl` | a JSON text file you can read; for small setups (it keeps the last 2000 ended jobs) |
   | `postgres://user@host/argus` | Postgres; `postgres:` alone takes `PGHOST`, `PGDATABASE`, ... |

   For Postgres on the same machine, the simplest is a role for your own account over the local
   socket with peer authentication, so there is no password to keep:

   ```
   sudo -u postgres createuser $USER
   sudo -u postgres createdb -O $USER argus
   ```

   and in `server.env`: `PGHOST=/var/run/postgresql` and `PGDATABASE=argus` (those two alone also
   mean Postgres, as does `ARGUS_DATABASE_URL`). Every store makes its schema at start;
   `argusd admin store` says which one is in use. MySQL/MariaDB and Redis are planned. The page's
   password goes in this file too (see [The page](#the-page)).

2. `~/.config/argus/config.json`, from [config.example.json](../config.example.json):

   - `listen`: where `argusd` listens. The agents on other machines must reach it, so not only
     `127.0.0.1`; keep the port off the internet (the page goes through the reverse proxy).
   - `publicUrl`: the page's address, used in login links.
   - `hosts`, in order of preference (the main host first): `name`, `slots` (jobs at once),
     `cores` (processors per slot; slot *k* is pinned to the *k*-th group counted down from the
     top), `nice`, `overcommit` (processors a host may be over by, default 1), and for workers
     `ssh` (the target for `ssh`) and `shares` (the folders it mounts; a job may go there only from
     under one of them), and `slow`: what a worker is slow at, `["network"]` (on Wi-Fi, say, or
     mounting the folders over a slow link) and/or `["cpu"]`. A job marked `argus run --heavy
     network` (or `cpu`) does not go to a worker slow at it, unless sent there by name.
   - `resources`: `name`, `capacity` (default 1), `host` (jobs that need it run there), `port` (a
     TCP port on that host: connections to it from outside a job that holds it mark it busy),
     `quiet` (hosts that take no new jobs while it is held) and `onBusy` (`wait`: a claim waits
     for those hosts to finish their jobs; `pause`: their jobs are stopped while it is held).
   - `defaults`: `cores`, `limit` (seconds before a job is stopped, 0 for never), `report` (seconds
     before a stall report).
   - Taking over from an older lock script: `slotLocks` on a host (lock files, one per slot, that
     the old script takes) and `folderLock` (its per-folder lock file, with `{md5_12}` for the
     first 12 hex digits of the folder's MD5). A slot whose file is held counts as taken, and
     Argus jobs take the same files, so old and new never share a slot.

3. Install and start:

   ```
   git clone https://github.com/andrakis/argus && cd argus
   pnpm install
   sh deploy/install.sh --server --agent
   ln -s ~/opt/argus/bin/argus ~/bin/argus
   loginctl enable-linger $USER          # user units run without a login
   ```

4. Tokens: one per machine, printed once.

   ```
   ~/opt/argus/bin/argusd admin token builder
   ~/opt/argus/bin/argusd admin tokens            # names and last use
   ~/opt/argus/bin/argusd admin revoke NAME
   ```

   The builder's `~/.config/argus/client.json` (mode 600):

   ```json
   { "url": "http://127.0.0.1:3040", "token": "arg_...",
     "agent": { "name": "builder", "cdpPorts": [9222] } }
   ```

   `cdpPorts` lists the resource ports this host's agent watches.

`systemctl --user status argusd argus-agent`, `journalctl --user -u argusd -f`; `argus status`.

## Adding a worker

1. On the worker: the shared folders mounted at the same paths as on the builder. A worker that
   mounts them itself (sshfs) can have `~/.config/argus/mount-hook`, a script (or a link to one)
   that mounts them; the agent and `argus-remote-run` run it when they are not mounted.
2. A token for it, and its `~/.config/argus/client.json` (mode 600):

   ```json
   { "url": "http://builder.example.lan:3040", "token": "arg_...",
     "agent": { "name": "vm", "shares": ["~/src"], "mountHook": "~/.config/argus/mount-hook" } }
   ```

3. From the checkout on the builder: `sh deploy/push-worker.sh me@vm.example.lan` copies the
   agent and `argus-remote-run` to `~/opt/argus` there and starts the agent's unit. On the worker,
   `loginctl enable-linger $USER`.
4. The host in the builder's `config.json` (`ssh`, `slots`, `cores`, `shares`), then
   `systemctl --user restart argusd`.

A worker whose agent has not reported for 20 s, or whose shares are not mounted, takes no jobs.

## The page

`argusd` serves it on its own port. Put it behind your reverse proxy with HTTPS, for example nginx:

```nginx
server {
    listen 443 ssl;
    server_name argus.example.org;
    ssl_certificate     /etc/letsencrypt/live/argus.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/argus.example.org/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3040;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

and set `publicUrl` to match. Behind Cloudflare, `argusd` takes the visitor's address from
`CF-Connecting-IP` (or else `X-Real-IP`) when the request comes from the proxy on the same machine.

To log in, either:

- **A password.** Make its hash and put the line it prints in `~/.config/argus/server.env`, then
  restart `argusd`:

  ```
  ~/opt/argus/bin/argusd admin hash-password     # asks twice; prints ARGUS_PASSWORD_HASH=scrypt:...
  systemctl --user restart argusd
  ```

  (`ARGUS_PASSWORD=...` there works too, kept as it is; the hash wins if both are set.) The page
  then asks for it. Five wrong passwords from one address, or thirty from everyone, make the next
  tries wait 15 minutes; `journalctl --user -u argusd` lists them.
- **A link.** `argus login-link` (on any machine with a token) prints a link that works once, for
  15 minutes.

Either way the browser stays logged in for 30 days, or until **Log out**.

## Where AI sessions run

Jobs start on the main host: `argus run` runs them there or sends them over ssh. So a session
anywhere runs `argus` on the main host.

- **A shell on the main host** (code-server, an editor's remote ssh, a terminal): `argus` is on
  `PATH`. Nothing else to do. Add [the snippet](claude-snippet.md) to each project's instructions.
- **Windows** (VS Code, Claude Desktop, Claude Code): sessions that already run their builds over
  ssh on the main host run them through Argus the same way:

  ```
  ssh me@builder 'cd ~/src/game && ~/bin/argus run -- npm test'
  ```

  (a plain ssh command may not have `~/bin` on `PATH`: give the full path). Watching and managing
  need nothing local: the page, or `ssh me@builder '~/bin/argus status'`.
- **WSL**: as Linux with ssh to the main host. A WSL distribution can also become a worker: an
  agent, `argus-remote-run`, the project folders mounted at the same paths, and an entry in
  `config.json`.
- **Another machine with its own builds** (a VPS, say): not covered yet. Its sessions can watch and
  take resources (`argus hold` works from anywhere with a token and the coordinator's URL), but its
  jobs are not placed by Argus.

A session can tell Argus who it is, for the page and the log: `ARGUS_WHO="game: shadow tests"`.

## When the coordinator is away

`argus run` retries for a minute, then gives up with status 75; `--fallback CMD` runs `CMD ARGS...`
instead at once (a wrapper around an older lock script uses this to fall back to it). Jobs already
running keep running, and re-attach when the coordinator is back; a job whose record was lost comes
back as a new id, running where it is.
