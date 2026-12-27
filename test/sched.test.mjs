import { test } from 'node:test';
import assert from 'node:assert/strict';
import { place, expects, grows, coresOf, coresNow, cpuList, memKept } from '../server/sched.mjs';

const host = (name, o = {}) => ({ name, main: false, slots: 2, cores: 3, cpus: 10, busy: 0, shares: ['/src'], state: 'active', fresh: true, mountsOk: true, ...o });
const main = (o = {}) => host('main', { main: true, slots: 3, shares: [], ...o });
let n = 0;
const job = (o = {}) => ({ id: `j${++n}`, state: 'waiting', needs: [], cores: 3, slot: true, remoteOk: false, dir: '/src/a', folderLock: true, ...o });

test('fills the main host first, then a host that shares the folder', () => {
  const jobs = [job({ dir: '/src/1' }), job({ dir: '/src/2' }), job({ dir: '/src/3' }), job({ dir: '/src/4', remoteOk: true }), job({ dir: '/src/5' })];
  const r = place({ hosts: [main(), host('vm')], resources: [], jobs });
  assert.deepEqual(r.grants.map(g => [g.host, g.slotIndex]), [['main', 0], ['main', 1], ['main', 2], ['vm', 0]]);
  assert.match(r.reasons.get(jobs[4].id), /main runs 3 jobs at most, and has them/);
});

