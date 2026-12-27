# Argus: a plan

Argus coordinates the heavy work of a few home machines: builds, test suites and browser tests,
for every project, started by people or by AI coding sessions. It decides **where and when** each
job runs, so that

- no machine is piled up (a build waits, or goes to an idle machine, instead of pushing a
  10-processor machine's load past 10): while a host runs jobs, a 1-minute load over its
  processor count (times `loadMax`, default 1) lets it take no new one, and a make's `-j` is held to
  the processors its job is pinned to (`--fit-make`);
- a shared resource, such as a Chrome that tests drive over the DevTools protocol (CDP), is used by
  one job at a time;
- a machine that is busy with something else (its Chrome is running a browser test, or its owner
  wants it) takes no heavy work;
- you can watch it all on one web page, and move, cancel, pause or drain from there.

It starts from a working shell tool, `c4-lock` (one project's build lock: FIFO tickets, slots
pinned to processors, a lock per folder, stall reports, a time limit, other machines' slots over
ssh). Argus makes that general, central and visible, and `c4-lock` becomes a thin wrapper over it.

## Words

| Word | Meaning |
|------|---------|
| **host** | a machine that runs jobs. It takes jobs while its processors and memory have room; **slots** is the most it runs at once, and **cores** what a job counts for when nothing better is known. |
| **main host** | where the coordinator runs and most sessions start jobs. Other hosts mount its project folders (NFS or sshfs) at the same paths. |
| **job** | one command line, run in one folder, for one project. It waits, runs, ends. |
| **resource** | anything else a job needs that only N jobs may use at once, e.g. `chrome-9222` (capacity 1). |
| **claim** | a job's hold on a slot or a resource, kept alive by a heartbeat (a **lease**). A claim whose holder has gone is let go within 30 s. |
| **agent** | a small process on each host that reports its load and runs the coordinator's stop/continue/kill orders. |

## Pieces

```
                         web page (HTTPS, via your reverse proxy)
                                  |
   argus CLI  ---HTTP--->  argusd (coordinator, main host)  <---HTTP---  argus agent (every host)
   c4-lock    (wrapper)       queue, hosts, resources,                    load, memory, CPU busy,
       |                      leases, Postgres                            top processes, CDP users,
       |                                                                  legacy lock files;
       +-- runs the job: here, or over ssh on another host                stop / continue / kill
           (argus-remote-run there)
```

1. **`argusd`**, the coordinator. Node, one process (a systemd user service), its only dependency
   the Postgres driver. Keeps the hosts, resources and queue; places jobs; serves the HTTP API and
   the web page; records everything in Postgres (see *Storage*), so a restart loses nothing
   (running jobs keep running and re-attach).
2. **`argus agent`**, on each host, every 5 s: processors and how busy they are (from
   `/proc/stat`, not the lagging load average), load, memory, disk, the top processes by CPU with
   their folder (so the page shows *what* is loading a machine outside Argus), whether the shared
   folders are mounted, and on the host with the CDP ports, which processes are connected to
   them. It carries out stop/continue/kill orders for job process groups.
3. **`argus` CLI**, for people and sessions (see below). `argus run` is the job's parent: it waits
   for a grant, then runs the job itself (on this host) or over ssh (on another), so the job's
   output, exit status, Ctrl+C and stdin behave as if it were run directly. Same model as
   `c4-lock` today, which is proven.
4. **`argus-remote-run`**, on each worker: runs a job sent over ssh, in its folder, pinned, at nice
   10, in its own session; it gets the job's environment on stdin, and kills the job's whole
   process group when the ssh channel closes (the caller died or cancelled). This is `c4-remote-run`
   with the environment sent on the same connection.
5. **The web page**, served by `argusd`.
6. **`c4-lock`**, rewritten as a wrapper (below).
7. Later: an **MCP endpoint** on `argusd` (`/mcp`), so Claude clients without a shell on the main
   host can watch and manage (status, hold, cancel, move, drain).

## Placing a job

A job asks for: a folder, a command, optionally `--needs RES[,RES]`, `--host H` (only there),
`--remote-ok` (may run on a host that shares its folder), `--cores N`, `--no-slot` (needs only its
resources, e.g. a light browser check), `--limit`, `--label`.

Waiting jobs are looked at oldest first, every time something changes. A job may start on a host
when all of these hold:

- the host is **active** (not drained or paused) and its agent has reported in the last 20 s,
  with its shared folders mounted;
- the job may run there: it is the main host, or the job is `--remote-ok` and its folder is under a
  path the host shares; a resource bound to a host (the CDP ports are on the main host) keeps the
  job there;
- the host runs fewer than its **slots** jobs, and its processors have room for this one: busy
  processors not accounted for by Argus jobs, plus its Argus jobs' cores, plus this job's, must fit
  in the host's processors (with `overcommit` to spare). A job counts the cores it asked for
  (`--cores`), else as many as its last good runs kept busy on average (their processor time over
  their time), else the host's `cores`; it is pinned to that many of the host's least used
  processors;
- every resource the job needs has room;
- the host is not **kept quiet** by a resource that is held (see below);
- no older waiting job is waiting for a slot on this host (no overtaking on the same host; a
  younger job may still go to another host the older one cannot use, and a job waiting for a
  *resource* reserves nothing).

Among the hosts that pass, the first in the config's order wins: the main host, then the workers.
So, as today, work goes elsewhere only when the main host is full or busy. A job moved from the page
goes only to the host it was moved to. Only one job per folder runs at a time (on by default,
`--share-folder` to turn it off), as with `c4-lock`.

### Quiet hosts

A resource can name hosts it keeps quiet: `chrome-9222` keeps the laptop whose Chrome it is
quiet. While it is held, that host takes no new jobs; and a job that needs it waits until the
host's running jobs end, taking no new ones meanwhile (`onBusy: "wait"`). The other choice,
`onBusy: "pause"`, stops the host's jobs (SIGSTOP) for the length of the browser test and continues
them after: no wait, but a job with wall-clock timeouts may fail. `wait` is the default.

### Holding a resource by hand

`argus hold chrome-9222 --for 30m` takes a lease that lasts until `argus release ID` or the time
runs out, for a session that pokes a browser over several commands. `argus run --needs chrome-9222
-- npm run gate:ui` is the usual way.

### Work outside Argus

The agent on the main host sees connections to the CDP ports. A connection from a process that is
not part of the job holding the resource marks the resource **busy outside Argus** (shown on the
page with the process and its folder), and Argus grants it to no one until it ends. Likewise the
old `c4-lock`'s lock files: a slot whose lock file is held by an old `c4-lock` (one started before
the switch) counts as taken. So the switch-over needs no quiet moment.

