// Short names for command lines, as the page shows a machine's busiest processes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shortCommand } from '../lib/procs.mjs';

test('an interpreter shows its script, past its options and their values', () => {
  assert.equal(shortCommand(['/opt/node/v26/bin/node', '--require', '/p/node_modules/tsx/preflight.cjs', '--import', 'file:///p/loader.mjs', '/p/tools/ab-run.mjs', 'probe-1', '--seed', '103']),
    'node ab-run.mjs probe-1 --seed 103');
  assert.equal(shortCommand(['/usr/bin/node', '--test-concurrency=2', '--enable-source-maps', '/src/test/desktop.test.mjs']), 'node desktop.test.mjs');
  assert.equal(shortCommand(['python3', '-u', '/x/build.py', 'all']), 'python3 build.py all');
  assert.equal(shortCommand(['/bin/sh', '-c', 'make test-c4pc']), 'sh make test-c4pc');
  assert.equal(shortCommand(['java', '-Xmx2g', '-jar', '/opt/app/server.jar']), 'java server.jar');
});

test('anything else shows its own name and arguments, paths cut short', () => {
  assert.equal(shortCommand(['/usr/bin/make', '-C', '/home/me/src/c4', 'test-libjs']), 'make -C c4 test-libjs');
  assert.equal(shortCommand(['/home/me/src/c4/c4pc-host', '-hz', '200', '/tmp/disk.img']), 'c4pc-host -hz 200 disk.img');
  assert.equal(shortCommand(['sshfs', '-o', 'IdentityFile=/home/me/.ssh/id_fs,BatchMode=yes', 'me@builder:/home/me/src', '/home/me/src']),
    'sshfs -o IdentityFile=id_fs,BatchMode=yes src src');
  assert.equal(shortCommand(['curl', 'https://example.org/a/b']), 'curl https://example.org/a/b');
  assert.equal(shortCommand([]), '');
});

test('a long one ends in an ellipsis within the limit', () => {
  const s = shortCommand(['qemu-system-x86_64', ...Array.from({ length: 30 }, (_, i) => `-device${i}`)], 40);
  assert.ok(s.length <= 41 && s.endsWith('…'), s);
});