test('a job that may not leave waits; a younger one that may goes elsewhere', () => {
  const running = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}` }));
  const a = job({ dir: '/src/x' });
  const b = job({ dir: '/src/y', remoteOk: true });
  const c = job({ dir: '/src/z' });
  const r = place({ hosts: [main(), host('vm')], resources: [], jobs: [...running, a, b, c] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[b.id, 'vm']]);
});

test('no overtaking on the same host: an older job waiting for it reserves it', () => {
  const run = job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/r' });
  const old = job({ dir: '/src/o', cores: 9 });   // too big for what is left
  const young = job({ dir: '/src/y', cores: 1 });
  const r = place({ hosts: [main({ slots: 3, busy: 3 })], resources: [], jobs: [run, old, young] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(young.id), /an older job is waiting for main/);
});

test('one job per folder', () => {
  const a = job({ dir: '/src/same' }), b = job({ dir: '/src/same' }), c = job({ dir: '/src/same', folderLock: false });
  const r = place({ hosts: [main()], resources: [], jobs: [a, b, c] });
  assert.deepEqual(r.grants.map(g => g.id), [a.id, c.id]);
  assert.match(r.reasons.get(b.id), /folder/);
});

test('a folder held by an old lock waits', () => {
  const a = job({ dir: '/src/held' });
  const r = place({ hosts: [main()], resources: [], jobs: [a], busyFolders: ['/src/held'] });
  assert.equal(r.grants.length, 0);
});

test('slots held by old lock files are skipped', () => {
  const r = place({ hosts: [main({ heldSlots: [0, 2] })], resources: [], jobs: [job(), job({ dir: '/src/b' })] });
  assert.deepEqual(r.grants.map(g => g.slotIndex), [1]);
});

test('a resource goes to one job at a time, on its host', () => {
  const res = [{ name: 'chrome', capacity: 1, host: 'main', quiet: [] }];
  const a = job({ needs: ['chrome'], slot: false, remoteOk: true, dir: '/src/a' });
  const b = job({ needs: ['chrome'], slot: false, dir: '/src/b' });
  const r = place({ hosts: [main(), host('vm')], resources: res, jobs: [a, b] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[a.id, 'main']]);
  assert.match(r.reasons.get(b.id), /waiting for chrome/);
});

test('a resource in use outside Argus is granted to no one', () => {
  const res = [{ name: 'chrome', capacity: 1, external: 1, quiet: [] }];
  const r = place({ hosts: [main()], resources: res, jobs: [job({ needs: ['chrome'] })] });
  assert.equal(r.grants.length, 0);
  assert.match([...r.reasons.values()][0], /outside Argus/);
});

test('a quiet host: no new jobs while the resource is held, and the claim waits for it to empty', () => {
  const res = [{ name: 'chrome', capacity: 1, host: 'main', quiet: ['laptop'], onBusy: 'wait' }];
  const onLaptop = job({ state: 'running', host: 'laptop', slotIndex: 0, dir: '/src/l' });
  const test1 = job({ needs: ['chrome'], slot: false, dir: '/src/t' });
  const other = job({ remoteOk: true, dir: '/src/o' });
  const hosts = [main({ slots: 0 }), host('laptop')];
  let r = place({ hosts, resources: res, jobs: [onLaptop, test1, other] });
  assert.equal(r.grants.length, 0, 'the test waits, and the laptop takes nothing new');
  assert.match(r.reasons.get(test1.id), /laptop to finish/);
  r = place({ hosts, resources: res, jobs: [test1, other] });
  assert.deepEqual(r.grants.map(g => g.id), [test1.id], 'the laptop has emptied: the test goes, the laptop stays quiet');
});

test("onBusy 'pause' stops the quiet host's jobs instead", () => {
  const res = [{ name: 'chrome', capacity: 1, host: 'main', quiet: ['laptop'], onBusy: 'pause' }];
  const onLaptop = job({ state: 'running', host: 'laptop', slotIndex: 0, dir: '/src/l' });
  const t = job({ state: 'running', host: 'main', needs: ['chrome'], slot: false, dir: '/src/t' });
  const r = place({ hosts: [main(), host('laptop')], resources: res, jobs: [onLaptop, t] });
  assert.ok(r.stop.has(onLaptop.id));
});

test('drained and paused hosts take nothing; paused ones stop their jobs', () => {
  const run = job({ state: 'running', host: 'vm', slotIndex: 0, dir: '/src/r' });
  const w = job({ remoteOk: true, dir: '/src/w' });
  const r = place({ hosts: [main({ slots: 0 }), host('vm', { state: 'pause' })], resources: [], jobs: [run, w] });
  assert.equal(r.grants.length, 0);
  assert.ok(r.stop.has(run.id));
  const r2 = place({ hosts: [main({ slots: 0 }), host('vm', { state: 'drain' })], resources: [], jobs: [run, w] });
  assert.equal(r2.stop.size, 0);
  assert.match(r2.reasons.get(w.id), /drained/);
});

test('a host busy outside Argus takes fewer jobs, but always one', () => {
  const hosts = [main({ busy: 9, cpus: 10 })];
  const r = place({ hosts, resources: [], jobs: [job({ dir: '/src/a' }), job({ dir: '/src/b' })] });
  assert.equal(r.grants.length, 1, 'the first goes (nothing of ours runs there)');
  const r2 = place({ hosts, resources: [], jobs: [job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/r' }), job({ dir: '/src/c' })] });
  assert.equal(r2.grants.length, 0);
  assert.match([...r2.reasons.values()][0], /main has no 3 processors to spare \(9\.0 of 10 in use; 3 for its Argus jobs\)/);
});

const GB = 2 ** 30;
const roomy = (o = {}) => ({ mem: 2 * GB, memTotal: 8 * GB, memAvail: 5 * GB, memReserve: 0.25 * GB, ...o });

test('a job starts only where there is memory for its cap, counting what the jobs there may grow into', () => {
  const a = job({ dir: '/src/m1' }), b = job({ dir: '/src/m2' }), c = job({ dir: '/src/m3' });
  // (never run before, under the host's 2 GB cap: each starts with room for half of it, 1 GB)
  const r = place({ hosts: [main(roomy({ memAvail: 2.5 * GB }))], resources: [], jobs: [a, b, c] });
  assert.deepEqual(r.grants.map(g => g.id), [a.id, b.id]);
  assert.match(r.reasons.get(c.id), /main has 256 MB of memory to give, and it needs 1 GB \(half its cap: no good run of it yet\)/);
  assert.match(r.reasons.get(c.id), /kept for [a-z0-9]+ \([0-9.]+ [MG]B\)[^.]* to grow into/);
  // (an unknown one counts for half its cap once it runs; one that asked for its cap, for all of it)
  assert.equal(grows(2 * GB, {}), GB);
  assert.equal(grows(2 * GB, { mem: 2 * GB }), 2 * GB);
  // one that has grown already is in what is available: only the rest is kept for it
  const run = job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/r', cap: 2 * GB, used: 1.5 * GB });
  const r2 = place({ hosts: [main(roomy({ memAvail: 3 * GB }))], resources: [], jobs: [run, job({ dir: '/src/m4' })] });
  assert.equal(r2.grants.length, 1);
});

test('what its last runs used is kept for a job, not its whole cap', () => {
  assert.equal(expects(2 * GB, 1 * GB), 1.25 * GB);
  assert.equal(expects(2 * GB, 1.9 * GB), 2 * GB);
  assert.equal(expects(2 * GB, null), 2 * GB);
  const over = place({ hosts: [main(roomy({ memOver: 1.5 * GB }))], resources: [], jobs: [1, 2, 3].map(i => job({ dir: `/src/o${i}` })) });
  assert.equal(over.grants.length, 3);
  const jobs = [1, 2, 3].map(i => job({ dir: `/src/u${i}`, usualMem: 0.4 * GB }));
  const r = place({ hosts: [main(roomy({ memAvail: 2.5 * GB }))], resources: [], jobs });
  assert.equal(r.grants.length, 3);
});

test('a job too big for a host does not hold up the others, nor does one waiting for memory no job there has', () => {
  const big = job({ dir: '/src/big', mem: 9 * GB }), small = job({ dir: '/src/small' });
  const r = place({ hosts: [main(roomy())], resources: [], jobs: [big, small] });
  assert.deepEqual(r.grants.map(g => g.id), [small.id]);
  assert.match(r.reasons.get(big.id), /too small for its 9 GB/);
  const some = job({ dir: '/src/some', mem: 5 * GB });      // half of it, 2.5 GB, is more than there is
  const r2 = place({ hosts: [main(roomy({ memAvail: 2.5 * GB }))], resources: [], jobs: [some, small] });
  assert.deepEqual(r2.grants.map(g => g.id), [small.id]);
});

test('an older job waiting for memory has its turn before a younger, smaller one', () => {
  const run = job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/r', cap: 2 * GB, used: 2 * GB });
  const old = job({ dir: '/src/old', mem: 6 * GB }), young = job({ dir: '/src/young', mem: 1 * GB });
  const r = place({ hosts: [main(roomy({ memAvail: 3 * GB }))], resources: [], jobs: [run, old, young] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(young.id), /an older job is waiting for main/);
});

test('a small worker is passed over by a job known to need more than its cap, and held up by none that could never fit', () => {
  const full = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}`, cap: 1, used: 1 }));
  const small = host('small', { mem: 1 * GB, memTotal: 6 * GB, memAvail: 1.5 * GB, memReserve: 0.25 * GB });
  const hosts = [main(roomy()), small];
  const big = job({ dir: '/src/k1', remoteOk: true, usualMem: 1.7 * GB });
  const asks = job({ dir: '/src/k2', remoteOk: true, mem: 3 * GB });       // more than it has, even empty
  const fits = job({ dir: '/src/k3', remoteOk: true }), next = job({ dir: '/src/k4', remoteOk: true });
  // (a job there already, so the host is not empty)
  const there = job({ state: 'running', host: 'small', slotIndex: 0, dir: '/src/r9', cap: 0.2 * GB, used: 0.2 * GB });
  const r = place({ hosts, resources: [], jobs: [...full, there, big, asks, fits, next] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[fits.id, 'small']]);
  assert.match(r.reasons.get(big.id), /small caps it at 1 GB, and it has used 1.7 GB/);
  // and with a place on the main host, what does not fit the worker goes there at once
  const r2 = place({ hosts: [small, main(roomy())], resources: [], jobs: [big, asks] });
  assert.deepEqual(r2.grants.map(g => [g.id, g.host]), [[big.id, 'main'], [asks.id, 'main']]);
  const r3 = place({ hosts: [small, main(roomy())], resources: [], jobs: [asks] });
  assert.deepEqual(r3.grants.map(g => [g.id, g.host]), [[asks.id, 'main']]);
});

