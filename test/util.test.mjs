// Small helpers: the home folder when HOME is not the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickHome } from '../lib/util.mjs';

const has = (...dirs) => (p) => dirs.includes(p);

test('HOME is used when its config is there', () => {
  assert.equal(pickHome('/h/a', '/h/b', has('/h/a/.config/argus', '/h/b/.config/argus')), '/h/a');
});

test('the password file\'s home is used when HOME has no config and it has', () => {
  assert.equal(pickHome('/nonexistent', '/h/b', has('/h/b/.config/argus')), '/h/b');
});

test('HOME stays when neither has a config, or there is no password entry', () => {
  assert.equal(pickHome('/nonexistent', '/h/b', has()), '/nonexistent');
  assert.equal(pickHome('/nonexistent', null, has('/h/b/.config/argus')), '/nonexistent');
});

test('fitMake: a make\'s -j lowered to its processors, nothing else changed', async () => {
  const { fitMake } = await import('../lib/util.mjs');
  const f = (argv, n) => fitMake(argv, n);
  assert.deepEqual(f(['make', '-j4', 'c4pc.iso'], 2), { argv: ['make', '-j2', 'c4pc.iso'], from: '-j4' });
  assert.deepEqual(f(['make', '-O', '-j', '3', '-k', 'a'], 2).argv, ['make', '-O', '-j2', '-k', 'a']);
  assert.deepEqual(f(['make', '-j', 'all'], 3), { argv: ['make', '-j3', 'all'], from: '-j' });
  assert.deepEqual(f(['make', '--jobs=8', 'x'], 3).argv, ['make', '-j3', 'x']);
  assert.deepEqual(f(['timeout', '600', 'make', '-j4', 'x'], 2).argv, ['timeout', '600', 'make', '-j2', 'x']);
  assert.equal(f(['make', '-j2', 'x'], 3).from, null);           // below its processors: as it is
  assert.equal(f(['make', 'x'], 3).from, null);                  // serial: as it is
  assert.equal(f(['bash', 'gate.sh', '-j4'], 2).from, null);     // not a make
  assert.equal(f(['make', '-j4', 'x'], 0).from, null);           // all processors
  const b = f(['bash', '-c', 'source ~/.nvm/nvm.sh >/dev/null && make -j4 -k all'], 2);
  assert.deepEqual(b, { argv: ['bash', '-c', 'source ~/.nvm/nvm.sh >/dev/null && make -j2 -k all'], from: '-j4' });
  assert.equal(f(['sh', '-c', 'make -j 6 a; echo -j9'], 3).argv[2], 'make -j3 a; echo -j9');
});
