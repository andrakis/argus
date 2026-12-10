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
argus: j412 waiting: builder's 3 slots are taken (2 of 2 waiting)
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
argus run [--needs chrome-9222] [--remote-ok] [--heavy network] [--host H] [--no-slot] -- CMD...
argus hold chrome-9222 --for 30m     # take a resource by hand; argus release ID
argus status                         # machines, resources, running and waiting jobs
argus cancel ID | move ID HOST | drain HOST | pause HOST | resume HOST
argus login-link                     # a one-time link that logs a browser in (or set a password)
```

`argus help` has the options. How jobs are placed, and why, is in [docs/plan.md](docs/plan.md).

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

## License

MIT, see [LICENSE](LICENSE).