test('with no cap, or nothing known of a host, memory does not hold a job back', () => {
  for (const o of [roomy({ mem: null, memAvail: 0 }), roomy({ memAvail: null, memTotal: null })]) {
    assert.equal(place({ hosts: [main(o)], resources: [], jobs: [job({ dir: '/src/n' })] }).grants.length, 1);
  }
});

test('a moved job goes only to its host', () => {
  const j = job({ dir: '/src/m', movedTo: 'vm', remoteOk: true });
  const r = place({ hosts: [main(), host('vm')], resources: [], jobs: [j] });
  assert.deepEqual(r.grants.map(g => g.host), ['vm']);
});

test('a job queued without remoteOk never leaves the main host, even moved', () => {
  const j = job({ dir: '/src/pin', movedTo: 'vm' });
  const r = place({ hosts: [main(), host('vm')], resources: [], jobs: [j] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(j.id), /may not leave the main host/);
});

test('a host that is not reporting, or lost its mounts, takes nothing', () => {
  const j = job({ remoteOk: true, dir: '/src/a' });
  const r = place({ hosts: [main({ slots: 0 }), host('vm', { fresh: false }), host('vm2', { mountsOk: false })], resources: [], jobs: [j] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(j.id), /not reporting.*lost its shared folders/);
});

test('a job heavy on the network skips a worker with a slow network, and takes the next', () => {
  const full = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}` }));
  const io = job({ dir: '/src/io', remoteOk: true, heavy: ['network'] });
  const cpu = job({ dir: '/src/cpu', remoteOk: true });
  const hosts = [main(), host('laptop', { slow: ['network'] }), host('vm')];
  const r = place({ hosts, resources: [], jobs: [...full, io, cpu] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[io.id, 'vm'], [cpu.id, 'laptop']]);
});

test('with nowhere else, a heavy job waits and says why; sent there by name, it goes', () => {
  const full = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}` }));
  const io = job({ dir: '/src/io2', remoteOk: true, heavy: ['network', 'cpu'] });
  const hosts = [main(), host('laptop', { slow: ['cpu', 'network'] })];
  let r = place({ hosts, resources: [], jobs: [...full, io] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(io.id), /laptop is slow at network and cpu/);
  r = place({ hosts, resources: [], jobs: [...full, { ...io, movedTo: 'laptop' }] });
  assert.deepEqual(r.grants.map(g => g.host), ['laptop']);
});

