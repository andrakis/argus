# Argus

Argus runs the heavy work of a few home machines (builds, test suites, browser tests, for every
project, started by people or by AI coding sessions) **where and when there is room for it**:

- a job waits, or goes to an idle machine, instead of piling onto a busy one;
- a shared resource, such as a Chrome that tests drive over the DevTools protocol (CDP), is used by
  one job at a time;
- a machine that is busy with something else (its own Chrome is running a test, or you want it to
  yourself) takes no heavy work;
- one web page shows every machine's load and memory, what runs where, what waits and why; from
  there you move, cancel, drain or pause.

![The page: three machines with their processors (one on slow Wi-Fi), three resources (one whose tunnel is down), six running jobs and three waiting, each saying why](docs/screenshot.png)

```
$ argus run -- make test
argus: j412 waiting: builder has no 3 processors to spare (7.6 of 8 in use; 6 for its Argus jobs) (2 of 2 waiting)
argus: j412 slot 1 on builder, /home/me/src/game, 03:12:09 UTC, processors 4-6, usually 0h07m
...the job's own output...
$ echo $?            # the job's exit status
```

It is small: a coordinator (`argusd`, Node, keeping its records in SQLite, a JSON file,
Postgres, MySQL/MariaDB or Redis), an agent on each machine (Node, no dependencies), a command line, and a page. Jobs are run by `argus run` itself, on its own
machine or over ssh on another that shares the project folders, so their output, exit status and
Ctrl+C behave as if run directly.

## Quick look

```
argus run [--needs chrome-9222] [--remote-ok] [--heavy network] [--mem 3G] [--host H] [--no-slot]
          [--no-hang-warn] -- CMD...
argus hold chrome-9222 --for 30m     # take a resource by hand; argus release ID
argus status                         # machines, resources, running and waiting jobs (and suspects)
argus cancel ID                      # a waiting or running job
argus move ID HOST [--force]         # send a waiting job to HOST (--force: one queued with --host, pinned to HOST)
argus unpin ID                       # a waiting job's --host or move let go: it runs wherever there is room
argus drain HOST | pause HOST | resume HOST
argus login-link                     # a one-time link that logs a browser in (or set a password)
argus reload                         # the coordinator reads its settings again
```

A waiting job queued for one host (`--host H`) can be let go with `argus unpin ID`, so it runs
wherever there is room, or sent to another with `argus move ID HOST --force`; its `argus run` keeps
waiting and runs it where it is granted. A running job stays where it is.