## Managing

From the page and the CLI:

- **cancel** a waiting or running job (running: SIGTERM to every process of the job -- its session, and any
  carrying its ARGUS_JOB mark -- and SIGKILL 10 s later to what is left). What a job leaves running when it
  ends by itself is stopped the same way 2 s after, and noted on the job, unless it ran with `--leave-running`;
- **move** a waiting job to a host (it then goes only there);
- **drain** a host: it takes no new jobs; running ones finish;
- **pause** a host: drain, and stop (SIGSTOP) its running jobs until **resume**;
- **resume** a host: active again, stopped jobs continue.

With `hangWarnings` on in the settings, a running job that looks stuck gets a **warning**, never a stop: in `argus status` ("suspect: quiet
25 min, no new processes, little processor time, 59 min so far, usually done in 2 min"), on the page,
in `--json` (`suspect`), as an event, and on the stderr of the `argus run` that runs it, so the session
that started it can look into it. It is suspect when it is overdue (3 times its usual time, and 5
minutes past it) with no progress for its quiet window; or when its output, its processes and its
processor time have all been quiet for that window; or when its output only repeats lines it has
printed lately. Progress is a new line of output (its client reads its stdout and stderr when they are
files) or a new process in it (its host's agent reads its scope); processor time never counts, as an
emulator stuck in a guest's loop is as busy as a working one. The quiet window is half again the
longest stretch its last good runs went without progress (kept with each run), so a test that is
quiet by design is let be; before that is known, its usual time; with no history, 20 minutes. The
warning clears when progress comes again. A job waiting on jobs of its own (a test suite) is not
judged, nor one run with `--no-hang-warn`. The thresholds are `hangs` in the settings (docs/setup.md).

The same switch warns of a **long wait**: a waiting job whose reason has stayed the same (figures in
it aside) for `hangs.longWait` (30 minutes) while a host it could use, ignoring its pin, is idle. One
waiting for a folder or resource another Argus job holds is let be. It is a warning only.

What can never run is not queued. `sched.mjs` has `cannotEver()`, built from the same checks
`place()` makes: a worker that does not share (or copy) the folder, one the job may not go to (no
`--remote-ok`, projects, tags), resources missing or tied to another host, a cap above a host's
memory less its reserve (as the host last reported it; one never heard from is not judged on
memory). A job pinned to such a host, or one no host could take, is refused when it is queued
(`argus run` exits 2), and one already waiting when new settings or a host's report rule it out ends
as cancelled by Argus, its note "refused: ...". Drained, paused, full or silent hosts are waits.
A host's memory is its last report's, kept in the store (`host_mem`), so this holds across a restart
before the host reports again; the refusal gives that figure's age.

History is kept by host (`hostPast` on a job, from `pastOf()` of its runs on each host): on a host,
its runs there say its usual time, memory, processors and quiet; where there are none, its runs on
other hosts do, unscaled, and the view marks the time `typicalFrom` those hosts. The placer counts a
job's memory and processors on each host it considers by the same rule (`onHost()`).

Time limits and stall reports carry over from `c4-lock`: a job running past `--report` (default
2 h) gets a report (its processes, their CPU over a minute, its files open for writing and their
last lines); past `--limit` (default 4 h; 0 for none) it is stopped.

## The CLI

```
argus run [OPTIONS] -- CMD [ARGS...]   wait for a grant, run CMD, exit with its status
argus hold RES [--for 30m]             take a resource by hand; prints a lease id
argus release ID
argus status [--json]                  hosts, resources, running and waiting jobs
argus cancel ID | move ID HOST [--force] | unpin ID
argus drain HOST | pause HOST | resume HOST
argus agent                            run the agent (on a host, as a service)
argus login-link                       a one-time link that logs a browser in
argus token create NAME                a token for an agent or a client
```

`move` and `unpin` change a waiting job only, and its client keeps waiting. A job queued with
`--host H` moves elsewhere only with `--force`, which pins it to the new host instead; `unpin` drops
its host (`--host`, or an earlier move) so the placer chooses. Neither lets a job queued without
`--remote-ok` leave the main host, nor frees it from a resource bound to one host. Both are logged
with who did it, and kept with the job across a restart of the coordinator.

`argus status` and `argus run`'s waiting lines are written to be read by an AI session as well as a
person: one line per thing, with who, where, and how long.

## c4-lock as a wrapper

`c4-lock` keeps its interface: `c4-lock CMD...`, `c4-lock --status`, `C4_LOCK_DIR`, `C4_LOCK_REMOTE`,
`C4_LOCK_LIMIT`, `C4_LOCK_REPORT`, its messages, its stall-report folder, and its rule of which jobs
may leave the main host (the project-specific part stays in the wrapper). It becomes:

1. work out the folder and whether the job may go elsewhere (today's `may_go`);
2. `exec argus run --project c4 --dir ... [--remote-ok] -- CMD...`;
3. if the coordinator does not answer, run the old script (kept as `c4-lock.legacy`) instead, so a
   build never fails because Argus is down.

On the main host, a job granted slot *k* also takes the old lock file for slot *k*, so a plain
`flock` on the old lock file still counts as a slot, and old and new never share a slot.
It is installed with an atomic `mv`, because a running shell script reads its file as it goes.

## Storage

A store behind a small interface (`server/stores/`): SQLite by default (Node's own `node:sqlite`,
no server, no package), a JSON text file, or Postgres; chosen by `ARGUS_STORE` in
`~/.config/argus/server.env` (never in the repository). One test suite runs against all of them.
MySQL/MariaDB and Redis too, their drivers loaded only when chosen. Placing jobs works from memory: the queue and the leases are small and change every few seconds.
Every change is written through to the store, and a restarted `argusd` reloads the waiting and
running jobs from it. Tables (SQL stores; the JSON file keeps the same records as lines):

| Table | Holds |
|-------|-------|
| `jobs` | every job: command, folder, project, needs, where and when it waited, ran and ended, exit status, who cancelled or moved it |
| `events` | what happened, one row each (granted, moved, drained, lease lost, stall report, ...), for the page's log |
| `hosts` | each host's state (active, drained, paused), set from the page or the CLI |
| `samples` | each host's processors busy, load and memory, a row a minute, kept 30 days, for charts |
| `tokens` | API tokens, hashed; login links and sessions |
| `migrations` | which schema files have run (plain numbered `.sql` files, run in order at start) |

The history is what makes a database worth it: how long a project's `make test-x` usually takes,
the most memory and processors it used, and where. A job's past runs are found by what it is (its
command less what only says how it runs, `server/jobkey.mjs`), so `make -s -j4 test-x` from a script
and `make test-x` by hand share theirs, so a later version can place the long jobs first and say "about 20 min" in `argus
status`. If the database stops answering, `argusd` keeps placing jobs from memory, retries the
writes, and the page says so. The tests run against PGlite (Postgres in-process), SQLite and a
JSON file, so they need no database server.

## Security and privacy

- **The repository holds no machine details.** Hosts, addresses, ssh targets, ports, paths and
  tokens live in `~/.config/argus/` on each machine. The repository has `config.example.json` with
  made-up names (`builder`, `vm`, `laptop`).
- Every API call needs a token (`Authorization: Bearer ...`) or the page's login cookie, except
  `/api/health`. Tokens are stored hashed. The login cookie comes from the page's password
  (`ARGUS_PASSWORD_HASH`, an scrypt hash, or `ARGUS_PASSWORD` in `server.env`, as code-server
  does it; five wrong guesses from one address, or thirty from all, wait 15 minutes) or from a
  one-time link (`argus login-link`); it is `HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS.
- `argusd` listens on the LAN port the agents use; the page is meant to be reached through a reverse
  proxy with HTTPS under your own domain.
- The job's environment goes to the host that runs it (as with `c4-lock`), over ssh, never through
  the coordinator.

## Setup and instructions for sessions

`docs/setup.md`: installing `argusd` and the agent (systemd user units), adding a host, a token,
the reverse proxy, and, for each place Claude runs:

- **Linux with a shell on the main host** (code-server, remote ssh): the CLI is on `PATH`; nothing
  else to do.
- **Windows (VS Code, Claude Desktop)**: sessions there already run their build commands over ssh on
  the main host, so they use the CLI the same way (`ssh main 'argus run ...'`). Later, the MCP
  endpoint for watching and managing without a shell.
- **WSL**: as Linux; it can also become a worker (an agent and `argus-remote-run`, with the project
  folders mounted).

`docs/claude-snippet.md`: a paragraph to paste into a project's `CLAUDE.md`, telling sessions to run
builds, test suites and browser tests through `argus run` (with `--needs chrome-NNNN` for CDP), to
look at `argus status` before blaming a slow machine, and never to drive a CDP port without a claim.

## Tests

`node --test`: the placer as a pure function (state in, grants out) for each rule above; an
end-to-end run with a coordinator on a spare port, a PGlite database, and two "hosts" on the
same machine (the second run through `argus-remote-run` without ssh), covering run, cancel, move,
drain, pause, lease expiry, coordinator restart and the CDP and legacy-lock checks; and the
`c4-lock` wrapper against a throwaway lock folder, as `c4-lock`'s own tests did.

## Phases

1. **First version** (this plan): `argusd`, agents on the three hosts, slots and resource claims,
   the CLI, the `c4-lock` wrapper, the web page, setup docs, the session snippet.
2. **Next**: the MCP endpoint; a Windows agent and a WSL worker; more hosts; a per-project file
   (`.argus.json`) saying which commands may leave the main host; history and charts on the page.
3. **Maybe**: jobs run by the agent and streamed back through the coordinator, for clients that
   cannot ssh to the workers.
