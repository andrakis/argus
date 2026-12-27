// Every store keeps the same record and answers the same questions.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KINDS, makeStore } from './stores.mjs';
import { storeSpec, openStore } from '../server/stores/index.mjs';
import { openJson } from '../server/stores/json.mjs';
import { keyOf } from '../server/jobkey.mjs';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MIN = 60000, DAY = 86400e3;

function job(n, over = {}) {
  return {
    id: `j${n}`, seq: n, kind: 'run', project: 'p', label: null, dir: '/src/p', argv: ['make', 'test'], needs: ['gpu'],
    client: { host: 'builder' }, state: 'waiting', host: null, slotIndex: null, movedTo: null, reason: null, rc: null, note: null,
    createdAt: T0 + n * MIN, grantedAt: null, startedAt: null, endedAt: null,
    cores: 3, slot: true, remoteOk: true, onlyHost: null, folderLock: true, heavy: ['network'], limit: 100, report: 50, expiresAt: null,
    ...over,
  };
}

for (const kind of KINDS) {
  describe(`the ${kind} store`, () => {
    let dir, s;
    before(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), `argus-store-${kind}-`)); s = await makeStore(kind, dir); });
    after(async () => { await s.idle(); await s.dropTestData?.(); await s.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    test('an empty store loads as nothing', async () => {
      assert.deepEqual(await s.load(), { jobs: [], recent: [], hosts: [], hostMem: [], events: [], seq: 0 });
      assert.equal(s.pending, 0);
      assert.equal(s.error, null);
    });

    test('jobs come back as they were saved: the live by seq, the ended newest first', async () => {
      s.saveJob(job(1));
      s.saveJob(job(2, { state: 'running', host: 'vm', slotIndex: 1, grantedAt: T0 + 3 * MIN, startedAt: T0 + 3 * MIN, pid: 42 }));
      s.saveJob(job(3, { state: 'done', rc: 0, startedAt: T0, endedAt: T0 + 10 * MIN }));
      s.saveJob(job(4, { state: 'cancelled', endedAt: T0 + 20 * MIN, cancelledBy: 'me' }));
      s.saveJob(job(1, { state: 'granted', host: 'builder', slotIndex: 0, grantedAt: T0 + 5 * MIN, reason: null }));   // an update
      await s.idle();
      const l = await s.load();
      assert.deepEqual(l.jobs.map(j => [j.id, j.state, j.host, j.slotIndex]), [['j1', 'granted', 'builder', 0], ['j2', 'running', 'vm', 1]]);
      assert.deepEqual(l.recent.map(j => j.id), ['j4', 'j3']);
      assert.equal(l.seq, 4);
      const j2 = l.jobs[1];
      assert.deepEqual(j2.argv, ['make', 'test']);
      assert.deepEqual(j2.needs, ['gpu']);
      assert.deepEqual(j2.heavy, ['network']);
      assert.deepEqual(j2.client, { host: 'builder' });
      assert.equal(j2.pid, 42);
      assert.equal(j2.startedAt, T0 + 3 * MIN);
      assert.equal(l.recent[0].cancelledBy, 'me');
    });

    test('events: the last 200, oldest first', async () => {
      for (let i = 0; i < 205; i++) s.event({ at: T0 + i, kind: 'note', jobId: i % 2 ? 'j1' : null, host: null, text: `e${i}` });
      await s.idle();
      const ev = (await s.load()).events;
      assert.equal(ev.length, 200);
      assert.equal(ev[0].text, 'e5');
      assert.equal(ev[199].text, 'e204');
      assert.equal(ev[199].at, T0 + 204);
    });

    test('host states, the latest each', async () => {
      s.setHostState('vm', 'drain', 'me', T0);
      s.setHostState('vm', 'pause', 'me', T0 + 1);
      s.setHostState('builder', 'active', null, T0);
      await s.idle();
      const h = Object.fromEntries((await s.load()).hosts.map(x => [x.name, x.state]));
      assert.deepEqual(h, { vm: 'pause', builder: 'active' });
    });

    test('host memory: the latest report of each host\'s size, and when', async () => {
      s.setHostMem('vm', 4 * 2 ** 30, T0);
      s.setHostMem('vm', 6 * 2 ** 30, T0 + DAY);
      s.setHostMem('builder', 16 * 2 ** 30, T0);
      await s.idle();
      const m = Object.fromEntries((await s.load()).hostMem.map(x => [x.name, [x.total, x.at]]));
      assert.deepEqual(m, { vm: [6 * 2 ** 30, T0 + DAY], builder: [16 * 2 ** 30, T0] });
      assert.deepEqual((await s.load()).hosts.map(x => x.name).sort(), ['builder', 'vm'], 'host states are their own');
    });

    test('runs: the ended runs of one job, found by what it is, newest first, with what they used', async () => {
      const runs = [5, 50, 7].map((m, i) => job(100 + i, {
        state: 'done', rc: 0, argv: ['make', '-s', '-j4', 'all'], startedAt: T0 + i * DAY, endedAt: T0 + i * DAY + m * MIN,
        peakMem: (i + 1) * 1e8, cpuSec: 30 + i,
      }));
      runs.push(job(110, { state: 'done', rc: 2, argv: ['make', '-o', 'x', 'all'], startedAt: T0 + 5 * DAY, endedAt: T0 + 5 * DAY + MIN }));
      runs.push(job(111, { state: 'cancelled', argv: ['make', 'all'], endedAt: T0 + 6 * DAY }));   // did not end by itself
      runs.push(job(112, { state: 'running', argv: ['make', 'all'], startedAt: T0 + 7 * DAY }));
      for (const r of runs) s.saveJob(r);
      await s.idle();
      const all = keyOf(['make', 'all']);
      const got = await s.runs('p', all, 10);
      assert.deepEqual(got.map(r => r.id), ['j110', 'j102', 'j101', 'j100']);
      assert.equal(got[1].peakMem, 3e8);
      assert.equal(got[1].cpuSec, 32);
      assert.equal(got[1].endedAt - got[1].startedAt, 7 * MIN);
      assert.deepEqual((await s.runs('p', all, 2)).map(r => r.id), ['j110', 'j102']);
      assert.deepEqual(await s.runs('p', keyOf(['make', 'none'])), []);
      assert.deepEqual(await s.runs('q', all), []);
    });

    test('runs: older records without a key get theirs when the store opens', async () => {
      // as a record from before keys was saved: the key forgotten, as each store keeps it
      if (kind === 'sqlite') s.run('update jobs set job_key = null');
      else if (kind === 'postgres' || kind === 'mysql') await s.q('update jobs set job_key = null');
      else if (kind === 'json') for (const r of s.jobs.values()) delete r.key;
      else if (kind === 'redis') {
        const keys = await s.cmd('KEYS', s.k('hist', '*'));
        await s.cmd('DEL', s.k('histv'), ...keys);
      }
      if (kind !== 'json') assert.deepEqual(await s.runs('p', keyOf(['make', 'all'])), []);
      await s.init();
      assert.deepEqual((await s.runs('p', keyOf(['make', 'all']))).map(r => r.id), ['j110', 'j102', 'j101', 'j100']);
    });

    test('tokens: found by hash, listed, used, revoked', async () => {
      await s.addToken('agent', 'h1', T0);
      await s.addToken('agent', 'h2', T0 + 1);
      await s.addToken('laptop', 'h3', T0 + 2);
      assert.deepEqual(await s.findToken('h3'), { name: 'laptop' });
      assert.equal(await s.findToken('nope'), null);
      s.touchToken('h3', T0 + 99);
      await s.idle();
      const list = await s.listTokens();
      assert.deepEqual(list.map(t => t.name), ['agent', 'agent', 'laptop']);
      assert.equal(list[2].lastUsed, T0 + 99);
      assert.equal(list[0].lastUsed, null);
      assert.equal(await s.revokeTokens('agent'), 2);
      assert.equal(await s.findToken('h1'), null);
      assert.equal(await s.revokeTokens('agent'), 0);
    });

    test('sessions last until they expire or log out', async () => {
      await s.addSession('s1', T0 + DAY, T0);
      assert.equal(await s.findSession('s1', T0 + 1), T0 + DAY);
      assert.equal(await s.findSession('s1', T0 + DAY + 1), null);
      await s.deleteSession('s1');
      assert.equal(await s.findSession('s1', T0 + 1), null);
    });

    test('a login link works once, before it expires', async () => {
      await s.addLoginLink('l1', T0 + 15 * MIN);
      await s.addLoginLink('l2', T0 + 15 * MIN);
      assert.equal(await s.useLoginLink('l1', T0 + 20 * MIN), false, 'expired');
      assert.equal(await s.useLoginLink('l2', T0 + MIN), true);
      assert.equal(await s.useLoginLink('l2', T0 + 2 * MIN), false, 'used');
      assert.equal(await s.useLoginLink('nope', T0), false);
    });

    test('samples keep one per host and moment; prune drops the old', async () => {
      s.sample({ host: 'vm', at: T0, cpus: 4, busy: 1, argus: 1, load1: 0.5, memTotal: 8, memAvail: 4 });
      s.sample({ host: 'vm', at: T0, cpus: 4, busy: 2, argus: 1, load1: 0.5, memTotal: 8, memAvail: 4 });
      await s.idle();
      assert.equal(s.error, null);
      s.prune(30, T0 + 400 * DAY);    // everything above is older than that
      await s.idle();
      assert.equal(s.error, null);
      const l = await s.load();
      assert.equal(l.events.length, 0);
      assert.equal(await s.findSession('s1', T0), null);
      assert.ok(l.recent.length > 0, 'ended jobs are kept');
    });

    test('a second opening of the same store sees what the first wrote', async () => {
      if (kind === 'postgres') return;    // PGlite in memory: one process only
      const again = await makeStore(kind, dir);
      await again.addToken('later', 'h9', T0);
      assert.deepEqual(await s.findToken('h9'), { name: 'later' });
      s.saveJob(job(300));
      await s.idle();
      assert.ok((await again.load()).jobs.some(j => j.id === 'j300'));
      await again.close();
    });
  });
}