test('a mirror worker takes jobs heavy on the network, but only those it has a copy for', () => {
  const hosts = [main({ slots: 0 }), host('laptop', { slow: ['network'], mirror: true })];
  const io = { heavy: ['network'], remoteOk: true, folderLock: true };
  const a = job({ ...io, gitTop: '/src/a' }), b = job({ ...io, dir: '/src/b', gitTop: null });
  const r = place({ hosts, resources: [], jobs: [a, b] });
  assert.deepEqual(r.grants.map(g => g.id), [a.id]);
  assert.match(r.reasons.get(b.id), /laptop is slow at network/);
});

test('the main host is never too slow for a job', () => {
  const io = job({ dir: '/src/io3', heavy: ['network'] });
  const r = place({ hosts: [main({ slow: ['network'] })], resources: [], jobs: [io] });
  assert.deepEqual(r.grants.map(g => g.host), ['main']);
});

test('a job needing a resource that does not answer waits, and says why; a hold by hand may still take it', () => {
  const res = [{ name: 'chrome', host: 'main', capacity: 1, down: 'nothing is listening (is its tunnel up?)' }];
  const run = job({ dir: '/src/e2e', needs: ['chrome'] });
  const hold = job({ kind: 'hold', slot: false, needs: ['chrome'], dir: null, folderLock: false });
  const r = place({ hosts: [main()], resources: res, jobs: [run, hold] });
  assert.match(r.reasons.get(run.id), /chrome does not answer: nothing is listening/);
  assert.deepEqual(r.grants.map(g => g.id), [hold.id]);
});

