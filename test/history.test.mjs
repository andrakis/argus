// A job's history: found by what the job is, and what its past runs say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jobKey, keyOf } from '../server/jobkey.mjs';
import { pastOf } from '../server/coord.mjs';
import { jobStats } from '../lib/agent.mjs';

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
  assert.deepEqual(pastOf([]), { typical: null, usualMem: null, usualCores: null });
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

test("the agent reads each job's scope: memory less its page cache, and its processor time", () => {
  const slice = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-slice-'));
  try {
    const scope = (name, files) => {
      fs.mkdirSync(path.join(slice, name));
      for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(slice, name, f), v);
    };
    scope('argus-job-j7-123.scope', { 'memory.current': '500000000\n', 'memory.stat': 'anon 1\nactive_file 100000000\ninactive_file 50000000\n', 'cpu.stat': 'usage_usec 2500000\nuser_usec 2000000\n' });
    scope('argus-job-j8-9.scope', { 'memory.current': '1000\n', 'memory.stat': 'anon 1000\n' });     // no cpu.stat
    scope('other.scope', { 'memory.current': '5\n', 'memory.stat': '' });
    assert.deepEqual(jobStats(slice), { j7: { mem: 350000000, cpu: 2.5 }, j8: { mem: 1000, cpu: null } });
    assert.deepEqual(jobStats(path.join(slice, 'none')), {});
  } finally { fs.rmSync(slice, { recursive: true, force: true }); }
});