test('the store from the settings: ARGUS_STORE, then the old Postgres settings, then SQLite', () => {
  assert.equal(storeSpec({ ARGUS_STORE: 'json:/x/a.jsonl', PGHOST: '/run' }), 'json:/x/a.jsonl');
  assert.equal(storeSpec({ ARGUS_DATABASE_URL: 'postgres://u@h/db' }), 'postgres://u@h/db');
  assert.equal(storeSpec({ PGHOST: '/var/run/postgresql', PGDATABASE: 'argus' }), 'postgres:');
  assert.equal(storeSpec({ XDG_STATE_HOME: '/st' }), 'sqlite:/st/argus/argus.db');
});

test('a store that is not one says so', async () => {
  await assert.rejects(openStore('nonsense'), /KIND:WHERE/);
  await assert.rejects(openStore('cassandra://x'), /no store called/);
});

test('the JSON file survives a torn last line, and compacts to what matters', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-json-'));
  const file = path.join(dir, 'a.jsonl');
  const s = await openJson(file);
  await s.init();
  for (let i = 1; i <= 3; i++) s.saveJob(job(i, { state: i === 3 ? 'done' : 'waiting', endedAt: i === 3 ? T0 : null }));
  s.saveJob(job(1, { state: 'running', host: 'vm' }));
  await s.idle();
  fs.appendFileSync(file, '{"t":"job","v":{"id":"j9"');    // a crash mid-write
  const t = await openJson(file);
  await t.init();
  const l = await t.load();
  assert.deepEqual(l.jobs.map(j => [j.id, j.state]), [['j1', 'running'], ['j2', 'waiting']]);
  t.locked(() => t.compactLocked());
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3, 'one line per job');
  const u = await openJson(file);
  await u.init();
  assert.deepEqual((await u.load()).jobs.map(j => j.id), ['j1', 'j2']);
  fs.rmSync(dir, { recursive: true, force: true });
});
