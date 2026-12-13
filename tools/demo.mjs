// A coordinator with made-up machines and jobs, for screenshots and for working
// on the page: nothing runs, nothing is kept (a store in a temporary folder),
// and the page needs no login.
//
//   node tools/demo.mjs [PORT] [HOST]     then open http://HOST:PORT/
//
// The machines are builder (the main one), vm and laptop (on Wi-Fi, so slow at
// network). About three hours of earlier runs come first, so jobs have usual
// times and the timeline has a past; then the last half hour leads up to now.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Coordinator } from '../server/coord.mjs';
import { makeServer } from '../server/app.mjs';
import { openJson } from '../server/stores/json.mjs';

const port = Number(process.argv[2] || 3041);
const bind = process.argv[3] || '127.0.0.1';
const MIN = 60000;

let clock = Date.now() - (38 + 145) * MIN;  // the past is played out first
let live = false;
const now = () => (live ? Date.now() : clock);
const step = m => { clock += m * MIN; report(); startGranted(); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-demo-'));
const store = await openJson(path.join(dir, 'demo.jsonl'));
await store.init();

const config = {
  leaseSeconds: 1e9,                        // no clients to keep leases alive
  hosts: [
    { name: 'builder', main: true, slots: 3, cores: 3 },
    { name: 'vm', ssh: 'me@vm.example.lan', slots: 2, cores: 3, shares: ['/home/me/src'] },
    { name: 'laptop', ssh: 'laptop', slots: 2, cores: 2, shares: ['/home/me/src'], slow: ['network'] },
  ],
  resources: [
    { name: 'chrome-9222', port: 9222, host: 'builder', runsOn: 'laptop', about: "the laptop's Chrome, its CDP port tunnelled to the builder" },
    { name: 'chrome-9224', port: 9224, host: 'builder', runsOn: 'tablet', about: 'Chrome Dev on the tablet, tunnelled to the builder' },
    { name: 'gpu', host: 'builder', runsOn: 'builder', about: 'the graphics card, for one job at a time' },
  ],
};
const coord = new Coordinator({ config, store, now, checkLocks: false, hostname: 'builder' });
await coord.init();

let sid = 4100;
const jobs = {};
const client = { host: 'builder', user: 'me', who: 'cli' };
function submit(key, spec) {
  const j = coord.createJob({ client, ...spec });
  jobs[key] = j;
  return j;
}
// the granted ones start, each with a session the agents' process lists can point at
function startGranted() {
  for (const j of coord.jobs.values()) if (j.state === 'granted') coord.started(j.id, { pid: ++sid, sid });
}
const src = p => `/home/me/src/${p}`;

// ---- what each machine says about itself -----------------------------------
const GB = 2 ** 30;
const runningOn = h => [...coord.jobs.values()].filter(j => j.host === h && j.state === 'running');
function top(h, extra = []) {
  const procs = runningOn(h).map(j => ({
    pid: j.pid, sid: j.sid, cpu: j.cores ? Math.min(j.cores, 0.9 + (j.seq % 5) / 5) : 0.3,
    cmd: j.argv.join(' '), short: j.argv.join(' ').slice(0, 70), cwd: j.dir,
  }));
  return [...procs, ...extra].sort((a, b) => b.cpu - a.cpu);
}
// a little wobble, the same each run, so the page's CPU graphs look like a machine's
let seed = 7;
const wobble = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
const busyOf = (h, extra = 0) => Math.max(0, Math.round((runningOn(h).reduce((s, j) => s + Math.min(j.cores || 1, 2.4), 0) + extra + wobble() * 1.2) * 10) / 10);
function report() {
  coord.report('builder', {
    cpus: 12, busy: busyOf('builder', 1.1), load: [6.2, 5.8, 5.1], uptime: 864000, mountsOk: true,
    cpuModel: 'AMD Ryzen 9 7900 12-Core Processor',
    // the laptop's tunnel is up; the tablet's is not
    cdpUp: { 9222: { up: true, browser: 'Chrome/161.0.8198.0' }, 9224: { up: false, why: 'nothing is listening (is its tunnel up?)' } },
    mem: { total: 32 * GB, available: 14.5 * GB }, disk: { free: 212 * GB, total: 931 * GB },
    top: top('builder', [{ pid: 2210, sid: 2210, cpu: 1.1, cmd: '/usr/lib/firefox/firefox', short: 'firefox', cwd: '/home/me' }]),
  });
  coord.report('vm', {
    cpus: 6, busy: busyOf('vm'), load: [3.1, 2.9, 2.4], uptime: 302000, mountsOk: true, cpuModel: 'Intel(R) Xeon(R) E-2236 CPU @ 3.40GHz',
    mem: { total: 8 * GB, available: 3.2 * GB }, disk: { free: 41 * GB, total: 64 * GB }, top: top('vm'),
  });
  coord.report('laptop', {
    cpus: 8, busy: busyOf('laptop', 0.4), load: [1.4, 1.2, 1.0], uptime: 41000, mountsOk: true, cpuModel: '11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz',
    mem: { total: 16 * GB, available: 9.1 * GB }, disk: { free: 120 * GB, total: 256 * GB },
    top: top('laptop', [{ pid: 990, sid: 990, cpu: 0.4, cmd: '/opt/chrome/chrome --type=renderer', short: 'chrome --type=renderer', cwd: '/home/me' }]),
  });
}

// ---- earlier runs: usual times for what runs later -----------------------
// Each batch is queued at once; each job ends the given minutes after it starts.
// rc 'cancel' cancels it then instead.
const RELEASE = { project: 'engine', dir: src('engine'), argv: ['make', '-j3', 'release'], remoteOk: true };
const UNIT = { project: 'engine', dir: src('engine'), argv: ['make', '-j3', 'test'], remoteOk: true };
const LINT = { project: 'shop', dir: src('shop'), argv: ['npm', 'run', 'lint'], remoteOk: true };
const E2E = { project: 'shop', dir: src('shop'), argv: ['npm', 'run', 'e2e'], needs: ['chrome-9222'] };
const ITEST = { project: 'shop', dir: src('shop-api'), argv: ['go', 'test', './...', '-run', 'Integration'], remoteOk: true };
const TSC = { project: 'shop', dir: src('shop-web'), argv: ['npx', 'tsc', '--noEmit', '-p', '.'], remoteOk: true };
const HUGO = { project: 'site', dir: src('site'), argv: ['hugo', '--minify'], remoteOk: true };
const BAKE = { project: 'game', dir: src('game'), argv: ['python3', 'tools/bake_lightmaps.py', '--level', 'harbour'], needs: ['gpu'] };
const IMAGES = { project: 'os', dir: src('os'), argv: ['make', 'disk-images'], remoteOk: true, heavy: ['network'] };
const ISO = { project: 'os', dir: src('os-live'), argv: ['make', 'live.iso'], remoteOk: true, heavy: ['network'] };
const FUZZ = { project: 'engine', dir: src('engine-fuzz'), argv: ['cargo', 'fuzz', 'run', 'parser', '--', '-max_total_time=1800'], remoteOk: true };
const BENCH = { project: 'engine', dir: src('engine-bench'), argv: ['make', 'bench'] };
function batch(list) {
  const runs = list.map(([spec, min, rc = 0]) => ({ j: coord.createJob({ client, ...spec }), min, rc }));
  startGranted();
  while (runs.some(r => !r.over)) {
    step(1);
    for (const r of runs) {
      if (r.over || !r.j.startedAt || now() - r.j.startedAt < r.min * MIN) continue;
      if (r.rc === 'cancel') { coord.cancel(r.j.id, 'me'); coord.done(r.j.id, { rc: 143 }); } else coord.done(r.j.id, { rc: r.rc });
      r.over = true;
    }
    startGranted();
  }
}
report();
batch([[RELEASE, 9], [LINT, 4], [UNIT, 7], [IMAGES, 18], [E2E, 6], [HUGO, 1]]);
step(12);
batch([[ITEST, 15], [TSC, 5], [BAKE, 25], [FUZZ, 31], [HUGO, 1], [BENCH, 12]]);
step(9);
batch([[RELEASE, 10], [UNIT, 8], [IMAGES, 17], [TSC, 5], [E2E, 7, 1], [ISO, 26]]);
step(14);
batch([[RELEASE, 8], [ITEST, 16], [BAKE, 24], [FUZZ, 30], [TSC, 6], [LINT, 3, 'cancel'], [ISO, 27]]);
await store.idle();                         // the store has them before the usual times are asked for
clock = Math.max(clock, Date.now() - 38 * MIN);

// ---- the last half hour ---------------------------------------------------
report();
submit('lint', { project: 'shop', dir: src('shop'), argv: ['npm', 'run', 'lint'], remoteOk: true });
submit('unit', { project: 'engine', dir: src('engine'), argv: ['make', '-j3', 'test'], remoteOk: true });
startGranted();
step(4); coord.done(jobs.lint.id, { rc: 0 });
step(3); coord.done(jobs.unit.id, { rc: 0 });
submit('docs', { project: 'site', dir: src('site'), argv: ['hugo', '--minify'], remoteOk: true });
startGranted();
step(1); coord.done(jobs.docs.id, { rc: 0 });
submit('flaky', { project: 'shop', dir: src('shop'), argv: ['npm', 'run', 'e2e'], needs: ['chrome-9222'] });
startGranted();
step(6); coord.done(jobs.flaky.id, { rc: 1 });

step(2);
submit('build', { project: 'engine', dir: src('engine'), argv: ['make', '-j3', 'release'], remoteOk: true });
submit('render', { project: 'game', dir: src('game'), argv: ['python3', 'tools/bake_lightmaps.py', '--level', 'harbour'], needs: ['gpu'] });
startGranted();
step(5);
submit('itest', { project: 'shop', dir: src('shop-api'), argv: ['go', 'test', './...', '-run', 'Integration'], remoteOk: true });
startGranted();
step(4);
submit('images', { project: 'os', dir: src('os'), argv: ['make', 'disk-images'], remoteOk: true, heavy: ['network'] });
submit('e2e', { project: 'shop', dir: src('shop'), argv: ['npm', 'run', 'e2e'], needs: ['chrome-9222'] });
submit('fuzz', { project: 'engine', dir: src('engine-fuzz'), argv: ['cargo', 'fuzz', 'run', 'parser', '--', '-max_total_time=1800'], remoteOk: true });
startGranted();
step(3);
submit('docs2', { project: 'site', dir: src('site'), argv: ['hugo', '--minify'], remoteOk: true });
startGranted();
step(1); coord.done(jobs.docs2.id, { rc: 0 });
submit('types', { project: 'shop', dir: src('shop-web'), argv: ['npx', 'tsc', '--noEmit', '-p', '.'], remoteOk: true });
step(2);
submit('bench', { project: 'engine', dir: src('engine-bench'), argv: ['make', 'bench'] });
submit('iso', { project: 'os', dir: src('os-live'), argv: ['make', 'live.iso'], remoteOk: true, heavy: ['network'] });
coord.event({ kind: 'state', host: 'laptop', text: 'laptop: active (by me)' });
startGranted();
step(4);

for (let i = 0; i < 100; i++) report();     // a graph's worth of readings
live = true;
coord.schedule();
setInterval(() => { report(); startGranted(); coord.tick(); }, 2000);

// the page with no login: every request is "demo"
const auth = { token: async () => ({ name: 'demo' }), session: async () => ({ name: 'demo' }), logout: async () => {}, loginLink: async () => '' };
const server = makeServer({ coord, store, auth });
server.listen(port, bind, () => console.log(`argus demo on http://${bind}:${port}/ (${coord.jobs.size} live jobs)`));
const bye = () => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); };
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
