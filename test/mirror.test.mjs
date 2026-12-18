// A mirror worker's copies: both ends here, the far one as a command of its own
// (without the private mount, which e2e.test.mjs tries where the machine allows it).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan, same, merge, sendTree, fetchTree, skipList, skipped } from '../lib/mirror.mjs';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-mirror-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
function pair() {
  const d = path.join(TMP, `p${++n}`), top = path.join(d, 'it\'s top'), copy = path.join(d, 'far', 'copy');
  fs.mkdirSync(top, { recursive: true }); fs.mkdirSync(copy, { recursive: true });
  const cmd = path.join(d, 'cmd');
  fs.writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'lib', 'mirror.mjs')}" "$1" "${copy}" "$2"\n`, { mode: 0o755 });
  const o = { ssh: ['sh', '-c'], cmd, top };
  return { top, tree: path.join(copy, 'tree'), copy, send: x => sendTree({ ...o, ...x }), fetch: sent => fetchTree({ ...o, sent }),
    w: (p, s, at = top) => { fs.mkdirSync(path.dirname(path.join(at, p)), { recursive: true }); fs.writeFileSync(path.join(at, p), s); },
    r: (p, at = top) => fs.readFileSync(path.join(at, p), 'utf8') };
}
const alike = (a, b) => { const x = scan(a), y = scan(b); assert.deepEqual([...x.keys()].sort(), [...y.keys()].sort()); for (const [p, e] of x) assert.ok(same(e, y.get(p)), p); };

test('the copy is made like the folder, build products and all; then only what differs goes', async () => {
  const p = pair();
  p.w('a.c', 'int a;\n'); p.w('build/a.o', Buffer.alloc(300000, 7)); p.w('build/run.sh', '#!/bin/sh\n'); fs.chmodSync(path.join(p.top, 'build/run.sh'), 0o755);
  p.w('-odd name\n é', 'x'); fs.writeFileSync(Buffer.concat([Buffer.from(p.top + '/'), Buffer.from([0xff, 0xfe])]), 'not utf-8');
  fs.symlinkSync('/nowhere/a', path.join(p.top, 'build/link')); fs.mkdirSync(path.join(p.top, 'empty')); p.w('.git/config', 'the repository');
  p.w('ro/f', 'r'); fs.chmodSync(path.join(p.top, 'ro/f'), 0o444);
  fs.utimesSync(path.join(p.top, 'a.c'), 1700000000.123456, 1700000000.123456);
  const r = await p.send();
  assert.equal(r.no, undefined);
  assert.deepEqual(r.wrong, []);
  alike(p.top, p.tree);
  assert.ok(!fs.existsSync(path.join(p.tree, '.git')), 'the repository is not copied');
  // an edit, a deletion, a file that becomes a folder; and a stray file there
  p.w('a.c', 'int ab;\n'); fs.rmSync(path.join(p.top, 'build/a.o')); fs.rmSync(path.join(p.top, 'build/run.sh')); p.w('build/run.sh/in', 'now a folder');
  p.w('stray/x', 's', p.tree);
  const r2 = await p.send(); assert.equal(r2.no, undefined);
  alike(p.top, p.tree);
  assert.equal(r2.files, 3, 'a.c, run.sh and run.sh/in');
  assert.equal((await p.send()).files, 0);
});

