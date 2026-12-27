// Hang warnings: a running job that seems to have stopped getting anywhere. Only a
// warning, for whoever runs it to look into; nothing is stopped for it.
//
// What is watched, each where it can be seen:
//   output     the job's client (its stdout and stderr, when they are files): when a
//              line came that it had not printed lately, and when any byte came. A
//              job printing the same few lines over and over gets no new lines.
//   processes  the agent of the job's host (the job's scope): when a process new to
//              the job appeared
//   processor  the same agent: the processor time of the job's scope, which counts
//              as quiet while it grows by less than `cpuIdle` of a processor
// Progress is a new line or a new process. Processor time alone is never progress:
// an emulator stuck in a guest's loop is as busy as a working one.
//
// A job is suspect, once it has run for its quiet window, when
//   overdue    it has run `overdue` times its usual time (and 5 minutes past it),
//              with no progress for its quiet window, busy or not;
//   idle       no new output, no new process and little processor time, all for its
//              quiet window (at least one of output and processes being known);
//   looping    its output grows, but with lines it has printed before, and no new
//              process, for its quiet window.
// The quiet window comes from the job's history: half again the longest stretch
// without progress in its last good runs, between `minQuiet` and `maxQuiet`; before
// that is known, its usual time (between `minQuiet` and `noHistory`); with no
// history at all, `noHistory`. It clears when progress comes again.

const MIN = 60000;
export const HANG_DEFAULTS = { overdue: 3, minQuiet: 5 * MIN, maxQuiet: 60 * MIN, noHistory: 20 * MIN, cpuIdle: 0.05, pastDue: 5 * MIN, longWait: 30 * MIN };

// the watch of a job that starts now (kept on the job, not in the store)
export function newWatch(now) {
  return { since: now, lineAt: null, bytesAt: null, outKnown: false, procs: null, procAt: null, cpu: null, cpuMark: null, cpuAt: null, lastProgress: now, maxGap: 0 };
}

function progress(w, at) {
  if (at <= w.lastProgress) return;
  w.maxGap = Math.max(w.maxGap, at - w.lastProgress);
  w.lastProgress = at;
}

// from the client: how long since a new line and since any byte (seconds), or unknown
export function noteOutput(w, now, { lineQuiet, bytesQuiet, known = true } = {}) {
  if (!known || !Number.isFinite(lineQuiet)) return;
  w.outKnown = true;
  const lineAt = Math.max(now - lineQuiet * 1000, w.since);
  if (w.lineAt == null || lineAt > w.lineAt + 500) {   // a new line since the last word
    if (lineAt > w.since) progress(w, lineAt);
    w.lineAt = lineAt;
  }
  if (Number.isFinite(bytesQuiet)) w.bytesAt = Math.max(now - bytesQuiet * 1000, w.since);
}

// from the agent: how many processes the job has had in all
export function noteProcs(w, now, seen) {
  if (!Number.isFinite(seen)) return;
  if (w.procs != null && seen > w.procs) { w.procAt = now; progress(w, now); }
  if (w.procs == null) w.procAt = w.since;
  w.procs = Math.max(w.procs ?? 0, seen);
}

// from the agent: the job's processor time so far (seconds)
export function noteCpu(w, now, cpu, cpuIdle = HANG_DEFAULTS.cpuIdle) {
  if (!Number.isFinite(cpu)) return;
  if (!w.cpuMark) { w.cpuMark = { t: now, cpu }; w.cpuAt = w.since; w.cpu = cpu; return; }
  w.cpu = cpu;
  if (cpu - w.cpuMark.cpu > cpuIdle * (now - w.cpuMark.t) / 1000 + 0.5) { w.cpuAt = now; w.cpuMark = { t: now, cpu }; }
}

// the longest stretch without progress, to keep with the run (seconds)
export function longestQuiet(w, end) {
  return Math.round(Math.max(w.maxGap, end - w.lastProgress) / 1000);
}

export function quietWindow(j, c = HANG_DEFAULTS) {
  const clamp = ms => Math.min(c.maxQuiet, Math.max(c.minQuiet, ms));
  if (j.usualQuiet) return clamp(1.5 * j.usualQuiet * 1000);
  return j.typical ? Math.min(c.noHistory, clamp(j.typical * 1000)) : c.noHistory;   // its usual time, before its quiet is known
}

const span = ms => (ms < 2 * MIN ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / MIN)} min`);

// null, or why the job looks stuck: { kind, text, overdue }
export function suspectOf(j, now, c = HANG_DEFAULTS) {
  const w = j.watch;
  if (!w || j.state !== 'running' || j.kind === 'hold' || j.startedAt == null) return null;
  const ran = now - j.startedAt, W = quietWindow(j, c);
  if (now - w.since < W) return null;
  const quiet = at => now - (at ?? w.since);
  const line = w.outKnown ? quiet(w.lineAt) : null;
  const bytes = w.outKnown ? quiet(w.bytesAt) : null;
  const procs = w.procs != null ? quiet(w.procAt) : null;
  const cpu = w.cpuMark ? quiet(w.cpuAt) : null;
  const known = [line, procs].filter(x => x != null);
  const still = known.length ? Math.min(...known) : Infinity;    // since the last progress
  const typ = j.typical ? j.typical * 1000 : null;
  const overdue = !!typ && ran > Math.max(c.overdue * typ, typ + c.pastDue);
  let kind = null;
  if (overdue && still >= W) kind = 'overdue';
  else if (known.length && cpu != null && still >= W && cpu >= W) kind = 'idle';
  else if (line != null && line >= W && bytes < W && (procs == null || procs >= W)) kind = 'looping';
  if (!kind) return null;
  const parts = [];
  if (line != null && line >= W) parts.push(bytes < W ? `its output only repeats (no new line for ${span(line)})` : `quiet ${span(line)}`);
  if (procs != null && procs >= W) parts.push('no new processes');
  if (cpu != null) parts.push(cpu >= W ? 'little processor time' : 'busy on the processor');
  if (typ) parts.push(`${span(ran)} so far, usually done in ${span(typ)}${j.typicalFrom ? ` (from ${j.typicalFrom.join(', ')})` : ''}`);
  return { kind, overdue, text: parts.join(', ') };
}
