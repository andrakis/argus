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
   | `mysql://user:pw@host/argus` | MySQL or MariaDB (`mariadb://` too). MySQL 8 over plain TCP also needs `?ssl=true` (or `?ssl=insecure` for a self-signed certificate) or `?allowPublicKeyRetrieval=true`; `?socket=PATH` for a local socket |
   | `redis://host:6379/0` | Redis or Valkey (`rediss://` for TLS; `?prefix=argus:` for its keys). Set Redis to save to disk (RDB or AOF), or a restart of Redis loses the record |

   For Postgres on the same machine, the simplest is a role for your own account over the local
   socket with peer authentication, so there is no password to keep:

   ```
   sudo -u postgres createuser $USER
   sudo -u postgres createdb -O $USER argus
   ```

   and in `server.env`: `PGHOST=/var/run/postgresql` and `PGDATABASE=argus` (those two alone also
   mean Postgres, as does `ARGUS_DATABASE_URL`). Every store makes its schema at start;
   `argusd admin store` says which one is in use. Besides jobs and events, the store keeps each
   host's state (drained, paused) and its memory as it last reported it (refreshed every 10 minutes
   while it reports), so a restarted coordinator knows how big a silent host is; with several
   coordinator copies on one database, they share it. The drivers for Postgres, MySQL and Redis
   (`pg`, `mysql2`, `redis`) are optional packages, and `pnpm install` brings all three. To leave
   them out, `pnpm install --no-optional` (or `npm install --omit=optional`), then add only the one
   your store needs: `npm install --no-save pg` (or `mysql2`, or `redis`). SQLite and the JSON file
   need nothing. `deploy/install.sh --server` installs what the checkout's package.json lists,
   optional drivers included. The page's
   password goes in this file too (see [The page](#the-page)).

2. `~/.config/argus/config.json`, from [config.example.json](../config.example.json):

   - `listen`: where `argusd` listens. The agents on other machines must reach it, so not only
     `127.0.0.1`; keep the port off the internet (the page goes through the reverse proxy).
   - `publicUrl`: the page's address, used in login links.
   - `hosts`, in order of preference (the main host first): `name`, `slots` (the most jobs it
     runs at once: a host takes jobs while its processors and memory have room for them),
     `cores` (the processors a job counts for when it asks for none and has no past runs to go
     by; each job is pinned to that many of the host's least used processors), `nice`,
     `overcommit` (processors a host may be over by, default 1), `loadMax` (while a host runs jobs, a
     1-minute load past this many per processor stops new ones there; default 1, a load of its
     processor count), and for workers
     `ssh` (the target for `ssh`) and `shares` (the folders it mounts; a job may go there only from
     under one of them), and `slow`: what a worker is slow at, `["network"]` (on Wi-Fi, say, or
     mounting the folders over a slow link) and/or `["cpu"]`. A job marked `argus run --heavy
     network` (or `cpu`) does not go to a worker slow at it, unless sent there by name.
     `projects` limits a worker to jobs of those projects, and `tags` to jobs run with one of those
     tags (`argus run --tag far`: say which jobs are known to work there); `copy` makes it a copy worker (see
     [A worker over the internet](#a-worker-over-the-internet)), and `mirror` a worker whose jobs run on its
     own copy of their repository (see [A worker on a slow link](#a-worker-on-a-slow-link)).
     `mem` is the most memory a job there may use with all it starts (`"2G"`; `defaults.mem` for
     every host; without it, no cap), `swap` what it may use beyond that (default none) and
     `memReserve` what is never promised to jobs (default `"256M"`), and `memOver` how much may be promised
     beyond what is free, on a host whose swap can carry it (default none). `memBalloon: true` is for a virtual machine
     whose own host takes memory back while it is idle and returns it when asked (Linux on a
     Chromebook): Linux counts what was taken as used, and with this it counts as free. See [Memory](#memory).
   - `resources`: `name`, `capacity` (default 1), `host` (jobs that need it run there), `port` (a
     TCP port on that host: connections to it from outside a job that holds it mark it busy),
     `quiet` (hosts that take no new jobs while it is held) and `onBusy` (`wait`: a claim waits
     for those hosts to finish their jobs; `pause`: their jobs are stopped while it is held).
     `runsOn` and `about` say what it is, for the page: a browser on another machine, reached
     through an ssh tunnel on `host:port`, is `"runsOn": "laptop", "about": "Chrome Dev, tunnelled"`.
   - `defaults`: `cores`, `limit` (seconds before a job is stopped, 0 for never), `report` (seconds
     before a stall report).
   - `hangWarnings`: `true` turns hang warnings on (off by default; the README's Hang detection).
   - `hangs`, when a running job is said to look stuck (a warning only; see docs/plan.md, Managing):
     `overdue` (times its usual time, default 3), `pastDue` (and at least this long past it, `"5m"`),
     `minQuiet` and `maxQuiet` (its quiet window, from its history, between these: `"5m"`, `"60m"`),
     `noHistory` (the window of a job with none, `"20m"`), `cpuIdle` (processors of time that still
     count as quiet, 0.05), `longWait` (how long a job waits for the same reason, with a host idle
     that it could use, before it is warned of: `"30m"`), `ioMin` and `ioSpan` (I/O of at least
     `ioMin` within `ioSpan`, beyond the job's output files' growth, is progress: `"1M"`, `"60s"`;
     `ioMin` as `"512K"`, `"1M"` or a number of bytes). Durations as `"90s"`, `"5m"`, `"1h"`, or a
     number of seconds.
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
   `argus reload`.

## Changing the settings

`argus reload` (or `systemctl --user reload argusd`, which sends it SIGHUP) reads `config.json` and
`server.env` again and applies them at once: hosts and resources added, changed or removed,
defaults, `publicUrl` and the page's password. Running jobs carry on; one on a host that was removed
runs to its end, and one waiting for it says why. A file with a mistake is refused (`argus reload`
says why) and the old settings stay. `ARGUS_STORE` and `listen` need `systemctl --user restart
argusd`; `argus reload` says so when they changed.

A worker whose agent has not reported for 20 s, or whose shares are not mounted, takes no jobs.

## Memory

With `mem` set, each job runs in a systemd user scope of its own (`argus-job-ID-PID.scope` in
`argus.slice`) with that `MemoryMax`. At the cap the kernel stops the whole job, detached programs
too, and nothing else. The job's output, `argus recent` and the page say so, and its exit status is
137. A job that needs more asks for it: `argus run --mem 3G -- CMD`.

- Linux with cgroup v2 and systemd running for the user is needed (a container has it if it has
  its own systemd). Elsewhere a job runs without a cap, and says so when it starts.
- A job starts only on a host with the memory to spare: a quarter more than the last good runs of
  the same job used (the same command, less what only says how it runs: make's `-s`, `-j` and
  `-o FILE`, a `sh -c` that only loads nvm first), or half its cap when there are none (a cap is a
  limit, not a measure), beside what running jobs may still grow into: a quarter more than their
  last good runs, or the whole of a cap they asked for (half of one they did not) until they have
  run five minutes, then twice the most they have used so far (512 MB at least), if that is less.
- Processors likewise: a job counts the cores it asked for, else as many as its last good runs kept
  busy, else the host's `cores`; once it has run a minute, as many as it has kept busy so far, if
  fewer. Give a small worker a smaller `mem`: a job that has used more than that (or was
  stopped at it) goes elsewhere the next time, unless sent there by name. To choose `mem`, look at the peaks in `argus recent`.
- The agent reads each job's scope every half second (its memory, less the page cache, and its
  processor time), and the scope leaves a note as it ends (in `$XDG_RUNTIME_DIR/argus-end`) for a
  job too short to be read: every job's peak and processor time are kept, for its next runs.
- Jobs are also first in line when a whole machine runs out: they have an `oom_score_adj` of 900, the
  agent and `argusd` 100.
- A worker needs this version's `argus-remote-run` (`sh deploy/push-worker.sh`); an older one
  runs jobs without a cap.

## A worker on a slow link

A worker that mounts the folders over Wi-Fi, or with sshfs, may read large files fast enough and
still be many times slower at a build: every file opened or made costs a round trip. Give it
`"mirror": true`, and a job in a git repository works on a copy on the worker's own disk:

- **Before the job** the repository's folder is compared with the worker's copy, and what differs goes
  over as one compressed archive: everything in it, build products and ignored files too, except
  its `.git` folder. The first copy takes a while; later ones send what changed.
- **During the job** the copy is in the folder's place, at the same path, for that job only (a private
  mount), so scripts and links with full paths work. `.git` and every other folder are the shared
  ones. Nothing the job writes in its repository shows on the builder until it ends: follow its output, not a
  log file it writes there.
- **After the job**, however it ended, what it changed, made or deleted is brought back. All of it arrives
  before any of it is put in place. A file that was also changed on the builder meanwhile is left
  as it is there, and named. If the changes can not be brought back, the job fails (status 75 if it had passed).
- **A job run with `--share-folder`** (many at once in one folder, as a test suite's) gets a copy of
  its own: the folder's usual copy is first made like the folder (one job at a time, so what changed
  goes over once for all of them), then cloned for the job. The clone is a reflink, so only what the
  job writes takes room; a disk that can not make one (not btrfs or XFS) gives no such copies, and
  those jobs work on the shared folder. A job's own copy is removed once its changes are back; one
  left by a sender that went away goes after half an hour.
- A job works on the shared folder as before when it is not in a git repository, or the worker can
  not make the copy; then `argus run` says why.
- **What a copy leaves out:** a repository may list it in `.argus-mirror-skip` at its top, one
  pattern a line, a path from the top (`*` and `?` within a name, `**` across names; a folder goes
  with all it holds; `#` starts a comment): old builds, backups, what no job there reads. What a copy
  already has of it is deleted there at its next copy.
- `slow: ["network"]` then holds back only jobs that get no copy.

The copies are in `~/argus-mirror` on the worker. `"mirror": { "keepFree": "4G", "maxCache": "12G" }`:
`keepFree` (4G by default) is what they leave free on its disk, and `maxCache` (no limit by default)
the most the usual copies take in all. To keep within both, copies of folders that are gone are
removed first, then the longest unused, but none used in the last 10 minutes or in use; when that is
not enough, the job goes back in line for another machine, if the worker is slow at the network
(sent there by name, it works on the shared folder). On a machine that is also someone's own (a
laptop), let `maxCache` hold a working tree or two, and `keepFree` what its owner needs. The worker needs `unshare`, `flock` and `setpriv` (util-linux), GNU tar, and a kernel that
lets a user make private mounts: `unshare --user --map-current-user --keep-caps --mount true` says
nothing when it does. Ubuntu forbids it by default; Debian does not.

## A worker over the internet

A machine elsewhere (a VPS, say) cannot mount the builder's folders, and should get as little as
possible. Make it a **copy worker**: before each job, `argus run` copies the job's git repository
to it with `rsync` over ssh, then runs the job there as usual (output, exit status and Ctrl+C come
back as for any worker).

- **Only tracked files go**: what `git ls-files` lists (with submodules), from the working tree, so
  uncommitted edits too. Untracked and ignored files (build outputs, and wherever private data
  lives) never go, and a job outside a git repository never goes to such a worker. A tracked file
  deleted here is deleted there. Nothing comes back but the job's output.
- **Only named variables go**: the job's environment is not sent, except `LANG`, `LC_ALL`, `TZ`,
  `MAKEFLAGS` and `CI` (or the host's `copy.env` list), and what `argus run --env NAME` adds.
- **Its key can only do that**: the builder's key for it is forced through `argus-ssh-gate`,
  which lets rsync receive into the copy folder and starts jobs, and refuses shells, forwarding,
  reading files and sending any back. Jobs still run whatever their sender asks, as the worker's
  user, so give it a user of its own that owns nothing else.
- Its agent reports over HTTPS to the page's address, so nothing at home is opened to it.
- Its jobs get no `PATH` from the builder: the job runner puts nvm's newest node on `PATH` when
  there is no `node`, and anything else its jobs need (a `PATH`, say) goes in the worker's
  `~/.config/argus/job.env`, a shell file read before each job.

On the worker (as root, then as the new user):

```
adduser --disabled-password argus            # a user that owns nothing else
# as argus: Node 22.13 or later, rsync 3.2.3 or later, and what the jobs build with
git clone https://github.com/andrakis/argus && cd argus && sh deploy/install.sh --agent
loginctl enable-linger argus                 # as root: its agent runs without a login
```

`~/.config/argus/client.json` (mode 600), with a token made on the builder by `argusd admin token NAME`:

```json
{ "url": "https://argus.example.org", "token": "arg_...", "agent": { "name": "far" } }
```

and in `~/.ssh/authorized_keys`, the builder's key for it (a key of its own), on one line:

```
restrict,command="/home/argus/opt/argus/bin/argus-ssh-gate" ssh-ed25519 AAAA... builder-to-far
```

On the builder, an ssh alias for it (`~/.ssh/config`: `Host far`, `HostName`, `User argus`,
`IdentityFile`, `IdentitiesOnly yes`) and the host in `config.json`:

```json
{ "name": "far", "ssh": "far", "copy": true, "shares": ["~/src"], "slots": 2, "cores": 2,
  "slow": ["network"], "projects": ["engine"] }
```

`copy` may be `{ "root": "argus-jobs", "env": ["LANG", ...] }`: `root` is the folder under the
worker's home the repositories go to (as `root/src/engine` for `~/src/engine`). `projects` keeps it
to the projects you choose. The first copy of a repository sends all of it; later ones send what
changed. Copies stay there for the next job: to remove one, delete its folder on the worker.

## The page

A machine's **minimize** makes it a small entry at the right, and the others take its room: for one that is
often off, or seldom used. It still shows its slots, its load, its graph,
its free disk space and what is wrong with it; click it to bring it back.
The browser remembers this, for itself only, and the machine takes jobs as before.

`argusd` serves the page on its own port. Put it behind your reverse proxy with HTTPS, for example nginx:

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
  reload:

  ```
  ~/opt/argus/bin/argusd admin hash-password     # asks twice; prints ARGUS_PASSWORD_HASH=scrypt:...
  argus reload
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