test('what the job changed comes back, and nothing else is touched', async () => {
  const p = pair();
  p.w('src/a.c', 'a'); p.w('src/b.c', 'b'); p.w('out/old.o', 'old'); p.w('out/same', '12345'); p.w('gone/x', 'x');
  const { sent } = await p.send();
  const ino = fs.statSync(path.join(p.top, 'src/a.c')).ino;
  p.w('out/new.o', 'new', p.tree); p.w('out/deep/er/f', 'f', p.tree); p.w('out/old.o', 'rebuilt', p.tree); fs.rmSync(path.join(p.tree, 'gone'), { recursive: true });
  fs.symlinkSync('new.o', path.join(p.tree, 'out/cur')); fs.chmodSync(path.join(p.tree, 'src/b.c'), 0o755);
  const t = fs.statSync(path.join(p.tree, 'out/same'));
  fs.writeFileSync(path.join(p.tree, 'out/same'), '54321'); fs.utimesSync(path.join(p.tree, 'out/same'), t.atime, t.mtime);
  fs.utimesSync(path.join(p.tree, 'out/new.o'), 1700000000.5, 1700000000.5);
  const r = await p.fetch(sent);
  assert.deepEqual(r.kept, []);
  assert.equal(p.r('out/new.o'), 'new'); assert.equal(p.r('out/old.o'), 'rebuilt'); assert.equal(p.r('out/deep/er/f'), 'f');
  assert.equal(fs.statSync(path.join(p.top, 'out/new.o')).mtimeMs, 1700000000500, 'with its time, for make');
  assert.equal(p.r('out/same'), '54321', 'a rewrite with the old size and time is a change');
  assert.equal(fs.readlinkSync(path.join(p.top, 'out/cur')), 'new.o');
  assert.equal(fs.statSync(path.join(p.top, 'src/b.c')).mode & 0o777, 0o755);
  assert.ok(!fs.existsSync(path.join(p.top, 'gone')));
  assert.equal(fs.statSync(path.join(p.top, 'src/a.c')).ino, ino);
  assert.ok(!fs.readdirSync(p.top).some(x => x.startsWith('.argus-sync-')));
  const again = await p.send(); assert.equal(again.no, undefined);
  assert.equal(again.files, 0, "both ends are alike again");
});

test('a file changed here while the job ran is kept as it is here', async () => {
  const p = pair();
  p.w('edited', '1'); p.w('removed', '1'); p.w('job', '1'); p.w('del', '1');
  const { sent } = await p.send();
  p.w('edited', 'mine'); fs.rmSync(path.join(p.top, 'removed')); p.w('del', 'mine too'); p.w('both', 'mine');
  p.w('edited', 'its', p.tree); p.w('removed', 'its', p.tree); p.w('job', 'its', p.tree); fs.rmSync(path.join(p.tree, 'del')); p.w('both', 'its own', p.tree);
  const r = await p.fetch(sent);
  assert.deepEqual(r.kept.sort(), ['both', 'del', 'edited', 'removed']);
  assert.equal(p.r('edited'), 'mine'); assert.equal(p.r('del'), 'mine too'); assert.equal(p.r('both'), 'mine'); assert.equal(p.r('job'), 'its');
  assert.ok(!fs.existsSync(path.join(p.top, 'removed')));
});

test('a file linked from another folder is replaced, not written through', async () => {
  const p = pair();
  p.w('img', 'shared');
  const other = path.join(TMP, 'other-img');
  fs.linkSync(path.join(p.top, 'img'), other);
  const { sent } = await p.send();
  fs.writeFileSync(path.join(p.tree, 'img'), 'written in place');
  await p.fetch(sent);
  assert.equal(p.r('img'), 'written in place');
  assert.equal(fs.readFileSync(other, 'utf8'), 'shared');
});

test('when nothing comes back, nothing here has changed, and it says so', async () => {
  const p = pair();
  p.w('a', '1');
  const { sent } = await p.send();
  p.w('a', '2', p.tree); p.w('big', crypto.randomBytes(3e6), p.tree);
  // a link that dies in the middle of the archive
  const cut = path.join(TMP, 'cut');
  fs.writeFileSync(cut, `#!/bin/sh\n"${process.execPath}" "${path.join(ROOT, 'lib', 'mirror.mjs')}" "$1" "${p.copy}" "$2" | "${process.execPath}" -e "let n = 0; process.stdin.on('data', d => { n += d.length; process.stdout.write(d, () => { if (n > 100000) process.exit(); }); })"\n`, { mode: 0o755 });
  await assert.rejects(fetchTree({ ssh: ['sh', '-c'], cmd: cut, top: p.top, sent }));
  assert.equal(p.r('a'), '1');
  assert.deepEqual(fs.readdirSync(p.top), ['a']);
  fs.rmSync(path.join(p.copy, 'base.json'));
  await assert.rejects(p.fetch(sent), /its copy is gone/);
});

