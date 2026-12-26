// A job's history: found by what the job is, and what its past runs say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobKey, keyOf } from '../server/jobkey.mjs';
import { pastOf } from '../server/coord.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { jobStats, endNotes } from '../lib/agent.mjs';

test('make: -s, -j, -l, -k, -w, -O and -o leave what the job is alone; targets and variables do not', () => {
  const plain = ['make', 'test-x'];
  for (const argv of [
    ['make', '-s', 'test-x'],
    ['make', '-j', '4', '-s', 'test-x'],
    ['make', '-j4', '--silent', 'test-x'],
    ['make', '--jobs=8', '-l', '3.5', 'test-x'],
    ['make', '-j', 'test-x'],
    ['make', '-sk', '-w', '--no-print-directory', '-Oline', 'test-x'],
    ['make', '-s', '-o', 'all', '-o', 'c4bb-images', '-oc4', '--old-file=x', '--assume-old', 'y', 'test-x'],
    ['/usr/bin/make', '-s', 'test-x'],
  ]) assert.deepEqual(jobKey(argv), [argv[0], 'test-x'], JSON.stringify(argv));
  assert.deepEqual(jobKey(['make', 'test-x', 'V=1']), ['make', 'test-x', 'V=1']);
  assert.deepEqual(jobKey(['make', '-C', 'sub', 'test-x']), ['make', '-C', 'sub', 'test-x']);
  assert.notEqual(keyOf(['make', 'test-y']), keyOf(plain));
  assert.equal(keyOf(['gmake', '-j2', 'all']), keyOf(['gmake', 'all']));
});

test('a shell wrapper that only loads nvm is what it runs', () => {
  assert.deepEqual(jobKey(['bash', '-c', 'source ~/.nvm/nvm.sh >/dev/null && make -s check']), ['make', 'check']);
  assert.deepEqual(jobKey(['sh', '-c', '. /home/u/.nvm/nvm.sh && node t.mjs']), ['node', 't.mjs']);
  assert.deepEqual(jobKey(['bash', '-c', 'make test-x']), ['make', 'test-x']);
  // anything more than plain words stays a script, less the nvm part
  assert.deepEqual(jobKey(['bash', '-c', 'source ~/.nvm/nvm.sh && make a | tee log']), ['bash', '-c', 'make a | tee log']);
  assert.deepEqual(jobKey(['bash', '-c', 'cd x; make']), ['bash', '-c', 'cd x; make']);
  // a script with arguments of its own is left as it is
  assert.deepEqual(jobKey(['sh', '-c', 'make "$1"', 'x', 'a']), ['sh', '-c', 'make "$1"', 'x', 'a']);
  assert.deepEqual(jobKey(['node', 'x.mjs', '-s']), ['node', 'x.mjs', '-s']);
  assert.equal(keyOf(null), null);
  assert.equal(keyOf([]), null);
});

test('past runs: the usual time of good ones, their most memory and processors, a stop at the cap', () => {
  const T = 1e12;
  const run = (secs, o = {}) => ({ state: 'done', rc: 0, startedAt: T, endedAt: T + secs * 1000, ...o });
  assert.deepEqual(pastOf([]), { typical: null, usualMem: null, usualCores: null, usualQuiet: null });
  // the longest a good run went without progress (hang warnings); a failed one's does not count
  assert.equal(pastOf([run(10, { maxQuiet: 40 }), run(10, { maxQuiet: 90 }), run(10, { rc: 1, maxQuiet: 900 })]).usualQuiet, 90);
  const p = pastOf([
    run(10, { peakMem: 3e8, cpuSec: 12 }),          // 1.2 processors
    run(20, { peakMem: 5e8, cpuSec: 10 }),
    run(30, { rc: 2, peakMem: 9e9, cpuSec: 300 }),  // a failure: counts for none
    run(40),                                        // no samples: time only
  ]);
  assert.equal(p.typical, 20);
  assert.equal(p.usualMem, 5e8);
  assert.equal(p.usualCores, 1.2);
  // one stopped at its cap needs that much at least
  assert.equal(pastOf([run(5, { rc: 137, oom: 'cap', cap: 2 ** 30 }), run(5, { peakMem: 1e8 })]).usualMem, 2 ** 30);
  // only the last five count
  const many = [1, 1, 1, 1, 1, 9].map(m => run(10, { peakMem: m * 1e8 }));
  assert.equal(pastOf(many).usualMem, 1e8);
});

test("the agent reads each job's scope: memory less its page cache, its processor time and its processes", () => {
  const slice = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-slice-'));
  try {
    const scope = (name, files) => {
      fs.mkdirSync(path.join(slice, name));
      for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(slice, name, f), v);
    };
    scope('argus-job-j7-123.scope', { 'memory.current': '500000000\n', 'memory.stat': 'anon 1\nactive_file 100000000\ninactive_file 50000000\n', 'cpu.stat': 'usage_usec 2500000\nuser_usec 2000000\n', 'cgroup.procs': '41\n42\n' });
    scope('argus-job-j8-9.scope', { 'memory.current': '1000\n', 'memory.stat': 'anon 1000\n' });     // no cpu.stat
    scope('other.scope', { 'memory.current': '5\n', 'memory.stat': '' });
    assert.deepEqual(jobStats(slice), { j7: { mem: 350000000, cpu: 2.5, pids: [41, 42] }, j8: { mem: 1000, cpu: null, pids: [] } });
    assert.deepEqual(jobStats(path.join(slice, 'none')), {});
  } finally { fs.rmSync(slice, { recursive: true, force: true }); }
});