test('a host with tags takes only jobs carrying one of them', () => {
  const full = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}` }));
  const plain = job({ dir: '/src/plain', remoteOk: true });
  const tagged = job({ dir: '/src/tagged', remoteOk: true, tags: ['far'] });
  const sent = job({ dir: '/src/sent', remoteOk: true, onlyHost: 'far' });
  const r = place({ hosts: [main(), host('far', { tags: ['far', 'ok'] })], resources: [], jobs: [...full, plain, tagged, sent] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[tagged.id, 'far']]);
  assert.match(r.reasons.get(sent.id), /far takes only jobs tagged far or ok/);
});

test('a job waiting on jobs it started lends them its slot, its processors and its room', () => {
  const hosts = [main({ slots: 2, ...roomy({ memAvail: 5 * GB, mem: 3 * GB }) })];
  const other = job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/o', used: 0.2 * GB, cap: 3 * GB, mem: 3 * GB });
  const suite = job({ state: 'running', host: 'main', slotIndex: 1, dir: '/src/s', used: 0.2 * GB, cap: 3 * GB, mem: 3 * GB });
  const t1 = job({ dir: '/src/s', folderLock: false, parent: suite.id, mem: 0.5 * GB });
  const t2 = job({ dir: '/src/s', folderLock: false, parent: suite.id, mem: 0.5 * GB });
  const r = place({ hosts, resources: [], jobs: [other, suite, t1, t2] });
  // one slot more (index 2, which has no lock file of its own), and the 2.8 GB the suite could grow into is not kept for it
  assert.deepEqual(r.grants.map(g => [g.id, g.slotIndex]), [[t1.id, 2]]);
  assert.match(r.reasons.get(t2.id), /main runs 2 jobs at most, and has them \(and 1 lent\)/);
  // without children it holds its slot and its room as before
  const r2 = place({ hosts, resources: [], jobs: [other, suite, job({ dir: '/src/x', mem: 0.5 * GB })] });
  assert.equal(r2.grants.length, 0);
});

test('a mirror worker gives a job that shares its folder a copy of its own', async () => {
  const { mirrorOf } = await import('../server/coord.mjs');
  const hc = { mirror: { keepFree: 1 }, shares: ['/src'], runner: '/opt/argus/bin/argus-remote-run' };
  assert.equal(mirrorOf(hc, { id: 'j7', gitTop: '/src/a', folderLock: true }).own, null);
  assert.equal(mirrorOf(hc, { id: 'j8', gitTop: '/src/a', folderLock: false }).own, 'j8');
  const hosts = [main({ slots: 0 }), host('laptop', { slow: ['network'], mirror: true })];
  const a = job({ heavy: ['network'], remoteOk: true, folderLock: false, gitTop: '/src/a' });
  assert.deepEqual(place({ hosts, resources: [], jobs: [a] }).grants.map(g => g.host), ['laptop']);
});

test('a job counts the processors it asked for, else what its last runs kept busy, else the host\'s', () => {
  const h = { cores: 3, cpus: 8 };
  assert.equal(coresOf({ slot: true, cores: 2, usualCores: 0.4 }, h), 2);
  assert.equal(coresOf({ slot: true, cores: null, usualCores: 0.4 }, h), 1);
  assert.equal(coresOf({ slot: true, cores: null, usualCores: 2.1 }, h), 3);
  assert.equal(coresOf({ slot: true, cores: null, usualCores: 30 }, h), 8);      // never more than the host has
  assert.equal(coresOf({ slot: true, cores: null, usualCores: null }, h), 3);
  assert.equal(coresOf({ slot: false, cores: null, usualCores: 2 }, h), 0);
  assert.deepEqual([cpuList([7, 6, 5, 2, 0]), cpuList([3]), cpuList([])], ['0,2,5-7', '3', '']);
});

test('a host fills by its processors: small jobs many, big ones few, each on processors of its own', () => {
  const small = Array.from({ length: 10 }, (_, i) => job({ dir: `/src/s${i}`, cores: null, usualCores: 0.7 }));
  const r = place({ hosts: [main({ slots: 8, cpus: 8 })], resources: [], jobs: small });
  assert.equal(r.grants.length, 8);                                          // the most it runs at once
  assert.deepEqual(r.grants.map(g => g.pin), ['7', '6', '5', '4', '3', '2', '1', '0']);
  assert.ok(r.grants.every(g => g.cores === 1));
  const big = Array.from({ length: 4 }, (_, i) => job({ dir: `/src/b${i}`, cores: null }));    // no history: the host's 3
  const r2 = place({ hosts: [main({ slots: 8, cpus: 8 })], resources: [], jobs: big });
  assert.deepEqual(r2.grants.map(g => g.pin), ['5-7', '2-4', '0-1,7']);       // 3 + 3 + 3 = 9 <= 8 + 1 to spare
  assert.match(r2.reasons.get(big[3].id), /main has no 3 processors to spare \(0\.0 of 8 in use; 9 for its Argus jobs\)/);
});

test('a new job gets the processors the running ones use least; a parked one\'s are free', () => {
  const run = job({ state: 'running', host: 'main', slotIndex: 0, cores: 2, pin: '6-7', dir: '/src/r' });
  const parent = job({ state: 'running', host: 'main', slotIndex: 1, cores: 3, pin: '3-5', dir: '/src/p' });
  const child = job({ dir: '/src/c', cores: null, usualCores: 2.5, parent: parent.id });
  const r = place({ hosts: [main({ slots: 8, cpus: 8 })], resources: [], jobs: [run, parent, child] });
  assert.deepEqual(r.grants.map(g => [g.id, g.cores, g.pin]), [[child.id, 3, '3-5']]);
});

test('a job that has run a while is kept twice what it has used, not its whole cap', () => {
  const T = 1e12, MIN = 60e3;
  const run = (o = {}) => job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/g', mem: 3 * GB, cap: 3 * GB, used: 0.25 * GB, peakMem: 0.25 * GB, startedAt: T - 60 * MIN, ...o });
  // an hour at 250 MB: kept 512 MB (twice its most, at least 512 MB), so a job of 4 GB fits beside it
  assert.equal(grows(3 * GB, run(), T), 0.5 * GB);
  assert.equal(grows(3 * GB, run({ peakMem: 1 * GB }), T), 2 * GB);
  assert.equal(grows(3 * GB, run({ peakMem: 2 * GB }), T), 3 * GB);          // never more than before
  assert.equal(grows(3 * GB, run({ startedAt: T - 2 * MIN }), T), 3 * GB);   // too soon to tell
  assert.equal(grows(3 * GB, run()), 3 * GB);                                // no clock: as before
  const big = job({ dir: '/src/big', mem: 7.5 * GB });      // never run: room for half, 3.75 GB
  const hosts = [main({ ...roomy({ memAvail: 4.7 * GB, mem: 3 * GB, memOver: 2 * GB }) })];
  const r = place({ hosts, resources: [], jobs: [run(), big], now: T });
  assert.deepEqual(r.grants.map(g => g.id), [big.id]);
  const r2 = place({ hosts, resources: [], jobs: [run({ startedAt: T - MIN }), big], now: T });
  assert.equal(r2.grants.length, 0);
});

test('just after a start, a host that has not reported takes nothing, the main host too', () => {
  const j = job({ dir: '/src/st' });
  const r = place({ hosts: [main({ starting: true, busy: null, cpus: null })], resources: [], jobs: [j] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(j.id), /main has not reported since Argus started/);
  assert.equal(place({ hosts: [main({ busy: null, cpus: null })], resources: [], jobs: [job({ dir: '/src/st2' })] }).grants.length, 1);
});

test('a running job counts the processors it has kept busy, once it has run a minute', () => {
  const T = 1e12, h = { cores: 3, cpus: 10 };
  const r = (o = {}) => ({ slot: true, cores: 3, startedAt: T - 10 * 60e3, cpuSec: 300, ...o });   // 10 min, 300 s: 0.5
  assert.equal(coresNow(r(), h, T), 1);
  assert.equal(coresNow(r({ cpuSec: 1500 }), h, T), 3);              // 2.5 busy: 3
  assert.equal(coresNow(r({ cpuSec: 6000 }), h, T), 3);              // never more than it was given
  assert.equal(coresNow(r({ startedAt: T - 30e3 }), h, T), 3);       // too soon to tell
  assert.equal(coresNow(r({ cpuSec: null }), h, T), 3);
  // three running on a host of 10 at half a processor each: a fourth of 3 goes, where it waited
  const run = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/b${i}`, startedAt: T - 10 * 60e3, cpuSec: 300 }));
  const hosts = [main({ slots: 8, cpus: 10, busy: 5 })];
  assert.equal(place({ hosts, resources: [], jobs: [...run, job({ dir: '/src/b9' })], now: T }).grants.length, 1);
  assert.equal(place({ hosts, resources: [], jobs: [...run, job({ dir: '/src/b9' })] }).grants.length, 0);
});