test('a worker without room says so; the longest unused copies make way, never one in use', async () => {
  const p = pair();
  p.w('a', 'a');
  const r = await p.send({ keepFree: 2 ** 60 });
  assert.match(r.no, /no room/);
  const far = path.dirname(p.copy);
  const old = (name, top, hours) => { const c = path.join(far, name); fs.mkdirSync(path.join(c, 'tree'), { recursive: true }); fs.writeFileSync(path.join(c, 'top'), top + '\n'); fs.writeFileSync(path.join(c, 'tree/f'), 'x'); const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(path.join(c, 'top'), t, t); return c; };
  const gone = old('gone', '/no/such/folder', 1), kept = old('kept', TMP, 2);
  await p.send();
  assert.ok(!fs.existsSync(gone), 'the copy of a folder that is no more');
  assert.ok(fs.existsSync(kept), 'there is room: it stays');
  await p.send({ keepFree: 2 ** 60 });
  assert.ok(!fs.existsSync(kept));
  assert.ok(fs.existsSync(p.copy));
});

test('merge: a folder goes only when it is left empty, and an equal file is not fetched', () => {
  const f = (m, s = 1) => ({ t: 'f', s, m, p: 0o644, l: '' });
  const sent = new Map([['a', f('1')], ['b', f('1')]]);
  const now = new Map([['a', f('2')], ['b', f('1')]]);
  const r = merge({ sent, changed: new Map([['a', f('2')], ['b', f('3')]]), deleted: [], now: p => now.get(p) || null });
  assert.deepEqual(r, { take: ['b'], drop: [], kept: [] });
});

test('the copies keep within maxCache: the longest unused make way, never a recent one, nor a job\'s own clone', async () => {
  const p = pair();
  p.w('a', 'a');
  const far = path.dirname(p.copy);
  const old = (name, hours, bytes) => {
    const c = path.join(far, name);
    fs.mkdirSync(path.join(c, 'tree'), { recursive: true });
    fs.writeFileSync(path.join(c, 'top'), TMP + '\n');
    fs.writeFileSync(path.join(c, 'tree/f'), Buffer.alloc(bytes, 1));
    const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(path.join(c, 'top'), t, t);
    return c;
  };
  const MB = 2 ** 20;
  const oldest = old('oldest', 5, 3 * MB), older = old('older', 3, 3 * MB), recent = old('recent', 0.05, 3 * MB), clone = old('x-j12', 9, 3 * MB);
  // room for the new copy and one more besides the recent one: the oldest goes
  assert.equal((await p.send({ maxCache: 7 * MB })).no, undefined);
  assert.ok(!fs.existsSync(oldest));
  assert.ok(fs.existsSync(older) && fs.existsSync(recent) && fs.existsSync(clone));
  // too small even then: it says so, and the recent copy and the clone stay
  p.w('b', Buffer.alloc(2 * MB, 2));
  const r = await p.send({ maxCache: MB });
  assert.match(r.no, /no room for a copy .*the copies within 0 GB/);
  assert.ok(!fs.existsSync(older), 'the older one went trying');
  assert.ok(fs.existsSync(recent) && fs.existsSync(clone));
});

// a filesystem here that makes reflinks (btrfs, XFS)? Else a clone is refused.
const reflinks = (() => {
  const a = path.join(TMP, 'reflink-a'), b = path.join(TMP, 'reflink-b');
  fs.writeFileSync(a, 'x');
  const ok = spawnSync('cp', ['--reflink=always', a, b]).status === 0;
  fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true });
  return ok;
})();

