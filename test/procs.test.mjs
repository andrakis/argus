// Short names for command lines, as the page shows a machine's busiest processes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { shortCommand, topProcesses } from '../lib/procs.mjs';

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

test('a script whose work is short programs is seen busy, with what its children used', { skip: process.platform !== 'linux' }, async () => {
  // each child spins for about 0.1 s and ends, far too short to be seen alone
  const sh = spawn('sh', ['-c', 'while :; do node -e "const t = Date.now(); while (Date.now() - t < 100);"; done'], { stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 500));
    const top = await topProcesses(1500, 50, 0);
    const me = top.find(p => p.pid === sh.pid);
    assert.ok(me, 'the script is in the list');
    assert.ok(me.cpu >= 0.3, `the script is credited with its children's CPU (${me.cpu})`);
    assert.ok(me.cpu <= 1.3, `but no more than one processor's worth (${me.cpu})`);
  } finally { sh.kill('SIGKILL'); }
});

test('a long child and its own child ending together are not counted twice', { skip: process.platform !== 'linux' }, async () => {
  // a child that spins 0.8 s, then starts a grandchild that spins 0.8 s; the two
  // end together inside the window, after both were seen at its start
  const spin = 'const t = Date.now(); while (Date.now() - t < 800);';
  const sh = spawn('sh', ['-c', `sleep 0.2; sh -c 'node -e "${spin}" & node -e "${spin}"; wait'; sleep 5`], { stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 700));
    const top = await topProcesses(1500, 50, 0);
    const me = top.find(p => p.pid === sh.pid);
    const cpu = me ? me.cpu : 0;
    // the two spinners had used about 0.45 s each when the window opened; what
    // is left of both is about 0.7 s, so at most 0.7 / 1.5 of a processor
    assert.ok(cpu <= 0.75, `not credited with what was counted before the window (${cpu})`);
  } finally { sh.kill('SIGKILL'); }
});

test('a process\'s storage I/O: read_bytes and write_bytes, with its start time', async () => {
  const { procIo, stat } = await import('../lib/procs.mjs');
  const io = procIo(process.pid);
  assert.ok(io, '/proc/self/io can be read');
  assert.equal(io.start, stat(process.pid).start);
  assert.ok(Number.isFinite(io.disk) && io.disk >= 0);
  assert.equal(procIo(2 ** 22 + 7), null, 'no such process');
});

test('ss -tinpH: each connection\'s bytes and the processes that have it', async () => {
  const { tcpConns, sampleNet } = await import('../lib/agent.mjs');
  const text = [
    'ESTAB 0 0 127.0.0.1:41000 127.0.0.1:8080 users:(("qemu-system-x86",pid=4242,fd=12))',
    '\t cubic wscale:7,7 rto:204 bytes_sent:5000 bytes_acked:4000 bytes_received:250000 segs_out:10',
    'ESTAB 0 0 10.0.0.2:22 10.0.0.9:51000',
    '\t cubic bytes_acked:99 bytes_received:99',
    'ESTAB 0 0 127.0.0.1:41002 127.0.0.1:9000 users:(("curl",pid=5151,fd=3),("sh",pid=5150,fd=3))',
    '\t cubic bytes_sent:10 bytes_received:20',
  ].join('\n');
  assert.deepEqual(tcpConns(text), [
    { local: '127.0.0.1:41000', peer: '127.0.0.1:8080', pids: [4242], bytes: 254000 },
    { local: '127.0.0.1:41002', peer: '127.0.0.1:9000', pids: [5151, 5150], bytes: 30 },
  ]);
  // counted up across reports; a job's connections first seen in its first report are not news
  const peaks = new Map([['j1', { seen: new Set([4242]), net: 0 }], ['j2', { seen: new Set([5150, 5151]), net: 0 }]]);
  const seen = new Map();
  await sampleNet(peaks, seen, async () => text);
  assert.equal(peaks.get('j1').net, 0);
  await sampleNet(peaks, seen, async () => text.replace('bytes_received:250000', 'bytes_received:1250000'));
  assert.equal(peaks.get('j1').net, 1000000);
  assert.equal(peaks.get('j2').net, 0);
  // a new connection of a known job counts in full
  await sampleNet(peaks, seen, async () => text + '\nESTAB 0 0 127.0.0.1:41003 1.2.3.4:443 users:(("curl",pid=5151,fd=4))\n\t bytes_acked:7 bytes_received:3000');
  assert.equal(peaks.get('j2').net, 3007);
});