test('a job kept off a host that could not take it goes elsewhere, for a while; sent there by name, it goes', () => {
  const T = 1e12;
  const j = job({ dir: '/src/av', remoteOk: true, avoid: { vm: T + 60e3 } });
  const hosts = [main({ slots: 0 }), host('vm'), host('vm2')];
  assert.deepEqual(place({ hosts, resources: [], jobs: [j], now: T }).grants.map(g => g.host), ['vm2']);
  assert.match(place({ hosts: hosts.slice(0, 2), resources: [], jobs: [j], now: T }).reasons.get(j.id), /vm could not take it lately/);
  assert.deepEqual(place({ hosts, resources: [], jobs: [j], now: T + 120e3 }).grants.map(g => g.host), ['vm']);    // after a while
  assert.deepEqual(place({ hosts, resources: [], jobs: [{ ...j, movedTo: 'vm' }], now: T }).grants.map(g => g.host), ['vm']);
});

test('what a host keeps for its running jobs, as the page shows it', () => {
  const T = 1e12;
  const a = job({ state: 'running', host: 'main', dir: '/src/k1', cap: 3 * GB, mem: 3 * GB, used: 0.5 * GB, startedAt: T - 60e3 });   // asked: all of it, for now
  const b = job({ state: 'running', host: 'main', dir: '/src/k2', cap: 2 * GB, used: 0.25 * GB, peakMem: 0.25 * GB, startedAt: T - 3600e3 });   // an hour: twice its most, 512 MB
  const c = job({ state: 'running', host: 'vm', dir: '/src/k3', cap: 2 * GB, used: 0 });
  const w = job({ dir: '/src/k4' });
  assert.equal(memKept([a, b, c, w], 'main', T), 2.5 * GB + 0.25 * GB);
  assert.equal(memKept([a, b, c, w], 'vm', T), 1 * GB);
});

test('a host whose load is well past its processors takes no new job: it goes elsewhere', () => {
  const run = job({ state: 'running', host: 'main', slotIndex: 0, dir: '/src/r', cores: 2 });
  const a = job({ dir: '/src/a', cores: 2, remoteOk: true });
  const b = job({ dir: '/src/b', cores: 2 });
  const r = place({ hosts: [main({ load: [25.6, 25, 25] }), host('vm', { load: [0, 0, 0] })], resources: [], jobs: [run, a, b] });
  assert.deepEqual(r.grants.map(g => [g.id, g.host]), [[a.id, 'vm']]);
  assert.match(r.reasons.get(b.id), /main has a load of 25\.6 on its 10 processors \(it takes no new job over 10\.0\)/);
  // under its limit, or running nothing of Argus's (so nothing waits for ever), it takes them
  const r2 = place({ hosts: [main({ load: [9.5, 9, 9] })], resources: [], jobs: [run, job({ dir: '/src/c', cores: 2 })] });
  assert.equal(r2.grants.length, 1);
  const r3 = place({ hosts: [main({ load: [40, 40, 40] })], resources: [], jobs: [job({ dir: '/src/d', cores: 2 })] });
  assert.equal(r3.grants.length, 1);
  // loadMax sets the limit
  const r4 = place({ hosts: [main({ load: [12, 12, 12], loadMax: 1.25 })], resources: [], jobs: [run, job({ dir: '/src/e', cores: 2 })] });
  assert.equal(r4.grants.length, 1);
});