test('a job of its own: the usual copy is made like the folder, then cloned for it; what the clone changes comes back', async () => {
  const p = pair();
  const clone = `${p.copy}-j7`;
  const cmdClone = path.join(path.dirname(p.copy), '..', 'cmd-clone');
  fs.writeFileSync(cmdClone, `#!/bin/sh\nif [ "$1" = take ]; then exec "${process.execPath}" "${path.join(ROOT, 'lib', 'mirror.mjs')}" take "${p.copy}" "$2" "${clone}"; fi\nexec "${process.execPath}" "${path.join(ROOT, 'lib', 'mirror.mjs')}" "$1" "${clone}" "$2"\n`, { mode: 0o755 });
  const o = { ssh: ['sh', '-c'], cmd: cmdClone, top: p.top };
  p.w('src.c', 'int x;\n'); p.w('build/big.o', Buffer.alloc(200000, 3));
  const r = await sendTree(o);
  if (!reflinks) {
    assert.match(r.no, /can not clone a copy \(no reflinks/);
    assert.ok(!fs.existsSync(clone), 'no clone is left');
    alike(p.top, p.tree);                      // the usual copy was brought up to date all the same
    return;
  }
  assert.equal(r.no, undefined);
  alike(p.top, p.tree);
  alike(p.top, path.join(clone, 'tree'));
  // the job writes in its clone; the usual copy is untouched, and only the clone's change comes back
  p.w('build/out.txt', 'made', path.join(clone, 'tree'));
  const back = await fetchTree({ ...o, sent: r.sent });
  assert.equal(back.files, 1);
  assert.equal(p.r('build/out.txt'), 'made');
  assert.ok(!fs.existsSync(path.join(p.tree, 'build/out.txt')));
});

test('a repository lists what its copies leave out; what a copy had of it goes', async () => {
  const p = pair();
  p.w('a.c', 'a'); p.w('old-1.iso', 'big'); p.w('keep.iso', 'k'); p.w('sub/old-2.iso', 'deeper');
  p.w('.prev/x/y', 'backup'); p.w('.prevb/z', 'backup too'); p.w('logs/a.log', 'l'); p.w('logs/keep.txt', 't');
  // a first copy without the list: everything goes over
  assert.equal((await p.send()).no, undefined);
  assert.ok(fs.existsSync(path.join(p.tree, 'old-1.iso')));
  p.w('.argus-mirror-skip', '# what the copies leave out\nold-*.iso\n/.prev*/\nlogs/*.log   # the logs\n\n');
  const r = await p.send();
  assert.equal(r.no, undefined);
  const has = f => fs.existsSync(path.join(p.tree, f));
  assert.deepEqual(['old-1.iso', '.prev', '.prevb', 'logs/a.log'].filter(has), [], 'left out, and gone from the copy');
  assert.deepEqual(['a.c', 'keep.iso', 'sub/old-2.iso', 'logs/keep.txt', '.argus-mirror-skip'].filter(f => !has(f)), [], 'the rest is there');
  // patterns: within a name, across names, a folder and what is in it
  const all = new Map([['a', { t: 'd' }], ['a/b', { t: 'd' }], ['a/b/c.o', { t: 'f' }], ['a/x.o', { t: 'f' }], ['z.o', { t: 'f' }]]);
  assert.deepEqual([...skipped(all, skipList(p.top)).keys()], [...all.keys()]);
  fs.writeFileSync(path.join(p.top, '.argus-mirror-skip'), 'a/**/*.o\n');
  assert.deepEqual([...skipped(all, skipList(p.top)).keys()], ['a', 'a/b', 'a/x.o', 'z.o']);
  fs.writeFileSync(path.join(p.top, '.argus-mirror-skip'), 'a/b\n**.o\n');
  assert.deepEqual([...skipped(all, skipList(p.top)).keys()], ['a']);
});
