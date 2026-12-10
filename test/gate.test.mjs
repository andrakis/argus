// argus-ssh-gate: what a copy worker's key may do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let H;
before(() => {
  H = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-gate-'));
  fs.mkdirSync(path.join(H, 'opt', 'argus', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(H, 'bin'));
  fs.writeFileSync(path.join(H, 'opt', 'argus', 'bin', 'argus-remote-run'), '#!/bin/sh\necho "runner $*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(H, 'bin', 'rsync'), '#!/bin/sh\necho "rsync $*"\n', { mode: 0o755 });
});
after(() => fs.rmSync(H, { recursive: true, force: true }));

const gate = cmd => spawnSync('sh', [path.join(ROOT, 'bin', 'argus-ssh-gate')], {
  env: { HOME: H, PATH: `${path.join(H, 'bin')}:${process.env.PATH}`, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8',
});
const refused = (cmd, why) => { const r = gate(cmd); assert.equal(r.status, 126, `${cmd}: ${r.stdout}${r.stderr}`); if (why) assert.match(r.stderr, why); };

test('rsync may receive into the copy folder, and nothing else', () => {
  const r = gate('rsync --server -rlptze.iLsfxCIvu --delete-missing-args --from0 --mkpath . argus-jobs/src/game/');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^rsync --server .* argus-jobs\/src\/game\/$/m);
  refused('rsync --server --sender -logDtpre.iLsfxC . argus-jobs/src/', /sending files back/);
  refused('rsync --server -rlptz . /etc/', /outside argus-jobs/);
  refused('rsync --server -rlptz . .ssh/', /outside/);
  refused('rsync --server -rlptz . argus-jobs/../.ssh/');
  refused('rsync --server -rlptz . argus-jobs/x/;sh', /shell characters/);
  refused('rsync --server -rlptz . argus-jobs/*/', /wildcards/);
});

test('a job goes to the runner; other commands do not run', () => {
  const r = gate("exec $HOME/opt/argus/bin/argus-remote-run 'j1' 0 0 'argus-jobs/src' 0 'make' 'test'");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'runner j1 0 0 argus-jobs/src 0 make test\n');
  refused('', /no shells/);
  refused('bash');
  refused('cat .ssh/authorized_keys');
  refused('exec /bin/sh -c id');
  // a job's script may span lines; it still goes only to the runner
  const multi = gate("exec $HOME/opt/argus/bin/argus-remote-run 'j2' 0 0 'argus-jobs/src' 0 'sh' '-c' 'echo a\necho b'");
  assert.equal(multi.status, 0, multi.stderr);
  assert.match(multi.stdout, /^runner j2 0 0 argus-jobs\/src 0 sh -c echo a\necho b\n$/);
  refused('rsync --server -rlptz . argus-jobs/x/\nid', /more than one line/);
  refused('p=$(cat /tmp/argus-run/j7.pgid 2>/dev/null) && kill -STOP -- -$p\nid', /more than one line/);
});

test('stop, continue and list a job, by its id only', () => {
  for (const c of ['kill -STOP -- -$p', 'kill -CONT -- -$p']) {
    const r = gate(`p=$(cat /tmp/argus-run/j7.pgid 2>/dev/null) && ${c}`);
    assert.notEqual(r.status, 126, r.stderr);
  }
  refused('p=$(cat /tmp/argus-run/j7.pgid 2>/dev/null) && rm -rf ~', /unknown job command/);
  refused('p=$(cat /tmp/argus-run/../x.pgid 2>/dev/null) && kill -STOP -- -$p', /bad job id/);
});