`argus run --host H` is refused at once, with the reason and status 2, when H can never take the
job, so it never waits for nothing: H does not share or mirror its folder (a copy worker: it is
not in a git repository there), H is a worker and the job has no `--remote-ok`, H takes only other
projects or tags, its `--needs` names a resource that is not there or is tied to another host, or
its `--mem` (or H's own cap, without one) is more than H's memory less what H holds back. A drained,
paused, full or silent H is only a wait. A job with no `--host` is refused the same way when no host
at all could take it. A waiting job that new settings (`argus reload`) or a host's memory rule out
in the same way ends, with the reason in `argus recent` ("refused: ..."), and its `argus run` exits 2.

A host's memory is judged by its last report, which the coordinator keeps in its store: after a
restart, a host that has not reported again is still known by its size then, even if that was days
ago ("it had 6 GB when it last reported, 50h12m ago"), until a fresh report replaces it. `argus
status` and the page show that figure and its age for a host that is not reporting.

### Usual times, from this host or another

What a job usually takes (its time, memory, processors and quiet stretches) comes from its last good
runs, kept for each host it ran on. On a host where it has run, its runs there count. Where it has
not, its runs on other hosts do, as they are (Argus has no measure of how much faster one host is
than another), and the estimate says so: `of ~0h12m (from laptop)` in `argus status`, "usually
0h12m (from laptop)" on the page and at its `argus run`. A waiting job is estimated for the host
it is pinned to, else over every host.

`argus help` has the options. How jobs are placed, and why, is in [docs/plan.md](docs/plan.md).

## Settings

On the coordinator's machine, `~/.config/argus/config.json` says which machines and resources
there are. A small example (the names are made up; every field is in
[docs/setup.md](docs/setup.md)):

```json
{
  "listen": { "host": "0.0.0.0", "port": 3040 },
  "publicUrl": "https://argus.example.org",
  "hosts": [
    { "name": "builder", "main": true, "slots": 3, "cores": 3 },
    { "name": "vm", "ssh": "me@vm.example.lan", "slots": 2, "cores": 3, "shares": ["~/src"] },
    { "name": "laptop", "ssh": "laptop", "slots": 2, "cores": 2, "shares": ["~/src"],
      "slow": ["network"], "mirror": true },
    { "name": "far", "ssh": "far", "copy": true, "shares": ["~/src"], "slots": 1, "cores": 2,
      "slow": ["network"], "projects": ["engine"], "tags": ["far"] }
  ],
  "resources": [
    { "name": "chrome-9222", "port": 9222, "host": "builder", "runsOn": "laptop",
      "about": "the laptop's Chrome, its CDP port tunnelled to the builder", "quiet": ["laptop"] },
    { "name": "gpu", "host": "builder" }
  ]
}
```

- **builder** runs the coordinator, and its jobs run there first.
- **vm** mounts `~/src` at the same path, so jobs started from under it may go there (`--remote-ok`).
- **laptop** is on Wi-Fi, where each file opened costs a round trip. A job in a git repository runs there on a
  copy on the laptop's own disk, at the same path, and what it changed is brought back (`mirror`). Other
  jobs use the shared folder, and skip the laptop if they are marked `--heavy network`.
- **far** is a machine elsewhere. It gets a copy of the job's git-tracked files before each job, and
  takes only the `engine` project's jobs tagged `far`.
- **chrome-9222** is a browser that tests drive. One job at a time has it, the laptop takes no new
  jobs while it is in use, and the page shows whether it answers.

`~/.config/argus/server.env` chooses where Argus keeps its record (jobs, events, logins):

| Store | `ARGUS_STORE=` | Needs |
|---|---|---|
| SQLite (the default) | `sqlite:~/.local/state/argus/argus.db` | nothing: Node's own SQLite |
| A JSON text file | `json:~/.local/state/argus/argus.jsonl` | nothing; for small setups |
| Postgres | `postgres://user@host/argus`, or `postgres:` with `PGHOST`, `PGDATABASE`, ... | a server; the `pg` package |
| MySQL or MariaDB | `mysql://user:pw@host/argus` (MySQL 8 over TCP: add `?ssl=true` or `?allowPublicKeyRetrieval=true`) | a server; the `mysql2` package |
| Redis or Valkey | `redis://host:6379/0` (`rediss://` for TLS, `?prefix=argus:`) | a server set to save to disk; the `redis` package |

The drivers for Postgres, MySQL and Redis (`pg`, `mysql2`, `redis`) are optional packages, and
`pnpm install` brings all three. To leave them out, `pnpm install --no-optional` (or `npm install
--omit=optional`), then add only the one your store needs: `npm install --no-save pg` (or `mysql2`,
or `redis`). SQLite and the JSON file need nothing.

The same file holds the page's password, as a hash from `argusd admin hash-password`:

```
ARGUS_STORE=sqlite:~/.local/state/argus/argus.db
ARGUS_PASSWORD_HASH=scrypt:32768:8:1:...
```

Each machine with an agent or the command line has `~/.config/argus/client.json`, with a token from
`argusd admin token NAME`:

```json
{ "url": "http://builder.example.lan:3040", "token": "arg_...", "agent": { "name": "vm" } }
```

After editing `config.json` or `server.env`, `argus reload` (or `systemctl --user reload argusd`)
applies hosts, resources, defaults, the page's address and its password at once. Jobs keep running,
and a job on a host that was removed runs on to its end. A file with a mistake is refused, and the
old settings stay. The store and the listening address take effect at the next restart.

## Hang detection

Argus can warn when a running job looks stuck, so that whoever runs it can look into it. It is a
warning only: nothing is stopped for it. It is off unless the coordinator's `config.json` says

```json
{ "hangWarnings": true }
```

(and `argus reload` turns it on or off at once). A job is **suspect** when

- it has run 3 times its usual time (and 5 minutes past it) with no progress, busy or not;
- or its output, its processes, its I/O and its processor time have all been quiet for its quiet
  window;
- or its output only repeats lines it printed lately, with no new process and no I/O, for that window.

Progress is a new line of output, a new process in the job, or I/O: at least 1 MB (`hangs.ioMin`)
within a minute (`hangs.ioSpan`), read from and written to storage or sent and received over TCP,
beyond what the job's own output files grew by. A virtual machine busy writing its disk is getting
somewhere, even when nothing from inside it reaches the log. A job printing the same lines into its log
isn't made busy by that log. Its `argus run` client reads the job's stdout and stderr when they are
files. The agent on the job's host reads its processes, its processor time and its processes' storage
I/O (`/proc/PID/io`) from the job's scope, and the bytes of their TCP connections from `ss`. A guest
on a tap device has no connection of the job's, so only its disk counts. Processor time never counts
as progress on its own: an emulator stuck in a guest's loop is as busy as a working one. The quiet window comes from the job's history:
half again the longest stretch its last good runs went without progress (each run keeps its own), so
a test that is quiet for a long time by design is let be; before that is known, its usual time; with
no history, 20 minutes. The warning clears when progress comes again. A job that waits on jobs of its
own, such as a test suite, is not judged.

A suspect job shows in `argus status` ("suspect: quiet 25 min, no new processes, little processor
time, 59 min so far, usually done in 2 min"), in `argus status --json` (`suspect`), on the page, as an
event, and on the stderr of its `argus run`. A session waiting in the background for the job to
end hears of it through `argus wait` (Waiting on a job, below).
`argus run --no-hang-warn` keeps one job out of it. The thresholds are `hangs` in `config.json`
([docs/setup.md](docs/setup.md)).

The same switch warns of a **long wait**: a job that has waited 30 minutes (`hangs.longWait`) for
the same reason, while a host it could use, were it not pinned with `--host` or `argus move`, is
idle (active, reporting, running no Argus job, less than a processor busy). One waiting for its
folder or a resource that another Argus job has is let be, since that job ends some day. The
warning names the idle hosts and, for a pinned job, how to let it go (`argus unpin ID`, or
`argus move ID HOST --force`). It shows in `argus status` ("long wait: ..."), in `--json`
(`waitWarn`), on the page, as a `longwait` event, and on the stderr of its `argus run`, again every
10 minutes. Nothing is done to the job: it keeps waiting.

## Waiting on a job

A job's warnings reach its `argus run`'s stderr, which is the job's log. Whoever waits for that
process to exit, such as an AI session running the job in the background, never sees them, because
`argus run` can't exit early without ending the job. `argus wait` is a second process to wait on
beside it. It prints one line and exits when there is something to look at:

| status | when |
|---|---|
| 0 | the job ended (the line gives its own status: `j123 ended: done, status 2 after 0h14m on vm`) |
| 3 | it looks stuck (the same text as `argus status`; needs `hangWarnings`) |
| 4 | it has run `--over` times its usual time (default 2) |
| 5 | a long wait with a host idle that it could use (needs `hangWarnings`) |
| 124 | `--timeout D` passed |
| 2 | no such job |

```sh
ARGUS_ID_FILE=/tmp/build.id argus run -- make test > build.log 2>&1 < /dev/null &   # the job
argus wait --id-file /tmp/build.id                                                # wakes you
```

`argus run` writes its job id to `$ARGUS_ID_FILE` when that is set (and again if the job is queued
anew), and keeps the variable out of the job's own environment, so an `argus run` inside the job
doesn't overwrite it. `argus wait ID` takes an id, `--id-file F` waits up to a minute for the file,
and `--dir D` takes the newest job waiting or running in folder D. After looking at a warning, run
it again with `--new` to let what stands now be and wake on the next thing, or the end. A watcher's
polls keep no lease, so a job whose `argus run` has gone is still let go.

`argus run --heartbeat 30m` (or `ARGUS_HEARTBEAT=30m`) also writes a line to stderr every 30 minutes
while the job runs:

```
argus: j123 still running on vm: 1h35m (usually 0h40m), last new line 0h03m ago, last progress 0h00m ago, cpu 1.8, disk 40 MB/min, net 2 KB/min
```

Progress is as in Hang detection. The processors figure is the average so far, and disk and network
are the recent rates. These lines and the warnings are the client's own, so they never count as the
job's output.

## Documents

- [docs/setup.md](docs/setup.md): installing the coordinator, agents and workers, a reverse proxy,
  and the command line for wherever AI sessions run.
- [docs/claude-snippet.md](docs/claude-snippet.md): a paragraph for a project's `CLAUDE.md` (or any
  agent's instructions) so its sessions run builds and tests through Argus.
- [docs/plan.md](docs/plan.md): the design.

## Tests

```
pnpm install
pnpm test        # the placer's rules, every store, and the whole thing end to end (no database server needed)
ARGUS_TEST_MYSQL=mysql://root:pw@127.0.0.1:3306 ARGUS_TEST_REDIS=redis://127.0.0.1:6379 pnpm test   # and those too
node tools/demo.mjs   # the page with made-up machines and jobs, at http://127.0.0.1:3041/
```

Known vulnerabilities in the production dependencies are checked on every push and pull request
and once a week ([.github/workflows/audit.yml](.github/workflows/audit.yml)), and can be before a
push too: `node .github/node-audit-check.mjs` makes a frozen install of the lockfile in a temporary
folder (your `node_modules` is left alone, and no install scripts run), then runs `pnpm audit --prod`,
and fails on anything rated high or worse, naming the package, the advisory and the version that
fixes it (`--install-hook` makes it this clone's pre-push hook). An advisory judged harmless here
goes in `.audit-allow.json`, with why and until when:

```json
[{ "id": "GHSA-xxxx-xxxx-xxxx", "reason": "only reached from a test helper", "expires": "2027-03-31" }]
```

After its expiry date it fails again, so it is looked at again. Dependabot proposes updates weekly
([.github/dependabot.yml](.github/dependabot.yml)).

## License

GNU Affero General Public License, version 3 or (at your option) any later
version: see [LICENSE](LICENSE) and [NOTICE](NOTICE). If you run a modified Argus
for others over a network, offer them its source.

Versions up to and including commit 1cd4445 were released under the MIT License,
and copies of those keep it.
