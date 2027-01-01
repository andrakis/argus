// Hang warnings (server/hang.mjs): made-up jobs, reported on every 30 s as the client
// and the agent would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newWatch, noteOutput, noteProcs, noteCpu, noteIo, activityOf, suspectOf, longestQuiet, quietWindow, HANG_DEFAULTS } from '../server/hang.mjs';

const MIN = 60000;

// a job from 0 to `until` ms; each step(t) says what it did up to t:
// { line: a new line came at t, bytes: bytes came at t, procs: processes so far, cpu: its processor time,
//   disk / net: its I/O so far (bytes; the agent's count), out: how much its output files have grown }
function simulate({ typical = null, usualQuiet = null, until, step }) {
  const j = { id: 'j1', state: 'running', kind: 'run', startedAt: 0, typical, usualQuiet, watch: newWatch(0) };
  let lineAt = 0, bytesAt = 0, cpu = 0, procs = 1;
  const seen = [];
  for (let t = 30000; t <= until; t += 30000) {
    const s = step(t) || {};
    if (s.line) lineAt = bytesAt = t;
    if (s.bytes) bytesAt = t;
    if (s.procs != null) procs = s.procs;
    if (s.cpu != null) cpu = s.cpu;
    noteOutput(j.watch, t, { lineQuiet: (t - lineAt) / 1000, bytesQuiet: (t - bytesAt) / 1000 });
    noteProcs(j.watch, t, procs);
    noteCpu(j.watch, t, cpu);
    if (s.disk != null || s.net != null) {
      noteOutput(j.watch, t, { lineQuiet: (t - lineAt) / 1000, bytesQuiet: (t - bytesAt) / 1000, outBytes: s.out ?? 0 });
      noteIo(j.watch, t, { disk: s.disk ?? 0, net: s.net ?? 0 });
    }
    seen.push([t, suspectOf(j, t)]);
  }
  return { j, seen, last: seen.at(-1)[1], first: seen.find(([, s]) => s) };
}

test('overdue and silent: flagged, saying how long it has been quiet and how long it usually takes', () => {
  // usually 2 min; this one printed for a minute, then nothing: no processes, ~1% of a processor
  const r = simulate({ typical: 120, usualQuiet: 40, until: 59 * MIN, step: t => ({ line: t <= MIN, cpu: t / 1000 * 0.01 }) });
  assert.equal(r.last.kind, 'overdue');
  assert.match(r.last.text, /^quiet 58 min, no new processes, little processor time, 59 min so far, usually done in 2 min$/);
  // flagged as idle once its window (5 min at least) had passed in silence, then as overdue
  assert.ok(r.first[0] >= 5 * MIN && r.first[0] <= 6 * MIN, `first flagged at ${r.first[0] / MIN} min`);
  assert.equal(r.first[1].kind, 'idle');
});

test('quiet by design, within what its history allows: not flagged', () => {
  // a test that waits 15 minutes in silence in each run, as its good runs did (usualQuiet 900 s)
  const r = simulate({ typical: 30 * 60, usualQuiet: 900, until: 28 * MIN,
    step: t => ({ line: t < 5 * MIN || t > 20 * MIN, cpu: t / 1000 * 0.01 }) });
  assert.equal(quietWindow(r.j), 1350000);
  assert.ok(r.seen.every(([, s]) => !s), 'never suspect');
  assert.ok(longestQuiet(r.j.watch, 28 * MIN) >= 900, 'and it keeps how long it was quiet, for the next run');
});

test('a busy loop: processor time never clears it; overdue flags it', () => {
  // an emulator stuck in a guest's loop: a processor flat out, no output, no new processes
  const r = simulate({ typical: 120, usualQuiet: 30, until: 20 * MIN, step: t => ({ line: t <= 30000, cpu: t / 1000 }) });
  assert.equal(r.last.kind, 'overdue');
  assert.match(r.last.text, /busy on the processor/);
  // with no history it is not overdue, and busy: no warning
  const n = simulate({ until: 40 * MIN, step: t => ({ line: t <= 30000, cpu: t / 1000 }) });
  assert.equal(n.last, null);
});

test('an output loop: the same lines again and again count as no progress', () => {
  // new bytes every half minute, but lines it printed before; busy; no history
  const r = simulate({ until: 30 * MIN, step: t => ({ line: t <= MIN, bytes: true, cpu: t / 1000 }) });
  assert.equal(r.last.kind, 'looping');
  assert.match(r.last.text, /its output only repeats \(no new line for 29 min\), no new processes/);
  assert.ok(r.first[0] >= HANG_DEFAULTS.noHistory, 'not before its window');
});

