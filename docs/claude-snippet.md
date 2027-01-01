# A snippet for a project's instructions

Paste this into a project's `CLAUDE.md` (or `AGENTS.md`, or whatever instructions its AI sessions
read), and edit the resource names and the commands to the project's own.

---

## Heavy work goes through Argus

Builds, test suites, benchmarks and browser tests share a few machines with other projects' sessions.
Run them through Argus, which starts each when and where there is room, and shares the Chromes:

- `argus run -- npm test` (or any command): waits for a slot, then runs. Its output and exit status
  are the command's own; it prints why it waits. Never start a long build or test without it.
- Browser tests over CDP: `argus run --needs chrome-9222 -- npm run gate:ui`. **Never connect to a
  CDP port without a claim**: another session's test may be driving that browser. For several
  commands in a row, `argus hold chrome-9222 --for 30m` (prints an id), then `argus release ID`.
- `--remote-ok` lets a job run on another machine that shares this folder, when this one is full.
  Use it for builds and tests that need nothing but the folder (no fixed ports, no files outside the
  project, no browser).
- `--fit-make` lowers a make's `-jN` to the processors the job is given (it is pinned to them);
  a script can read `ARGUS_CORES`. A host whose load is well past its processors takes no new job.
- A long job in the background: also run `argus wait` in the background, so you hear when the job
  looks stuck or runs long, not only when it ends. Its warnings go to the job's log, which you
  won't be reading:
  `ARGUS_ID_FILE=/tmp/t.id argus run -- npm test > t.log 2>&1 < /dev/null` and, beside it,
  `argus wait --id-file /tmp/t.id`. That prints one line and exits: 0 the job ended (with its
  status), 3 it may be stuck, 4 it has run twice its usual time, 5 it waits long while a machine is
  idle. On 3 or 4, look (`argus status`, the log's tail). A warning isn't a failure, and nothing is
  stopped for it. Then `argus wait ID --new` to keep watching.
- "STOPPED AT ITS MEMORY CAP" (status 137) is not a test failure: the job used more memory than it
  may. Look for what grew; if it really needs that much, `argus run --mem 3G -- ...`.
- `argus status` shows every machine's load, what runs, what waits and why. Look at it before
  deciding a machine is slow or a test is flaky. `argus recent` lists jobs that ended, with their
  exit status and time taken.
- Don't cancel, move or pause other sessions' jobs; ask the user.

---

Notes for the person adding it:

- With no shell on the main host (a Windows session that runs builds over ssh), write the commands
  as `ssh me@builder 'cd ~/src/game && ~/bin/argus run -- npm test'`.
- A project with its own lock or gate script can call `argus run` from inside it, so sessions keep
  using the script they know.