test('the notes scopes leave as they end are read once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-end-'));
  try {
    fs.writeFileSync(path.join(dir, 'argus-job-j7-12'), '52428800 1500000\n');
    fs.writeFileSync(path.join(dir, 'argus-job-j8-3'), '1000 \n');                 // no cpu.stat there
    fs.writeFileSync(path.join(dir, 'argus-job-j9-4.tmp'), '1 1\n');               // still being written
    fs.writeFileSync(path.join(dir, 'stray'), 'x');
    assert.deepEqual(endNotes(dir), { j7: { mem: 52428800, cpu: 1.5 }, j8: { mem: 1000, cpu: null } });
    assert.deepEqual(fs.readdirSync(dir), ['argus-job-j9-4.tmp']);
    assert.deepEqual(endNotes(dir), {});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// a real scope, where the user's systemd can make one with a memory cap
const CAP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'argus-cap');
// (in a process group of its own, as a job is: a signal to the job's group stays there)
let capEnd = null;
const capRun = (unit, ...cmd) => new Promise(r => {
  const c = spawn(CAP, [unit, String(300 << 20), '0', ...cmd], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ARGUS_END_DIR: capEnd } });
  let out = '', err = '';
  c.stdout.on('data', d => { out += d; });
  c.stderr.on('data', d => { err += d; });
  const t = setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} }, 30000);
  c.on('close', (code, sig) => { clearTimeout(t); r({ code: code ?? 128 + (os.constants.signals[sig] || 0), out, err }); });
});

test('a capped job leaves its note as it ends, and ends as its command did', async t => {
  const end = capEnd = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-end-'));    // a folder of its own: the real agent reads its own
  t.after(() => fs.rmSync(end, { recursive: true, force: true }));
  const unit = `argus-job-j${900000 + (process.pid % 99999)}-${process.pid}`;
  const r = await capRun(unit, 'sh', '-c', 'head -c 30000000 /dev/zero | tail -c 1 >/dev/null; exit 3');
  if (/no memory cap on this job/.test(r.err)) { t.skip('no memory cap here'); return; }
  assert.equal(r.code, 3, r.err);
  const note = fs.readFileSync(path.join(end, unit), 'utf8').trim().split(' ').map(Number);
  fs.rmSync(path.join(end, unit), { force: true });
  assert.equal(note.length, 2);
  assert.ok(note[0] > 0 && note[0] < 300 << 20, `memory ${note[0]}`);
  assert.ok(note[1] >= 0, `processor time ${note[1]}`);
  // a command that a signal ends: 128 + N, as before
  const k = await capRun(`${unit}x`, 'sh', '-c', 'kill -TERM $$');
  fs.rmSync(path.join(end, `${unit}x`), { force: true });
  assert.equal(k.code, 143);
  // its own handling of a signal sent to the whole group still runs
  const h = await capRun(`${unit}y`, 'sh', '-c', 'trap "exit 9" TERM; kill -TERM 0; sleep 1; exit 1');
  fs.rmSync(path.join(end, `${unit}y`), { force: true });
  assert.equal(h.code, 9);
});

// the remote runner: the coordinator's processors, from the job's environment block
const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'argus-remote-run');
const runner = (cores, env) => new Promise(r => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-pin-'));
  const c = spawn(RUNNER, [`jpin${process.pid}${cores}`, String(cores), '0', dir, '0', 'sh', '-c', 'grep Cpus_allowed_list /proc/self/status'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ARGUS_MOUNT_HOOK: '/nonexistent', ARGUS_RUN_DIR: dir } });
  let out = '';
  c.stdout.on('data', d => { out += d; });
  c.stdin.write(env + '#argus-env-end\n');          // held open: closing it would stop the job
  c.on('close', code => { c.stdin.destroy(); fs.rmSync(dir, { recursive: true, force: true }); r({ code, out: out.trim() }); });
});

test('a remote job runs on the processors its environment block names (ARGUS_PIN), and only a slot job', async t => {
  if (os.cpus().length < 2 || !fs.existsSync('/usr/bin/taskset')) { t.skip('needs two processors and taskset'); return; }
  const last = os.cpus().length - 1;
  assert.deepEqual(await runner(1, `export ARGUS_PIN=${last}\n`), { code: 0, out: `Cpus_allowed_list:\t${last}` });
  assert.deepEqual(await runner(1, 'export ARGUS_PIN=0\n'), { code: 0, out: 'Cpus_allowed_list:\t0' });
  const all = (await runner(0, 'export ARGUS_PIN=0\n')).out;                      // no slot: not pinned
  assert.notEqual(all, 'Cpus_allowed_list:\t0');
  assert.equal((await runner(1, 'export ARGUS_PIN="0;true"\n')).out, `Cpus_allowed_list:\t${last}`);   // nonsense: its slot's, as before
});