test('recovery clears it: a new line or a new process is progress again', () => {
  const stuck = (extra) => simulate({ typical: 120, usualQuiet: 30, until: 12 * MIN,
    step: t => ({ line: t <= MIN, cpu: 0.5, ...(t === 12 * MIN ? extra : {}) }) });
  assert.equal(simulate({ typical: 120, usualQuiet: 30, until: 11.5 * MIN, step: t => ({ line: t <= MIN, cpu: 0.5 }) }).last.kind, 'overdue');
  assert.equal(stuck({ line: true }).last, null, 'a new line clears it');
  assert.equal(stuck({ procs: 2 }).last, null, 'a new process clears it');
  assert.equal(stuck({ cpu: 500 }).last?.kind, 'overdue', 'processor time does not');
});

test('a job with nothing watched (no output file, no scope) is judged by overdue alone', () => {
  const j = { state: 'running', kind: 'run', startedAt: 0, typical: 60, watch: newWatch(0) };
  assert.equal(suspectOf(j, 5 * MIN), null);
  assert.equal(suspectOf({ ...j, typical: null }, 60 * MIN), null);
  assert.equal(suspectOf(j, 7 * MIN).kind, 'overdue');
  assert.equal(suspectOf(j, 7 * MIN).text, '7 min so far, usually done in 60 s');
});

const MB = 1 << 20;

test('I/O is progress: a guest writing its disk, though its log only repeats, is not suspect', () => {
  // a long install: the same lines over and over for hours, busy, no new processes; its VM writes 5 MB a minute
  const busy = simulate({ until: 90 * MIN, step: t => ({ line: t <= MIN, bytes: true, cpu: t / 1000, disk: t / MIN * 5 * MB, out: t / 1000 * 100 }) });
  assert.ok(busy.seen.every(([, s]) => !s), 'never suspect');
  const a = activityOf(busy.j.watch, 90 * MIN);
  assert.ok(a.lastProgress <= 30000, `progress lately (${a.lastProgress} ms ago)`);
  assert.ok(Math.abs(a.diskRate - 5 * MB) < 0.1 * MB, `its disk rate (${a.diskRate})`);
  assert.equal(a.netRate, 0);
  // the same without the disk: looping, as before
  const still = simulate({ until: 90 * MIN, step: t => ({ line: t <= MIN, bytes: true, cpu: t / 1000, disk: 0, out: t / 1000 * 100 }) });
  assert.equal(still.last.kind, 'looping');
  assert.match(still.last.text, /its output only repeats .*, no new processes, little I\/O, busy on the processor/);
});

test('I/O that is only its own log growing is not progress', () => {
  // it writes 2 MB of repeated lines a minute to its log, and that is all its disk does
  const r = simulate({ until: 40 * MIN, step: t => ({ line: t <= MIN, bytes: true, cpu: t / 1000, disk: t / MIN * 2 * MB, out: t / MIN * 2 * MB }) });
  assert.equal(r.last.kind, 'looping');
  // the log's size told half a minute late (the client reports less often than the agent)
  const late = simulate({ until: 40 * MIN, step: t => ({ line: t <= MIN, bytes: true, cpu: t / 1000, disk: t / MIN * 2 * MB, out: Math.max(0, t - 30000) / MIN * 2 * MB }) });
  assert.equal(late.last.kind, 'looping');
});

test('a trickle of I/O (under ioMin a span) is not progress; network traffic is', () => {
  const trickle = simulate({ typical: 120, usualQuiet: 30, until: 30 * MIN, step: t => ({ line: t <= 30000, cpu: t / 1000, disk: t / 1000 * 4096 }) });
  assert.equal(trickle.last.kind, 'overdue');
  const net = simulate({ typical: 120, usualQuiet: 30, until: 30 * MIN, step: t => ({ line: t <= 30000, cpu: t / 1000, net: t / MIN * 3 * MB }) });
  assert.equal(net.last, null, 'a download under way is progress');
  assert.ok(activityOf(net.j.watch, 30 * MIN).netRate > 2 * MB);
});

test('an agent that sends no I/O leaves the verdicts as they were', () => {
  const w = newWatch(0);
  noteIo(w, 1000, undefined);
  noteIo(w, 2000, {});
  assert.equal(w.ioMark, null);
  assert.deepEqual(activityOf(w, 5000), { lastProgress: 5000, diskRate: null, netRate: null });
});
