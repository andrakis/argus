// The coordinator (on PGlite, or the store ARGUS_TEST_STORE names) and the real command line, on this machine: a
// "main" host, and a "vm" host reached through a fake ssh that runs the far
// command here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeStore } from './stores.mjs';
import { Coordinator } from '../server/coord.mjs';
import { makeServer, Auth, hashPassword } from '../server/app.mjs';
import { sha256, sleep, fillPattern } from '../lib/util.mjs';
import { session } from '../lib/procs.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-test-'));
process.env.ARGUS_END_DIR = path.join(TMP, 'end');     // its jobs' notes: not for the real agent
const TOKEN = 'arg_test_token';
const PASSWORD = 'correct horse';
let store, coord, server, url, ticker, reporter;

function config() {
  return {
    leaseSeconds: 2,
    hosts: [
      { name: 'main', main: true, slots: 1, cores: 0, nice: 0, slotLocks: [path.join(TMP, 'slot0.lock')] },
      { name: 'vm', ssh: 'fake-vm', slots: 1, cores: 0, nice: 0, shares: [path.join(TMP, 'shared')], runner: path.join(ROOT, 'bin', 'argus-remote-run') },
      // has the shared folders, but works on its own copies of them
      { name: 'mirror', ssh: 'fake-mirror', slots: 1, cores: 0, nice: 0, shares: [path.join(TMP, 'shared')], runner: path.join(ROOT, 'bin', 'argus-remote-run'),
        mirror: { keepFree: '1M' }, slow: ['network'] },
      // far away: its own home, reached through the gate, gets copies
      { name: 'far', ssh: 'fake-far', slots: 1, cores: 0, nice: 0, shares: [path.join(TMP, 'shared')], copy: true },
    ],
    resources: [{ name: 'chrome', capacity: 1, host: 'main' }],
    folderLock: path.join(TMP, 'dir-{md5_12}.lock'),
  };
}