test('a job that may not leave the main host says why while another host is idle', () => {
  const run = [0, 1, 2].map(i => job({ state: 'running', host: 'main', slotIndex: i, dir: `/src/r${i}` }));
  const a = job({ dir: '/src/a', here: 'C4_LOCK_REMOTE=0 in its environment' });
  const b = job({ dir: '/src/b' });
  const r = place({ hosts: [main(), host('vm')], resources: [], jobs: [...run, a, b] });
  assert.match(r.reasons.get(a.id), /it stays on main: C4_LOCK_REMOTE=0 in its environment/);
  assert.match(r.reasons.get(b.id), /it stays on main: it was queued without --remote-ok/);
  const r2 = place({ hosts: [main(), host('vm', { state: 'drain' })], resources: [], jobs: [...run, b] });
  assert.doesNotMatch(r2.reasons.get(b.id), /stays on/);
});

// ---- what can never run ----
import { cannotEver, couldUse } from '../server/sched.mjs';
const fit = (hosts, resources = []) => ({ hosts, resources });

test('never: a job pinned to a host that does not share its folder, or is too small for its memory', () => {
  const vm = host('vm', { memTotal: 4 * GB, memReserve: 256 * 2 ** 20 });
  assert.equal(cannotEver(fit([main(), vm]), job({ remoteOk: true, onlyHost: 'vm', dir: '/elsewhere/a' })), 'vm does not share /elsewhere/a');
  assert.equal(cannotEver(fit([main(), vm]), job({ remoteOk: true, onlyHost: 'vm', mem: 6 * GB })), 'vm is too small for its 6 GB of memory');
  assert.equal(cannotEver(fit([main(), vm]), job({ remoteOk: true, onlyHost: 'vm', mem: 3 * GB })), null, '3 GB fits in 4 less 256 MB');
  // memory never reported: not judged on it
  assert.equal(cannotEver(fit([main(), host('vm')]), job({ remoteOk: true, onlyHost: 'vm', mem: 6 * GB })), null);
  assert.equal(cannotEver(fit([main(), vm]), job({ onlyHost: 'vm' })), 'it may not leave the main host');
  assert.equal(cannotEver(fit([main()]), job({ onlyHost: 'gone' })), 'no such host: gone');
});

test('never: tags, projects, a copy worker and resources rule a host out; drained, full or silent ones do not', () => {
  const tagged = host('far', { tags: ['far'] });
  assert.equal(cannotEver(fit([main(), tagged]), job({ remoteOk: true, onlyHost: 'far' })), 'far takes only jobs tagged far');
  assert.equal(cannotEver(fit([main(), tagged]), job({ remoteOk: true, onlyHost: 'far', tags: ['far'] })), null);
  assert.equal(cannotEver(fit([main(), host('p', { projects: ['web'] })]), job({ remoteOk: true, onlyHost: 'p', project: 'db' })), 'p takes only web');
  assert.match(cannotEver(fit([main(), host('c', { copy: true })]), job({ remoteOk: true, onlyHost: 'c' })), /takes only jobs in a git repository under \/src/);
  const res = [{ name: 'browser', host: 'main' }, { name: 'other', host: 'vm' }];
  assert.equal(cannotEver(fit([main(), host('vm')], res), job({ remoteOk: true, onlyHost: 'vm', needs: ['browser'] })), 'it may only run on vm and main');
  assert.equal(cannotEver(fit([main(), host('vm')], res), job({ needs: ['browser', 'other'] })), 'its resources are on different hosts');
  assert.equal(cannotEver(fit([main()], res), job({ needs: ['nope'] })), 'no such resource: nope');
  for (const o of [{ state: 'drain' }, { state: 'pause' }, { fresh: false }, { mountsOk: false }, { busy: 10 }, { slots: 0 }]) {
    assert.equal(cannotEver(fit([main(), host('vm', o)]), job({ remoteOk: true, onlyHost: 'vm' })), null, JSON.stringify(o));
  }
});

test('never: an unpinned job is refused only when no host at all could take it', () => {
  const small = { memTotal: 2 * GB };
  assert.equal(cannotEver(fit([main(small), host('vm')]), job({ remoteOk: true, mem: 4 * GB })), null, 'vm has not said how big it is');
  assert.equal(cannotEver(fit([main(small), host('vm', small)]), job({ remoteOk: true, dir: '/elsewhere/a', mem: 4 * GB })),
    'no host can ever run it: main is too small for its 4 GB of memory; vm does not share /elsewhere/a');
  assert.equal(cannotEver(fit([main(small), host('vm', small)]), job({ mem: 4 * GB })),
    'no host can ever run it: main is too small for its 4 GB of memory; and it may not leave the main host (it was queued without --remote-ok)');
  assert.equal(cannotEver(fit([main(), host('vm')]), job({ dir: '/elsewhere/a' })), null, 'the main host takes it');
  assert.equal(cannotEver(fit([main()]), job({ kind: 'hold', dir: null, needs: [] })), null, 'a hold is never refused here');
});

