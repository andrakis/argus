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