before(async () => {
  fs.mkdirSync(path.join(TMP, 'bin'));
  fs.mkdirSync(path.join(TMP, 'shared'));
  fs.mkdirSync(path.join(TMP, 'runs'));
  // ssh [-T] [-o X]... TARGET CMD...  ->  sh -c CMD, here; fake-far: in its own
  // home, through the gate, as its authorized_keys would have it
  const FAR = path.join(TMP, 'farhome');
  fs.mkdirSync(path.join(FAR, 'opt', 'argus', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'bin', 'argus-remote-run'), path.join(FAR, 'opt', 'argus', 'bin', 'argus-remote-run'));
  fs.writeFileSync(path.join(TMP, 'bin', 'ssh'), `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -T) shift ;; -o) shift 2 ;; *) break ;; esac; done
t=$1; shift
export ARGUS_RUN_DIR=${path.join(TMP, 'runs')} ARGUS_KILL_GRACE=1 ARGUS_MIRROR_ROOT=${path.join(TMP, 'mirrors')}
if [ "$t" = fake-far ]; then
  cd ${FAR} && exec env -i HOME=${FAR} PATH="$PATH" ARGUS_RUN_DIR="$ARGUS_RUN_DIR" SSH_ORIGINAL_COMMAND="$*" sh ${path.join(ROOT, 'bin', 'argus-ssh-gate')}
fi
exec sh -c "$*"
`, { mode: 0o755 });
  store = await makeStore(process.env.ARGUS_TEST_STORE || 'postgres', TMP);
  await store.addToken('test', sha256(TOKEN));
  coord = new Coordinator({ config: config(), store });
  await coord.init();
  server = makeServer({ coord, store, auth: new Auth(store), password: { hash: await hashPassword(PASSWORD) }, failDelayMs: 10,
    reload: async by => ({ ...coord.setConfig(config(), by), restartNeeded: [] }) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  ticker = setInterval(() => coord.tick(), 200);
  const rep = () => { coord.report('vm', { cpus: 4, busy: 0, mountsOk: true }); coord.report('far', { cpus: 4, busy: 0, mountsOk: true }); coord.report('mirror', { cpus: 4, busy: 0, mountsOk: true }); };
  rep();
  reporter = setInterval(rep, 1000);
});

after(async () => {
  clearInterval(ticker); clearInterval(reporter);
  for (const w of [...coord.waiters]) w.resolve();
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  await store.idle();
  await store.dropTestData?.();
  await store.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function dir(name) {
  const d = path.join(TMP, 'shared', name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// the command line, as a session would run it
function cli(args, env = {}) {
  return new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(ROOT, 'lib', 'cli.mjs'), ...args], {
      env: { ...process.env, ARGUS_URL: url, ARGUS_TOKEN: TOKEN, ARGUS_CONFIG_DIR: TMP, PATH: `${path.join(TMP, 'bin')}:${process.env.PATH}`, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    const t0 = Date.now();
    c.on('exit', code => resolve({ code, out, err, ms: Date.now() - t0 }));
    resolve.child = c;
  });
}

async function until(f, ms = 8000, what = 'a condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const liveJob = pred => [...coord.jobs.values()].find(pred);
const ended = id => coord.recent.find(j => j.id === id);

test('runs a job, and passes on its output and exit status', async () => {
  const r = await cli(['run', '--dir', dir('t1'), '--', 'sh', '-c',
    'echo out; echo err >&2; ls -l /proc/self/fd | grep -c "slot0[.]lock"; ls -l /proc/self/fd | grep -c "/dir-"; exit 3']);
  assert.equal(r.code, 3, r.err);
  assert.equal(r.out, 'out\n1\n0\n', "the job holds its slot's lock file open, and not its folder's");
  assert.match(r.err, /slot 0 on main/);
  assert.match(r.err, /err/);
  const j = coord.recent[0];
  assert.equal(j.state, 'done');
  assert.equal(j.rc, 3);
});

test('one slot: the second job waits until the first has ended', async () => {
  const a = dir('t2a'), b = dir('t2b');
  const p1 = cli(['run', '--dir', a, '--', 'sh', '-c', 'date +%s%N > start; sleep 1.5; date +%s%N > end']);
  await until(() => fs.existsSync(path.join(a, 'start')), 8000, 'the first job');
  const p2 = cli(['run', '--dir', b, '--', 'sh', '-c', 'date +%s%N > start']);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.code, 0, r1.err); assert.equal(r2.code, 0, r2.err);
  assert.ok(BigInt(fs.readFileSync(path.join(b, 'start'), 'utf8')) >= BigInt(fs.readFileSync(path.join(a, 'end'), 'utf8')));
  const j2 = coord.recent.find(j => j.dir === b);
  assert.ok(j2.grantedAt - j2.createdAt >= 500, 'it waited for its grant');
});

test('a job that may run elsewhere goes to the other host when the main one is full, with its environment', async () => {
  const a = dir('t3a'), b = dir('t3b');
  const p1 = cli(['run', '--dir', a, '--', 'sh', '-c', 'touch started; sleep 2']);
  await until(() => fs.existsSync(path.join(a, 'started')), 8000, 'the first job');
  const r = await cli(['run', '--remote-ok', '--dir', b, '--', 'sh', '-c', 'echo "$XTEST"; pwd'], { XTEST: "it's here" });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /slot 0 on vm/);
  assert.equal(r.out, `it's here\n${b}\n`);
  await p1;
});

test('cancel stops a running job and frees its slot', async () => {
  const p = cli(['run', '--dir', dir('t4'), '--', 'sleep', '30']);
  const j = await until(() => liveJob(x => x.state === 'running' && x.argv?.[0] === 'sleep'), 8000, 'the job to run');
  const r0 = await fetch(`${url}/api/jobs/${j.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r0.status, 200);
  const r = await p;
  assert.ok(r.ms < 8000);
  assert.notEqual(r.code, 0);
  assert.equal(ended(j.id).state, 'cancelled');
});

test('a stop kills what is left of the job, even a program that ignores SIGTERM after its parent is gone', async () => {
  const d = dir('t4b');
  // the stubborn one ignores SIGTERM, keeps the slot's lock file (inherited) and outlives the job's shell
  const p = cli(['run', '--dir', d, '--', 'sh', '-c', '(trap "" TERM; exec sleep 60) & echo $! > pid; wait'],
    { ARGUS_KILL_GRACE_MS: '1000' });
  const j = await until(() => liveJob(x => x.state === 'running' && x.dir === d), 8000, 'the job to run');
  await until(() => fs.existsSync(path.join(d, 'pid')) && fs.readFileSync(path.join(d, 'pid'), 'utf8').trim(), 8000, 'its pid');
  const pid = Number(fs.readFileSync(path.join(d, 'pid'), 'utf8'));
  await fetch(`${url}/api/jobs/${j.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
  const r = await p;
  assert.match(r.err, /outlived SIGTERM/);
  assert.throws(() => process.kill(pid, 0), 'the stubborn process is gone by the time the job is reported ended');
  assert.equal(ended(j.id).state, 'cancelled');
});

test('a stop on another host kills what is left of the job there too', async () => {
  const d = dir('t4c');
  const p = cli(['run', '--remote-ok', '--host', 'vm', '--dir', d, '--', 'sh', '-c', '(trap "" TERM; exec sleep 60) & echo $! > pid; wait']);
  const j = await until(() => liveJob(x => x.state === 'running' && x.dir === d), 8000, 'the job to run');
  await until(() => fs.existsSync(path.join(d, 'pid')) && fs.readFileSync(path.join(d, 'pid'), 'utf8').trim(), 8000, 'its pid');
  const pid = Number(fs.readFileSync(path.join(d, 'pid'), 'utf8'));
  await fetch(`${url}/api/jobs/${j.id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
  const r = await p;
  assert.match(r.err, /outlived SIGTERM/);
  assert.throws(() => process.kill(pid, 0), 'the stubborn process is gone by the time the job is reported ended');
  assert.equal(ended(j.id).state, 'cancelled');
});

const pidIn = (d, f) => Number(fs.readFileSync(path.join(d, f), 'utf8'));
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('what a job leaves running when it ends is stopped, even outside its session, and noted', async () => {
  const d = dir('t4d');
  // one left in its session, one in a session of its own (as a daemon would be)
  const r = await cli(['run', '--dir', d, '--', 'sh', '-c', 'sleep 61 & echo $! > a; setsid sleep 62 & echo $! > b; exit 4']);
  assert.equal(r.code, 4, 'its own status, still');
  assert.match(r.err, /left 2 running \(sleep; \d+ \d+\): stopping them/);
  assert.ok(gone(pidIn(d, 'a')) && gone(pidIn(d, 'b')), 'both are gone by the time the job is reported ended');
  const j = coord.recent.find(x => x.dir === d);
  assert.equal(j.rc, 4);
  assert.match(j.note, /^left 2 running \(sleep; .*\), stopped$/);
});

test('--leave-running keeps what the job leaves running, and notes it', async () => {
  const d = dir('t4e');
  const r = await cli(['run', '--leave-running', '--dir', d, '--', 'sh', '-c', 'sleep 63 & echo $! > a']);
  assert.equal(r.code, 0, r.err);
  const pid = pidIn(d, 'a');
  try {
    assert.ok(!gone(pid), 'it lives on');
    assert.match(r.err, /left 1 running \(sleep; \d+\): left running \(--leave-running\)/);
    assert.match(coord.recent.find(x => x.dir === d).note, /, kept$/);
  } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

test('a job that leaves nothing running ends at once, with no note', async () => {
  const d = dir('t4f');
  const r = await cli(['run', '--dir', d, '--', 'sh', '-c', 'sleep 0.2 & wait']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms < 1800, `took ${r.ms} ms`);
  assert.equal(coord.recent.find(x => x.dir === d).note, null);
});

test('what a job on another host leaves running is stopped there too', async () => {
  const d = dir('t4g');
  const r = await cli(['run', '--remote-ok', '--host', 'vm', '--dir', d, '--', 'sh', '-c', 'sleep 64 & echo $! > a; setsid sleep 65 & echo $! > b; exit 5']);
  assert.equal(r.code, 5, r.err);
  assert.match(r.err, /argus-remote-run: \S+: left running \(sleep; \d+ \d+\): stopping them/);
  assert.ok(gone(pidIn(d, 'a')) && gone(pidIn(d, 'b')), 'both are gone by the time the job is reported ended');
});

test('a resource has one holder at a time; a hold lasts until released', async () => {
  const h = await cli(['hold', 'chrome', '--for', '1m']);
  assert.equal(h.code, 0, h.err);
  const id = h.out.trim();
  assert.match(id, /^j\d+$/);
  const p = cli(['run', '--no-slot', '--needs', 'chrome', '--dir', dir('t5'), '--', 'echo', 'got it']);
  const w = await until(() => liveJob(x => x.state === 'waiting' && x.needs.includes('chrome')), 8000, 'the second claim');
  await until(() => w.reason, 4000);
  assert.match(w.reason, /waiting for chrome/);
  const rel = await cli(['release', id]);
  assert.equal(rel.code, 0, rel.err);
  const r = await p;
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'got it\n');
});

test('a client that goes away loses its claims', async () => {
  coord.setHostState('vm', 'drain', 'test');   // (so that it waits)
  try {
    const res = await fetch(`${url}/api/jobs`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ argv: ['true'], dir: dir('t6'), onlyHost: 'vm', remoteOk: true }),
    });
    const j = await res.json();
    assert.equal(j.state, 'waiting');
    await until(() => ended(j.id), 6000, 'the lease to run out');
    assert.equal(ended(j.id).state, 'lost');
  } finally {
    coord.setHostState('vm', 'active', 'test');
  }
});

test('pause stops a running job, and resume continues it', async () => {
  const d = dir('t7');
  const p = cli(['run', '--dir', d, '--', 'sh', '-c', 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do date +%s%N >> ticks; sleep 0.1; done']);
  const j = await until(() => liveJob(x => x.state === 'running' && x.dir === d && x.sid), 8000, 'the job to run');
  coord.setHostState('main', 'pause', 'test');
  await until(() => session(j.sid).some(s => s.state === 'T'), 5000, 'the job to stop');
  const n = fs.readFileSync(path.join(d, 'ticks'), 'utf8').split('\n').length;
  await sleep(600);
  assert.equal(fs.readFileSync(path.join(d, 'ticks'), 'utf8').split('\n').length, n, 'no ticks while stopped');
  coord.setHostState('main', 'active', 'test');
  const r = await p;
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /stopped/);
  assert.match(r.err, /continues/);
});

test('a slot whose old lock file is held is not used', async () => {
  const holder = spawn('flock', [path.join(TMP, 'slot0.lock'), 'sleep', '2.5'], { stdio: 'ignore' });
  await until(() => coord.heldSlots.get('main')?.includes(0), 3000, 'the old lock to be seen');
  const r = await cli(['run', '--dir', dir('t8'), '--', 'true']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 1500, `it waited (${r.ms} ms)`);
  holder.kill();
});

test('a folder whose old lock is held when the job is queued is waited for, not granted', async () => {
  const d = dir('t11');
  const holder = spawn('flock', [fillPattern(path.join(TMP, 'dir-{md5_12}.lock'), d), 'sleep', '2'], { stdio: 'ignore' });
  await sleep(200);
  const r = await cli(['run', '--dir', d, '--', 'true']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms >= 1500, `it waited (${r.ms} ms)`);
  assert.doesNotMatch(r.err, /taken outside Argus/, 'it was never granted while the lock was held');
  holder.kill();
});

test('a job queued without --remote-ok, or for one host, cannot be moved elsewhere', async () => {
  coord.setHostState('main', 'drain', 'test');
  try {
    const pinned = coord.createJob({ argv: ['true'], dir: dir('t16') }, 'test');
    assert.equal(pinned.state, 'waiting');
    assert.throws(() => coord.move(pinned.id, 'vm', 'test'), /may not leave the main host/);
    assert.equal(pinned.movedTo, null);
    coord.move(pinned.id, 'main', 'test');   // to the main host is fine
    assert.equal(pinned.movedTo, 'main');
    const one = coord.createJob({ argv: ['true'], dir: dir('t17'), remoteOk: true, onlyHost: 'main' }, 'test');
    assert.throws(() => coord.move(one.id, 'vm', 'test'), /may only run on main/);
    for (const j of [pinned, one]) coord.cancel(j.id, 'test');
  } finally {
    coord.setHostState('main', 'active', 'test');
  }
});

const waitingIn = d => until(() => [...coord.jobs.values()].find(j => j.dir === d && j.state === 'waiting'), 8000, `a job waiting in ${d}`);

test('unpin: a waiting job queued for one host goes elsewhere, and its submitter runs it there', async () => {
  coord.setHostState('vm', 'drain', 'test');
  try {
    const d = dir('t60');
    const run = cli(['run', '--dir', d, '--remote-ok', '--host', 'vm', '--', 'sh', '-c', 'echo ran here']);
    const j = await waitingIn(d);
    await until(() => /vm is drained/.test(j.reason || ''), 8000, 'it waits for vm');
    assert.equal(j.onlyHost, 'vm');
    const u = await cli(['unpin', j.id], { ARGUS_WHO: 'tester' });
    assert.equal(u.code, 0, u.err);
    assert.match(u.out, new RegExp(`${j.id} may run on any host`));
    const r = await run;   // the same client, still waiting, runs it where it was granted
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ran here/);
    assert.ok(j.host && j.host !== 'vm', `it ran where there was room, not on the drained vm (${j.host})`);
    assert.equal(j.onlyHost, null);
    assert.ok(coord.events.some(e => e.kind === 'unpinned' && e.jobId === j.id && /unpinned by tester \(it had --host vm\)/.test(e.text)), 'who unpinned it is logged');
    // and so it is kept: what the store keeps of it has no host of its own
    const { jobRecord, recordToJob } = await import('../server/stores/base.mjs');
    assert.equal(recordToJob(jobRecord(j)).onlyHost, null);
  } finally {
    coord.setHostState('vm', 'active', 'test');
  }
});

test('move --force pins a waiting job queued for one host to another; without it, the move says how', async () => {
  coord.setHostState('vm', 'drain', 'test');
  try {
    const d = dir('t61');
    const run = cli(['run', '--dir', d, '--remote-ok', '--host', 'vm', '--', 'sh', '-c', 'echo moved here']);
    const j = await waitingIn(d);
    const no = await cli(['move', j.id, 'main']);
    assert.notEqual(no.code, 0);
    assert.match(no.err, /may only run on vm .*--force.*unpin/);
    assert.equal(j.onlyHost, 'vm');
    const yes = await cli(['move', j.id, 'main', '--force']);
    assert.equal(yes.code, 0, yes.err);
    const r = await run;
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /moved here/);
    assert.equal(j.host, 'main');
    assert.equal(j.onlyHost, 'main');
    assert.ok(coord.events.some(e => e.kind === 'moved' && e.jobId === j.id && /pinned to main; it was pinned to vm/.test(e.text)));
  } finally {
    coord.setHostState('vm', 'active', 'test');
  }
});

test('unpin and move refuse a job that runs, and unpin one that is not pinned', async () => {
  const d = dir('t62');
  const run = cli(['run', '--dir', d, '--host', 'main', '--', 'sleep', '2']);
  const j = await until(() => [...coord.jobs.values()].find(x => x.dir === d && x.state === 'running'), 8000, 'it runs');
  const u = await cli(['unpin', j.id]);
  assert.notEqual(u.code, 0);
  assert.match(u.err, /is running: only a waiting job can be unpinned/);
  assert.throws(() => coord.move(j.id, 'main', 'test', { force: true }), /is running: only a waiting job can be moved/);
  assert.equal(j.onlyHost, 'main');
  assert.equal((await run).code, 0);
  coord.setHostState('main', 'drain', 'test');
  try {
    const free = coord.createJob({ argv: ['true'], dir: dir('t63') }, 'test');
    assert.throws(() => coord.unpin(free.id, 'test'), /is not pinned to a host/);
    coord.cancel(free.id, 'test');
  } finally {
    coord.setHostState('main', 'active', 'test');
  }
});

test('hang warning: a quiet job is said to be suspect on its client\'s stderr, not stopped, and clears when it prints again', async () => {
  const saved = coord.config.hangs;
  coord.config.hangs = { ...saved, minQuiet: 1000, noHistory: 1500, maxQuiet: 5000, pastDue: 0 };
  coord.config.hangWarnings = true;
  const d = dir('t64');
  const log = path.join(TMP, 't64.log');
  const fd = fs.openSync(log, 'w');
  // its output is a file, as a job's under c4-lock is
  const c = spawn(process.execPath, [path.join(ROOT, 'lib', 'cli.mjs'), 'run', '--dir', d, '--', 'sh', '-c', 'echo start; sleep 4; echo second; sleep 1'], {
    env: { ...process.env, ARGUS_URL: url, ARGUS_TOKEN: TOKEN, ARGUS_CONFIG_DIR: TMP, ARGUS_PROGRESS_MS: '200' }, stdio: ['ignore', fd, fd] });
  const exited = new Promise(r => c.on('exit', code => r(code)));
  fs.closeSync(fd);
  // its agent's word: the same two processes, and processor time that does not grow (and
  // the host reporting at all, so that it takes the job just after the coordinator starts)
  let j = null;
  const agent = setInterval(() => coord.report('main', { cpus: 4, busy: 0, mountsOk: true, jobPeak: j ? { [j.id]: { mem: 1 << 20, cpu: 0.1, procs: 2 } } : {} }), 200);
  try {
    j = await until(() => [...coord.jobs.values()].find(x => x.dir === d && x.state === 'running'), 15000, 'it runs');
    assert.equal(await exited, 0, 'it ran to its end');
  } finally {
    clearInterval(agent);
    coord.config.hangs = saved;
    coord.config.hangWarnings = false;
    c.kill();
  }
  const out = fs.readFileSync(log, 'utf8');
  const warned = out.search(new RegExp(`${j.id} may be stuck \\(a warning: nothing is stopped for it\\): quiet \\d+ s, no new processes, little processor time`));
  const cleared = out.indexOf(`${j.id} gets somewhere again`);
  assert.ok(warned >= 0, `warned:\n${out}`);
  assert.ok(cleared > warned && out.indexOf('second') < cleared, `cleared after it printed again:\n${out}`);
  const ev = coord.events.filter(e => e.jobId === j.id).map(e => e.kind);
  assert.ok(ev.includes('suspect') && ev.indexOf('progress') > ev.indexOf('suspect'), ev.join(' '));
  assert.ok(Number.isFinite(j.maxQuiet) && j.maxQuiet >= 3, `its longest quiet is kept with the run (${j.maxQuiet})`);
});

test('argus wait: a job run with ARGUS_ID_FILE is waited on; it wakes when the job turns suspect, and --new at its end', async () => {
  const saved = coord.config.hangs;
  coord.config.hangs = { ...saved, minQuiet: 1000, noHistory: 1500, maxQuiet: 5000, pastDue: 0 };
  coord.config.hangWarnings = true;
  const d = dir('t70');
  const idFile = path.join(TMP, 't70.id'), log = path.join(TMP, 't70.log');
  const fd = fs.openSync(log, 'w');
  // the job prints whether it was given ARGUS_ID_FILE (it must not be: a job inside it would write there)
  const c = spawn(process.execPath, [path.join(ROOT, 'lib', 'cli.mjs'), 'run', '--dir', d, '--', 'sh', '-c', 'echo "idfile=[$ARGUS_ID_FILE]"; sleep 5; exit 7'], {
    env: { ...process.env, ARGUS_URL: url, ARGUS_TOKEN: TOKEN, ARGUS_CONFIG_DIR: TMP, ARGUS_PROGRESS_MS: '200', ARGUS_ID_FILE: idFile }, stdio: ['ignore', fd, fd] });
  const exited = new Promise(r => c.on('exit', code => r(code)));
  fs.closeSync(fd);
  let j = null;
  const agent = setInterval(() => coord.report('main', { cpus: 4, busy: 0, mountsOk: true, jobPeak: j ? { [j.id]: { mem: 1 << 20, cpu: 0.1, procs: 2, io: { disk: 0, net: 0 } } } : {} }), 200);
  try {
    const waiting = cli(['wait', '--id-file', idFile, '--timeout', '30s']);
    j = await until(() => [...coord.jobs.values()].find(x => x.dir === d && x.state === 'running'), 15000, 'it runs');
    assert.equal(fs.readFileSync(idFile, 'utf8').trim(), j.id, 'its id is in the file');
    const stuck = await waiting;
    assert.equal(stuck.code, 3, `suspect: ${stuck.out}${stuck.err}`);
    assert.match(stuck.out, new RegExp(`^${j.id} may be stuck on main: quiet \\d+ s, no new processes, little I/O, little processor time\\n$`));
    assert.equal(j.state, 'running', 'the job runs on: waiting on it is only watching');
    // again with --new: the warning that stands is let be, and the end wakes it
    const end = await cli(['wait', j.id, '--new', '--timeout', '30s']);
    assert.equal(end.code, 0, end.out + end.err);
    assert.match(end.out, new RegExp(`^${j.id} ended: done, status 7 after 0h00m on main\\n$`));
    assert.equal(await exited, 7);
  } finally {
    clearInterval(agent);
    coord.config.hangs = saved;
    coord.config.hangWarnings = false;
    c.kill();
  }
  assert.match(fs.readFileSync(log, 'utf8'), /^idfile=\[\]$/m, 'the job has no ARGUS_ID_FILE');
  // an ended job is waited on at once; one never heard of is status 2; --timeout 124
  assert.equal((await cli(['wait', j.id])).code, 0);
  const none = await cli(['wait', 'j999999']);
  assert.equal(none.code, 2);
  assert.match(none.out, /j999999: no such job/);
  const never = await cli(['wait', '--id-file', path.join(TMP, 'never.id')], { ARGUS_ID_WAIT_MS: '500' });
  assert.equal(never.code, 2, 'no id file, after waiting for one (a minute, unless ARGUS_ID_WAIT_MS)');
  assert.match(never.err, /no job id in .*never\.id/);
}, { timeout: 120000 });

test('argus wait keeps no lease: a job whose client has gone is let go though someone watches it', async () => {
  const j = coord.createJob({ argv: ['true'], dir: dir('t71') }, 'test');
  try {
    const polls = j.polls, seen = j.lastSeen;
    const w = coord.wait(j.id, j.version, 300, null, { watch: true });
    assert.equal(j.polls, polls, 'a watcher\'s poll is not its client\'s');
    await w;
    assert.equal(j.lastSeen, seen);
    const mine = coord.wait(j.id, j.version, 50);
    assert.equal(j.polls, polls + 1, 'its client\'s is');
    await mine;
  } finally { coord.cancel(j.id, 'test'); }
});

test('argus run --heartbeat: a line on stderr now and then, saying how it is doing', async () => {
  const d = dir('t72');
  const r = await cli(['run', '--dir', d, '--heartbeat', '1', '--', 'sh', '-c', 'echo hello; sleep 3.5']);
  assert.equal(r.code, 0, r.err);
  const beats = r.err.split('\n').filter(l => /still running on main: /.test(l));
  assert.ok(beats.length >= 2, r.err);
  assert.match(beats[0], /^argus: j\d+ still running on main: 0h00m, last progress 0h00m ago/);
  const w = await cli(['wait', '--dir', d]);
  assert.equal(w.code, 2, 'nothing left running in that folder');
  assert.match(w.err, /no job waiting or running in /);
});

test('hang warnings are off unless the settings turn them on; --no-hang-warn keeps a job out', async () => {
  const { normalizeConfig } = await import('../server/coord.mjs');
  assert.equal(normalizeConfig({ hosts: [] }).hangWarnings, false);
  assert.equal(normalizeConfig({ hosts: [], hangWarnings: true }).hangWarnings, true);
  // a job an hour into a usual minute, with nothing to show for it
  const stuck = (spec = {}) => {
    const j = coord.createJob({ argv: ['true'], dir: dir(`t65-${Math.random()}`), ...spec }, 'test');
    coord.jobs.delete(j.id);   // (kept out of the placer: judged as if it ran)
    Object.assign(j, { state: 'running', host: 'main', startedAt: coord.now() - 3600000, typical: 60 });
    j.watch = { ...coord.watchOf(j), since: coord.now() - 3600000, lastProgress: coord.now() - 3600000 };
    coord.jobs.set(j.id, j);
    return j;
  };
  const a = stuck(), b = stuck({ hangWarn: false });
  try {
    coord.config.hangWarnings = false;
    coord.checkHangs(coord.now());
    assert.equal(a.suspectSince ?? null, null, 'off: no warning');
    assert.equal(coord.suspectView(a), null);
    coord.config.hangWarnings = true;
    coord.checkHangs(coord.now());
    assert.ok(a.suspectSince, 'on: a warning');
    assert.match(coord.suspectView(a).text, /usually done in 60 s/);
    assert.equal(b.suspectSince ?? null, null, '--no-hang-warn: none for it');
    coord.config.hangWarnings = false;
    coord.checkHangs(coord.now());
    assert.equal(a.suspectSince, null, 'turned off again: the warning goes');
  } finally {
    coord.config.hangWarnings = false;
    for (const j of [a, b]) coord.finish(j, 'cancelled', { note: 'test' });
  }
});

// a program that takes far more than its cap, with a detached one beside it
const EATER = `require('child_process').spawn('sleep', ['47.5'], { detached: true, stdio: 'ignore' });
  setTimeout(() => { const a = []; for (let i = 0; i < 60; i++) a.push(Buffer.alloc(10 << 20, 1)); console.log('survived'); }, 300);`;
const canCap = spawnSync(path.join(ROOT, 'bin', 'argus-cap'), ['argus-test-probe', String(64 << 20), '0', 'true']).stderr.toString() === '';

for (const where of ['main', 'vm']) {
  test(`a job past its memory cap is stopped whole, and says so (${where})`, { skip: !canCap && 'no memory caps here' }, async () => {
    if (where === 'vm') coord.setHostState('main', 'drain', 'test');
    try {
      const r = await cli(['run', '--remote-ok', '--mem', '150M', '--dir', dir(`mem-${where}`), '--', process.execPath, '-e', EATER]);
      assert.equal(r.code, 137, r.err);
      assert.match(r.err, new RegExp(`on ${where}.*memory cap 150 MB`));
      assert.match(r.err, /STOPPED AT ITS MEMORY CAP.*150 MB.*not a test failure.*--mem SIZE/);
      assert.doesNotMatch(r.out, /survived/);
      const j = ended(/(j\d+)/.exec(r.err)[1]);
      assert.equal(j.rc, 137); assert.equal(j.oom, 'cap'); assert.match(j.note, /stopped at its memory cap \(150 MB\)/);
      assert.equal(coord.view(j).oom, 'cap');
      // the detached one went too
      const left = fs.readdirSync('/proc').filter(p => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8') === 'sleep\x0047.5\0'; } catch { return false; } });
      assert.deepEqual(left, []);
    } finally { coord.setHostState('main', 'active', 'test'); }
  });

  test(`under its cap a job keeps its environment, status and slot lock (${where})`, { skip: !canCap && 'no memory caps here' }, async () => {
    if (where === 'vm') coord.setHostState('main', 'drain', 'test');
    try {
      const sh = 'echo "$XTEST|$1|${ARGUS_MEM-none}|$(cat /proc/self/oom_score_adj)"; cat "/sys/fs/cgroup$(sed s/^0::// /proc/self/cgroup)/memory.max"; exit 7';
      const r = await cli(['run', '--remote-ok', '--mem', '200M', '--dir', dir(`cap-${where}`), '--', 'sh', '-c', sh, 'x', '$HOME %h'], { XTEST: 'a b' });
      assert.equal(r.code, 7, r.err);
      assert.equal(r.out, `a b|$HOME %h|none|900\n${200 << 20}\n`);
    } finally { coord.setHostState('main', 'active', 'test'); }
  });
}

test('where memory can not be limited, a job runs without a cap and says so', async () => {
  const r = await cli(['run', '--mem', '200M', '--dir', dir('nocap'), '--', 'echo', 'ran'], { XDG_RUNTIME_DIR: path.join(TMP, 'none') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'ran\n');
  assert.match(r.err, /no memory cap on this job/);
});

test('a job gets its host\'s cap unless it asks, and its peak is kept for the next run', async () => {
  coord.setConfig({ ...config(), hosts: config().hosts.map(h => ({ ...h, mem: '1G' })) }, 'test');
  coord.setHostState('main', 'drain', 'test');
  try {
    const spec = { argv: ['make', 'it'], project: 'p', dir: dir('peak') };
    const a = coord.createJob(spec, 'test');
    coord.setHostState('main', 'active', 'test');
    assert.equal(a.cap, 2 ** 30);
    coord.started(a.id, { pid: 1, sid: 1, pstart: 1 });
    const rep = n => coord.report('main', { cpus: 4, busy: 0, mem: { total: 8 * 2 ** 30, available: 6 * 2 ** 30 }, jobMem: { [a.id]: n } });
    rep(5e8); rep(3e8);
    assert.equal(a.used, 3e8); assert.equal(a.peakMem, 5e8);
    coord.done(a.id, { rc: 0 });
    coord.setHostState('main', 'drain', 'test');
    const b = coord.createJob(spec, 'test');
    assert.equal(b.usualMem, 5e8);
    coord.cancel(b.id, 'test');
    // stopped at its cap: it needs that much at least
    coord.recent.find(j => j.id === a.id).oom = 'cap';
    const c = coord.createJob(spec, 'test');
    assert.equal(c.usualMem, 2 ** 30);
    coord.cancel(c.id, 'test');
    assert.throws(() => coord.createJob({ ...spec, mem: 5 }, 'test'), /at least 16M/);
  } finally {
    coord.hosts.get('main').report = null;
    coord.setHostState('main', 'active', 'test');
    coord.setConfig(config(), 'test');
  }
});

test('a job finds its past runs by what it is, also in the store; a peak reported after its end still counts', async () => {
  coord.setHostState('main', 'drain', 'test');
  const kept = coord.recent;
  try {
    const a = coord.createJob({ argv: ['make', '-s', '-j4', '-o', 'all', 'test-hist'], project: 'p', dir: dir('hist1') }, 'test');
    coord.setHostState('main', 'active', 'test');
    coord.started(a.id, { pid: 1, sid: 1, pstart: 1 });
    coord.done(a.id, { rc: 0 });
    a.startedAt = a.endedAt - 10000;
    // the agent's next report carries what it sampled before the end
    const mem = { total: 8 * 2 ** 30, available: 6 * 2 ** 30 };
    coord.report('main', { cpus: 4, busy: 0, mem, jobPeak: { [a.id]: { mem: 7e8, cpu: 12 } } });
    assert.equal(a.peakMem, 7e8);
    assert.equal(a.cpuSec, 12);
    coord.report('main', { cpus: 4, busy: 0, mem, jobPeak: { [a.id]: { mem: 6e8, cpu: 11 } } });   // never less
    assert.equal(a.peakMem, 7e8);
    coord.store.saveJob(a);
    await coord.store.idle();
    coord.setHostState('main', 'drain', 'test');
    const wrapped = ['bash', '-c', 'source ~/.nvm/nvm.sh >/dev/null && make test-hist'];
    const b = coord.createJob({ argv: wrapped, project: 'p', dir: dir('hist2') }, 'test');
    assert.equal(b.key, a.key);
    assert.equal(b.usualMem, 7e8);
    assert.equal(b.usualCores, 1.2);
    assert.equal(b.typical, 10);
    coord.cancel(b.id, 'test');
    // gone from memory (a restart, or 200 jobs since): the store still has it
    coord.recent = [];
    const c = coord.createJob({ argv: ['make', 'test-hist'], project: 'p', dir: dir('hist3') }, 'test');
    assert.equal(c.usualMem, null);
    for (let i = 0; i < 100 && c.usualMem == null; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(c.usualMem, 7e8);
    assert.equal(c.usualCores, 1.2);
    assert.equal(coord.view(c).usualMem, 7e8);
    coord.cancel(c.id, 'test');
    // another project's job of the same name is not this one
    const d = coord.createJob({ argv: ['make', 'test-hist'], project: 'q', dir: dir('hist4') }, 'test');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(d.usualMem, null);
    coord.cancel(d.id, 'test');
  } finally {
    coord.recent = [...coord.recent, ...kept];
    coord.hosts.get('main').report = null;
    coord.setHostState('main', 'active', 'test');
  }
});

test('a conflict reported after the start puts the job back in the queue', async () => {
  coord.setHostState('main', 'drain', 'test');
  const j = coord.createJob({ argv: ['true'], dir: dir('t12') }, 'test');
  coord.setHostState('main', 'active', 'test');
  assert.equal(j.state, 'granted');
  coord.started(j.id, { pid: 1, sid: 1, pstart: 1 });
  coord.conflict(j.id, 'a lock file was taken');
  assert.equal(j.state === 'waiting' || j.state === 'granted', true, `it is ${j.state}`);
  assert.equal(j.startedAt, null);
  coord.cancel(j.id, 'test');
});

test('a job must be started on the main host; a hold may come from anywhere', async () => {
  const post = body => fetch(`${url}/api/jobs`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const r = await post({ argv: ['true'], dir: dir('t9'), client: { host: 'elsewhere' } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /ssh there/);
  const h = await (await post({ kind: 'hold', needs: ['chrome'], seconds: 60, client: { host: 'elsewhere' } })).json();
  assert.equal(h.state, 'running');
  coord.release(h.id, 'test');
});

test('the state carries each host\'s last CPU readings, a bounded number, and as many ended jobs as asked', async () => {
  for (let i = 0; i < 370; i++) coord.report('far', { cpus: 4, busy: i === 369 ? 2 : 1, mountsOk: true });
  const far = coord.snapshot().hosts.find(x => x.name === 'far');
  assert.equal(far.hist.length, 360);
  assert.equal(far.hist.at(-1), 0.5);
  assert.equal(far.hist.at(-2), 0.25);
  assert.ok(coord.snapshot().recent.length > 1, 'some jobs have ended by now');
  assert.equal(coord.snapshot({ recent: 1 }).recent.length, 1);
});

test('status reads well', async () => {
  const r = await cli(['status']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /hosts:\n {2}main/);
  assert.match(r.out, /chrome +free/);
});

test('a restarted coordinator carries on with its live jobs', async () => {
  coord.setHostState('main', 'drain', 'test');
  const res = await fetch(`${url}/api/jobs`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ argv: ['true'], dir: dir('t10') }),
  });
  const j = await res.json();
  await store.idle();
  const again = new Coordinator({ config: config(), store, checkLocks: false });
  await again.init();
  assert.equal(again.jobs.get(j.id)?.state, 'waiting');
  assert.equal(again.hosts.get('main').state, 'drain');
  coord.cancel(j.id, 'test');
  coord.setHostState('main', 'active', 'test');
});

// the page's password: a form post, a cookie, and a limit on wrong guesses
const login = (password, from) => fetch(`${url}/login`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(from ? { 'cf-connecting-ip': from } : {}) },
  body: new URLSearchParams({ password }),
});

test('the page logs in with its password, and gives a cookie that reads the state', async () => {
  assert.deepEqual(await (await fetch(`${url}/api/login`)).json(), { password: true });
  assert.equal((await fetch(`${url}/api/state`)).status, 401);
  const bad = await login('wrong horse', '198.51.100.1');
  assert.equal(bad.status, 303);
  assert.equal(bad.headers.get('location'), '/?login=wrong');
  assert.equal(bad.headers.get('set-cookie'), null);
  const ok = await login(PASSWORD, '198.51.100.1');
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/');
  const cookie = /argus_session=[^;]+/.exec(ok.headers.get('set-cookie'))?.[0];
  assert.ok(cookie, 'a session cookie');
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const st = await fetch(`${url}/api/state`, { headers: { cookie } });
  assert.equal(st.status, 200);
  assert.ok(Array.isArray((await st.json()).hosts));
});

test('five wrong passwords from one address shut it out, even with the right one; others are not', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await login(`guess ${i}`, '203.0.113.9')).headers.get('location'), '/?login=wrong');
  assert.equal((await login('guess 4', '203.0.113.9')).headers.get('location'), '/?login=wait');
  const shut = await login(PASSWORD, '203.0.113.9');
  assert.equal(shut.headers.get('location'), '/?login=wait');
  assert.equal(shut.headers.get('set-cookie'), null);
  assert.equal((await login(PASSWORD, '203.0.113.10')).headers.get('location'), '/');
});

test('the page names its files by version, and a versioned file may be kept for good', async () => {
  const html = await (await fetch(`${url}/`)).text();
  const m = /src="app\.js\?v=([0-9a-f]{12})"/.exec(html);
  assert.ok(m, 'app.js has a version');
  assert.match(html, /href="style\.css\?v=[0-9a-f]{12}"/);
  const kept = await fetch(`${url}/app.js?v=${m[1]}`);
  assert.equal(kept.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const plain = await fetch(`${url}/app.js`);
  assert.equal(plain.headers.get('cache-control'), 'no-cache');
  const stale = await fetch(`${url}/app.js?v=000000000000`);
  assert.equal(stale.headers.get('cache-control'), 'no-cache', 'a version that is not the current one is not kept');
});

// a copy worker: the repository's tracked files, copied through the gate, and only the variables named for it
import { execFileSync } from 'node:child_process';
test('a copy worker gets a repository\'s tracked files only, and only the variables named for it', async () => {
  const repo = dir('repo');
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'tracked\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(repo, 'ignored.txt'), 'private\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'private\n');
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'b.txt'), 'tracked too\n');
  git('add', 'a.txt', '.gitignore', 'sub/b.txt');
  const r = await cli(['run', '--host', 'far', '--remote-ok', '--env', 'XPASS', '--dir', path.join(repo, 'sub'), '--',
    'sh', '-c', 'pwd; LC_ALL=C ls -A ..; cat b.txt; echo "${XSECRET:-none} ${XPASS:-none}"'], { XSECRET: 'secret', XPASS: 'passed' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /copying 3 tracked files/);
  assert.equal(r.out, `${path.join(TMP, 'farhome', 'argus-jobs', 'shared', 'repo', 'sub')}\n.gitignore\na.txt\nsub\ntracked too\nnone passed\n`);
  // a second run sends only what changed, and a tracked file deleted here goes there too
  fs.rmSync(path.join(repo, 'a.txt'));
  const r2 = await cli(['run', '--host', 'far', '--remote-ok', '--dir', repo, '--', 'ls', '-A']);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(r2.out, '.gitignore\nsub\n');
});

// a mirror worker: the job works on a copy, in the folder's place. (Without private
// mounts for a user, as on Ubuntu, such a worker uses the shared folder: the other test.)
const MOUNTS = spawnSync('unshare', ['--user', '--map-current-user', '--keep-caps', '--mount', '--', 'true']).status === 0;
function mirrorRepo(name) {
  const repo = dir(name);
  execFileSync('git', ['init', '-q', repo]);
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'in'), 'built here, not tracked\n');
  return repo;
}
test('a mirror worker runs a job on its own copy, at the same path, and what it changed comes back', { skip: !MOUNTS && 'no private mounts for a user here' }, async () => {
  const repo = mirrorRepo('mrepo'), here = path.join(repo, 'out');
  const p = cli(['run', '--host', 'mirror', '--remote-ok', '--heavy', 'network', '--dir', path.join(repo, 'sub'), '--',
    'sh', '-c', `pwd; cat ${repo}/sub/in; echo made > ../out; git rev-parse --show-toplevel; sleep 2; exit 4`]);
  await until(() => liveJob(j => j.host === 'mirror' && j.state === 'running'), 8000, 'the job');
  await sleep(1000);
  assert.ok(!fs.existsSync(here), 'not here while it runs');
  const r = await p;
  assert.equal(r.code, 4, r.err);
  assert.equal(r.out, `${repo}/sub\nbuilt here, not tracked\n${repo}\n`);
  assert.equal(fs.readFileSync(here, 'utf8'), 'made\n');
  assert.match(r.err, /of \d+ files differed on mirror/);
  assert.match(r.err, /brought back 1 changed files/);
  // cancelled: what it had done comes back all the same, as it would be in the shared folder
  const q = cli(['run', '--host', 'mirror', '--remote-ok', '--dir', repo, '--', 'sh', '-c', 'echo half > part; sleep 60']);
  const j = await until(() => liveJob(x => x.host === 'mirror' && x.state === 'running'), 8000, 'the second job');
  await sleep(1000);
  coord.cancel(j.id, 'test');
  const c = await q;
  assert.notEqual(c.code, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'part'), 'utf8'), 'half\n', c.err);
});

test('jobs sharing a folder get clones of the usual copy, removed once their changes are back', { skip: !MOUNTS && 'no private mounts for a user here' }, async () => {
  const repo = mirrorRepo('mrepo3'), roots = path.join(TMP, 'mirrors');
  const probe = path.join(roots, '.reflink');
  fs.mkdirSync(roots, { recursive: true }); fs.writeFileSync(probe, 'x');
  const reflinks = spawnSync('cp', ['--reflink=always', probe, probe + '2']).status === 0;
  fs.rmSync(probe, { force: true }); fs.rmSync(probe + '2', { force: true });
  for (const name of ['a', 'b']) {
    const r = await cli(['run', '--host', 'mirror', '--remote-ok', '--share-folder', '--dir', repo, '--', 'sh', '-c', `echo ${name} > ${name}.out; ls -A`]);
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(path.join(repo, `${name}.out`), 'utf8'), `${name}\n`);
    if (!reflinks) { assert.match(r.err, /works on the shared folder itself, not a copy: its disk can not clone a copy/); continue; }
    assert.match(r.err, /of \d+ files differed on mirror/);
    assert.match(r.err, /brought back 1 changed files/);
  }
  if (!reflinks) return;
  // each job's clone goes once its changes are back; the usual copy stays, like the folder when last taken
  const own = () => fs.readdirSync(roots).filter(n => /^mrepo3-[0-9a-f]{8}-j\d+$/.test(n));
  await until(() => own().length === 0, 8000, 'the clones to go');
  const usual = fs.readdirSync(roots).filter(n => /^mrepo3-[0-9a-f]{8}$/.test(n));
  assert.equal(usual.length, 1);
  assert.ok(fs.existsSync(path.join(roots, usual[0], 'tree', 'a.out')), 'the second take brought the first job\'s output over');
});

test('a mirror worker that can not make private mounts works on the shared folder, and says so', { skip: MOUNTS && 'it can, here' }, async () => {
  const repo = mirrorRepo('mrepo2');
  const r = await cli(['run', '--host', 'mirror', '--remote-ok', '--dir', repo, '--', 'sh', '-c', 'echo made > out; exit 4']);
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /works on the shared folder itself, not a copy: it does not let a user make private mounts/);
  assert.equal(fs.readFileSync(path.join(repo, 'out'), 'utf8'), 'made\n');
});

test('memory a worker\'s own host took back counts as free, where the settings say so', () => {
  const rep = () => ({ cpus: 4, busy: 0, mountsOk: true, mem: { total: 6e9, available: 2e9, balloon: 3e9 } });
  coord.hostConfig('mirror').memBalloon = true;
  coord.report('mirror', rep()); coord.report('vm', rep());
  assert.equal(coord.hosts.get('mirror').report.mem.available, 5e9);
  assert.equal(coord.hosts.get('vm').report.mem.available, 2e9);
  coord.hostConfig('mirror').memBalloon = false;
  coord.report('mirror', { cpus: 4, busy: 0, mountsOk: true }); coord.report('vm', { cpus: 4, busy: 0, mountsOk: true });
});

test('a job outside a git repository never goes to a copy worker (one sent there by name is refused)', async () => {
  const r = await cli(['run', '--host', 'far', '--remote-ok', '--dir', dir('plain'), '--', 'true']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /refused: this job can never run on far: far takes only jobs in a git repository/);
});

test('a reload adds and removes hosts and resources at once, and keeps the old settings when the new are bad', async () => {
  const base = config();
  const more = { ...base, hosts: [...base.hosts, { name: 'extra', ssh: 'fake-extra', slots: 1, cores: 0, shares: [path.join(TMP, 'shared')] }],
    resources: [...base.resources, { name: 'gpu', capacity: 1, host: 'main' }] };
  const d = coord.setConfig(more, 'test');
  assert.deepEqual(d.hosts, { added: ['extra'], removed: [], changed: [] });
  assert.deepEqual(d.resources, { added: ['gpu'], removed: [], changed: [] });
  assert.ok(coord.snapshot().hosts.some(h => h.name === 'extra'));
  assert.ok(coord.snapshot().resources.some(r => r.name === 'gpu'));
  assert.throws(() => coord.setConfig({ ...base, hosts: [{ name: 'x', slow: ['fast'] }] }, 'test'), /not one of/);
  assert.ok(coord.hostConfig('extra'), 'a bad config changes nothing');
  const back = coord.setConfig(base, 'test');
  assert.deepEqual(back.hosts.removed, ['extra']);
  assert.deepEqual(back.resources.removed, ['gpu']);
  assert.ok(!coord.snapshot().hosts.some(h => h.name === 'extra'));
  assert.match(coord.events.at(-1).text, /settings reloaded by test: hosts removed extra; resources removed gpu/);
});

test('argus reload asks the coordinator to read its settings again', async () => {
  const r = await cli(['reload']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^settings reloaded \(no change to hosts or resources\)$/m);
});

test('refused at once: a job pinned to a host that can never take it is not queued, and its client exits 2 with why', async () => {
  const before = coord.seq;
  const away = path.join(TMP, 't66-not-shared');
  fs.mkdirSync(away, { recursive: true });
  const r = await cli(['run', '--dir', away, '--remote-ok', '--host', 'vm', '--', 'true']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, new RegExp(`refused: this job can never run on vm: vm does not share ${away}\\. Nothing was queued`));
  assert.equal(coord.seq, before, 'no job number was used');
  assert.ok(![...coord.jobs.values()].some(j => j.dir === away));
  // memory: more than the host has, less what it holds back (once it has said how much it has)
  coord.report('vm', { cpus: 4, busy: 0, mountsOk: true, mem: { total: 4 * 2 ** 30, available: 3 * 2 ** 30 } });
  assert.throws(() => coord.createJob({ argv: ['true'], dir: dir('t66'), remoteOk: true, onlyHost: 'vm', mem: '6G' }, 'test'),
    /refused: this job can never run on vm: vm is too small for its 6 GB of memory/);
  // a drained host is only a wait
  coord.setHostState('vm', 'drain', 'test');
  try {
    const j = coord.createJob({ argv: ['true'], dir: dir('t66'), remoteOk: true, onlyHost: 'vm', mem: '1G' }, 'test');
    assert.equal(j.state, 'waiting');
    coord.cancel(j.id, 'test');
  } finally {
    coord.setHostState('vm', 'active', 'test');
  }
  // and unpinned, one no host at all could take
  const n = await cli(['run', '--dir', away, '--needs', 'nothing-such', '--', 'true']);
  assert.equal(n.code, 2);
  assert.match(n.err, /no such resource: nothing-such/);
});

test('a waiting job that new settings rule out ends with the reason, and its client exits 2', async () => {
  coord.setHostState('vm', 'drain', 'test');
  try {
    const d = dir('t67');
    const run = cli(['run', '--dir', d, '--remote-ok', '--host', 'vm', '--', 'true']);
    const j = await waitingIn(d);
    await until(() => /vm is drained/.test(j.reason || ''), 8000, 'it waits for vm');
    const base = config();
    coord.setConfig({ ...base, hosts: base.hosts.map(h => (h.name === 'vm' ? { ...h, shares: [path.join(TMP, 'elsewhere')] } : h)) }, 'test');
    const r = await run;
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, new RegExp(`${j.id} refused while waiting: it can never run on vm: vm does not share ${d}`));
    const e = ended(j.id);
    assert.equal(e.state, 'cancelled');
    assert.equal(e.note, `refused: vm does not share ${d}`);
    assert.ok(coord.events.some(x => x.kind === 'refused' && x.jobId === j.id && /can never run on vm, so it is ended/.test(x.text)));
    const recent = await cli(['recent']);
    assert.match(recent.out, new RegExp(`${j.id} +cancelled +2 [^\\n]*\\n +refused: vm does not share`));
  } finally {
    coord.setConfig(config(), 'test');
    coord.setHostState('vm', 'active', 'test');
  }
});

test('long wait: a job waiting with an idle host it could use is warned of (status, events, its client), never cancelled', async () => {
  const saved = coord.config.hangs;
  coord.setHostState('vm', 'drain', 'test');
  try {
    // off: no warning, however long
    coord.config.hangs = { ...saved, longWait: 300 };
    const quiet = coord.createJob({ argv: ['true'], dir: dir('t68-off'), remoteOk: true, onlyHost: 'vm' }, 'test');
    await sleep(800);
    assert.equal(quiet.waitWarn ?? null, null);
    assert.equal(coord.view(quiet).waitWarn, null);
    coord.cancel(quiet.id, 'test');

    coord.config.hangWarnings = true;
    const d = dir('t68');
    const run = cli(['run', '--dir', d, '--remote-ok', '--host', 'vm', '--', 'true']);
    const j = await waitingIn(d);
    await until(() => j.waitWarn, 8000, 'a warning');
    const w = coord.view(j).waitWarn;
    assert.deepEqual(w.idle, ['mirror'], 'mirror shares its folder and is idle; vm is drained, far takes only repositories');
    assert.match(w.text, new RegExp(`^waited \\S+ \\(\\S+ for the same reason\\) while mirror is idle: vm is drained; argus unpin ${j.id} lets it go anywhere, argus move ${j.id} mirror --force sends it there$`));
    assert.ok(coord.events.some(e => e.kind === 'longwait' && e.jobId === j.id && /a warning: nothing is done to it/.test(e.text)));
    const st = await cli(['status']);
    assert.match(st.out, /long wait: waited .* while mirror is idle: vm is drained.*\(a warning only\)/);
    await sleep(600);
    assert.equal(j.state, 'waiting', 'nothing is done to it');
    // its client said so on its stderr
    coord.cancel(j.id, 'test');
    const r = await run;
    assert.match(r.err, new RegExp(`${j.id} has waited \\S+ .* while mirror is idle: vm is drained.*\\(a warning: nothing is done to it\\)`));
  } finally {
    coord.config.hangs = saved;
    coord.config.hangWarnings = false;
    coord.setHostState('vm', 'active', 'test');
  }
});

test('a restart with a host silent still refuses a pinned job too big for it, by the size the store kept; a fresh report replaces it', async () => {
  coord.report('vm', { cpus: 4, busy: 0, mountsOk: true, mem: { total: 4 * 2 ** 30, available: 3 * 2 ** 30 } });
  await store.idle();
  assert.ok((await store.load()).hostMem.some(m => m.name === 'vm' && m.total === 4 * 2 ** 30), 'saved as it reported');
  const later = Date.now() + 2 * 86400e3;   // two days on, and vm has said nothing since
  const again = new Coordinator({ config: config(), store, checkLocks: false, now: () => later });
  await again.init();
  assert.throws(() => again.createJob({ argv: ['true'], dir: dir('t69'), remoteOk: true, onlyHost: 'vm', mem: '6G' }, 'test'),
    /refused: this job can never run on vm: vm is too small for its 6 GB of memory \(it had 4 GB when it last reported, \S+ ago\)/);
  const vm = again.snapshot().hosts.find(h => h.name === 'vm');
  assert.equal(vm.memKnown.total, 4 * 2 ** 30);
  assert.ok(later - vm.memKnown.at >= 2 * 86400e3 - 60e3, 'its age shows');
  // it reports again, bigger: that counts, and is kept
  again.report('vm', { cpus: 4, busy: 0, mountsOk: true, mem: { total: 8 * 2 ** 30, available: 7 * 2 ** 30 } });
  again.setHostState('vm', 'drain', 'test');
  const j = again.createJob({ argv: ['true'], dir: dir('t69'), remoteOk: true, onlyHost: 'vm', mem: '6G' }, 'test');
  assert.equal(j.state, 'waiting');
  again.cancel(j.id, 'test');
  again.setHostState('vm', 'active', 'test');
  await store.idle();
  assert.ok((await store.load()).hostMem.some(m => m.name === 'vm' && m.total === 8 * 2 ** 30));
  coord.hostMem.delete('vm');   // (the live coordinator: as it was)
});

test('a job with history only on another host gets an estimate said to be from there; its own runs there win', async () => {
  const { keyOf } = await import('../server/jobkey.mjs');
  const argv = ['make', 't70'];
  const run = (id, host, secs) => ({ id, seq: 0, kind: 'run', project: 't70', argv, key: keyOf(argv), needs: [], state: 'done', rc: 0, host,
    startedAt: Date.now() - secs * 1000 - 5000, endedAt: Date.now() - 5000, createdAt: Date.now() - secs * 1000 - 6000 });
  coord.recent.unshift(run('jx701', 'mirror', 720));
  coord.setHostState('vm', 'drain', 'test');
  try {
    const a = coord.createJob({ argv, project: 't70', dir: dir('t70'), remoteOk: true, onlyHost: 'vm' }, 'test');
    const v = coord.view(a);
    assert.deepEqual([v.typical, v.typicalFrom], [720, ['mirror']]);
    const st = await cli(['status']);
    assert.match(st.out, new RegExp(`${a.id} +\\S+ \\(usually \\S+ \\(from mirror\\)\\)`));
    coord.cancel(a.id, 'test');
    // once it has run on vm, that is what counts there
    coord.recent.unshift(run('jx702', 'vm', 60));
    const b = coord.createJob({ argv, project: 't70', dir: dir('t70'), remoteOk: true, onlyHost: 'vm' }, 'test');
    assert.deepEqual([coord.view(b).typical, coord.view(b).typicalFrom], [60, null]);
    coord.cancel(b.id, 'test');
  } finally {
    coord.setHostState('vm', 'active', 'test');
    coord.recent = coord.recent.filter(r => !/^jx70/.test(r.id));
  }
});