test('never agrees with the placer: a pinned job it refuses is one place() gives the same reason for', () => {
  const vm = host('vm', { memTotal: 4 * GB, memAvail: 3 * GB });
  for (const o of [{ dir: '/elsewhere/a' }, { mem: 6 * GB }, { tags: [] }]) {
    const hs = [main(), { ...vm, tags: o.tags ? ['far'] : null }];
    const j = job({ remoteOk: true, onlyHost: 'vm', ...o });
    const no = cannotEver(fit(hs), j);
    assert.ok(no, JSON.stringify(o));
    assert.equal(place({ hosts: hs, resources: [], jobs: [j] }).reasons.get(j.id), no);
  }
});

test('couldUse: the hosts a pinned job could take, were it not pinned', () => {
  const hs = [main(), host('vm'), host('other', { shares: ['/other'] }), host('far', { tags: ['far'] })];
  assert.deepEqual(couldUse(fit(hs), job({ remoteOk: true, onlyHost: 'vm' })).map(h => h.name), ['main', 'vm']);
  assert.deepEqual(couldUse(fit(hs), job({ onlyHost: 'vm' })).map(h => h.name), ['main']);
  assert.deepEqual(couldUse(fit(hs, [{ name: 'b', host: 'vm' }]), job({ remoteOk: true, needs: ['b'] })).map(h => h.name), ['vm'], 'its resource ties it');
});

// ---- a host's memory from before a restart; history by host ----
import { pastOn, onHost } from '../server/sched.mjs';

test('a host silent since a restart is judged by the memory it last reported, and says how old that is', () => {
  const vm = host('vm', { fresh: false, memTotal: null, memKnown: 4 * GB, memAge: 2 * 86400 });
  assert.match(cannotEver(fit([main(), vm]), job({ remoteOk: true, onlyHost: 'vm', mem: 6 * GB })),
    /^vm is too small for its 6 GB of memory \(it had 4 GB when it last reported, \S+ ago\)$/);
  // the main host takes jobs without reports: the placer holds back one too big for it all the same
  const m = main({ fresh: false, memTotal: null, memAvail: null, memKnown: 2 * GB, memAge: 600 });
  const j = job({ mem: 4 * GB });
  const r = place({ hosts: [m], resources: [], jobs: [j] });
  assert.equal(r.grants.length, 0);
  assert.match(r.reasons.get(j.id), /main is too small for its 4 GB of memory \(it had 2 GB/);
  // a fresh report is what counts once there is one
  assert.equal(cannotEver(fit([main(), host('vm', { memTotal: 8 * GB, memKnown: 4 * GB })]), job({ remoteOk: true, onlyHost: 'vm', mem: 6 * GB })), null);
});

test('history by host: a host\'s own runs win; else the runs elsewhere, said to be from there', () => {
  const j = job({ typical: 700, usualMem: 2 * GB, usualCores: 4, usualQuiet: 30,
    hostPast: { slow: { typical: 700, usualMem: 2 * GB, usualCores: 4, usualQuiet: 30 }, fast: { typical: 100, usualMem: null, usualCores: 2, usualQuiet: null } } });
  assert.deepEqual([pastOn(j, 'fast').typical, pastOn(j, 'fast').typicalFrom], [100, null]);
  assert.deepEqual([pastOn(j, 'fast').usualMem, pastOn(j, 'fast').usualMemFrom], [2 * GB, ['slow']], 'none there: from elsewhere');
  assert.deepEqual([pastOn(j, 'new').typical, pastOn(j, 'new').typicalFrom], [700, ['slow', 'fast']]);
  assert.deepEqual([pastOn(j, null).typical, pastOn(j, null).typicalFrom], [700, null], 'no host in mind: over all of them');
  assert.equal(onHost(j, 'fast').usualCores, 2);
  assert.equal(onHost(j, 'new').usualCores, 4);
  const old = job({ typical: 50 });   // a record from before hostPast
  assert.deepEqual([pastOn(old, 'vm').typical, pastOn(old, 'vm').typicalFrom], [50, null]);
  // the placer counts a job's processors there by its runs there
  const r = place({ hosts: [main({ cpus: 10 })], resources: [], jobs: [job({ cores: null, usualCores: 6, hostPast: { main: { usualCores: 2 } } })] });
  assert.equal(r.grants[0].cores, 2);
});
