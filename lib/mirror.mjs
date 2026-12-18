// A mirror worker's copies. It mounts the shared folders, but over a link where
// every file opened costs a round trip, so a job there works on a copy on the
// worker's own disk, put in place of the shared folder for that job alone
// (bin/argus-mirror). Before the job the files that differ go there, and after it
// those it changed come back, each way as one compressed archive over one ssh.
//
// Here: both ends. sendTree and fetchTree run beside the job's client; the command
// line at the bottom, on the worker:
//   mirror.mjs take COPY TOP   stdin: the list of TOP's files, then an archive of those asked for
//   mirror.mjs give COPY TOP   stdout: what the job changed, then an archive of what is wanted of it
// Lines of JSON come first each way. File names are kept as bytes (latin1 strings),
// so any name will do.
//
// A repository may list what its copies leave out, in .argus-mirror-skip at its top:
// one pattern a line, a path from the top (`*` and `?` within a name, `**` across
// names; a folder's whole content goes with it; # starts a comment). What a copy
// already has of it is deleted there at the next take.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const STAGE = '.argus-sync-';            // where fetched files wait, in the folder itself
const ZSTD = typeof zlib.createZstdCompress === 'function';
const RECENT = 10 * 60e3;                // a copy used this lately is not removed for room
const raw = s => Buffer.from(s, 'latin1');
const at = (top, p) => raw(`${Buffer.from(top).toString('latin1')}/${p}`);

// Every file, folder and link under TOP, parents first: path -> { t: 'f'|'d'|'l', s: size,
// m: mtime (ns), p: mode, l: link, c: ctime (ns), b: bytes on disk }. Left out: TOP's own
// .git folder (the job gets the shared one), sockets and pipes, and fetched files in waiting.
// the patterns of TOP's .argus-mirror-skip, as regular expressions (none if there is no such file)
export const SKIP_FILE = '.argus-mirror-skip';
export function skipList(top) {
  let text = '';
  try { text = fs.readFileSync(path.join(top, SKIP_FILE), 'latin1'); } catch { return []; }
  return text.split('\n').map(l => l.replace(/#.*$/, '').trim()).filter(Boolean).map(p => {
    const glob = p.replace(/^\/+/, '').replace(/\/+$/, '');
    const re = glob.split(/(\*\*|\*|\?)/).map(t => t === '**' ? '.*' : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
    return new RegExp(`^${re}$`);
  });
}

// what scan() found, less what the patterns name, and all under a folder they name
export function skipped(files, patterns) {
  if (!patterns.length) return files;
  const out = new Map(), gone = new Set();
  for (const [p, e] of files) {      // (parents first)
    const cut = p.lastIndexOf('/');
    if (cut > 0 && gone.has(p.slice(0, cut))) { if (e.t === 'd') gone.add(p); continue; }
    if (patterns.some(r => r.test(p))) { if (e.t === 'd') gone.add(p); continue; }
    out.set(p, e);
  }
  return out;
}

export function scan(top) {
  const out = new Map();
  const walk = rel => {
    let names;
    try { names = fs.readdirSync(rel ? at(top, rel) : top, { encoding: 'latin1' }); } catch { return; }
    for (const n of names.sort()) {
      const p = rel ? `${rel}/${n}` : n;
      let s;
      try { s = fs.lstatSync(at(top, p), { bigint: true }); } catch { continue; }
      if (!rel && (n.startsWith(STAGE) || (n === '.git' && s.isDirectory()))) continue;
      const e = { t: s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : null,
        s: Number(s.size), m: String(s.mtimeNs), p: Number(s.mode & 0o7777n), l: '', c: String(s.ctimeNs), b: Number(s.blocks) * 512 };
      if (!e.t) continue;
      if (e.t === 'l') { try { e.l = fs.readlinkSync(at(top, p), { encoding: 'latin1' }); } catch { continue; } }
      out.set(p, e);
      if (e.t === 'd') walk(p);
    }
  };
  walk('');
  return out;
}

// the same file, as far as size, time and mode tell (a folder's time says nothing)
export function same(a, b) {
  if (!a || !b || a.t !== b.t) return false;
  return a.t === 'l' ? a.l === b.l : a.p === b.p && (a.t === 'd' || (a.s === b.s && a.m === b.m));
}

// What to do here with what the job did there. sent: the folder as it was copied;
// changed (path -> entry; x: rewritten, though its size and time are as they were) and deleted ([path]): the job's doing; now: path -> entry,
// as it is here. A file that was also changed here meanwhile is kept as it is here.
export function merge({ sent, changed, deleted, now }) {
  const take = [], drop = [], kept = [];
  for (const [p, e] of changed) {
    const n = now(p);
    if (same(n, e) && !e.x) continue;
    const s = sent.get(p);
    if (n && !(e.t === 'd' && n.t === 'd') && !same(n, s)) kept.push(p);
    else if (!n && s && e.t !== 'd') kept.push(p);          // deleted here meanwhile
    else take.push(p);
  }
  for (const p of deleted) {
    const n = now(p);
    if (!n) continue;
    if (n.t === 'd' || same(n, sent.get(p))) drop.push(p); else kept.push(p);
  }
  return { take, drop, kept };
}

const pack = m => [...m].map(([p, e]) => [p, e.t, e.s, e.m, e.p, e.l, e.b, e.x]);
const unpack = a => new Map(a.map(([p, t, s, m, mode, l, b, x]) => [p, { t, s, m, p: mode, l, b, x }]));

// a line from a stream; what follows it stays in the stream
async function line(s) {
  const parts = [];
  for (;;) {
    const c = s.read();
    if (c === null) {
      if (s.readableEnded || s.destroyed) throw new Error('the other end stopped');
      await new Promise(r => { const f = () => { for (const e of ['readable', 'end', 'close', 'error']) s.off(e, f); r(); }; for (const e of ['readable', 'end', 'close', 'error']) s.on(e, f); });
      continue;
    }
    const i = c.indexOf(10);
    if (i < 0) { parts.push(c); continue; }
    parts.push(c.subarray(0, i));
    if (i + 1 < c.length) s.unshift(c.subarray(i + 1));
    return JSON.parse(Buffer.concat(parts).toString());
  }
}
const put = (s, o) => new Promise((r, j) => s.write(JSON.stringify(o) + '\n', e => (e ? j(e) : r())));

// an archive of PATHS under TOP, into the stream OUT (which it ends); resolves to
// tar's status (1: a file changed as it was read) and the bytes that went out
function archive(top, paths, out, squeeze) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-C', top, '--format=posix', '--pax-option=delete=atime,delete=ctime', '-S', '--no-recursion',
      '--ignore-failed-read', '--null', '-T', '-', '-cf', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '', rc = null, n = 0, whole = false;
    tar.stderr.on('data', d => { err = (err + d).slice(-2000); });
    tar.on('error', reject);
    tar.on('exit', c => { rc = c ?? 1; });
    tar.stdin.on('error', () => {});
    tar.stdin.end(Buffer.concat(paths.map(p => Buffer.concat([raw(`./${p}`), Buffer.from([0])]))));
    const from = squeeze ? tar.stdout.pipe(zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })) : tar.stdout;
    from.on('data', d => { n += d.length; });
    out.on('error', reject);
    out.on('close', () => whole || reject(new Error('the link closed while copying')));
    const sent = async () => {
      whole = true;
      for (let i = 0; rc == null && i < 100; i++) await new Promise(r => setTimeout(r, 20));
      resolve({ rc, err, bytes: n });
    };
    from.on('error', reject);
    from.on('end', () => { if (out === process.stdout) out.write('', sent); else out.end(sent); });   // (stdout can not be ended)
    from.pipe(out, { end: false });
  });
}

// unpack the rest of the stream IN into DIR (new files, never written through old ones)
function extract(dir, input, squeezed) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-C', dir, '-xpf', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '', n = 0, over = false;
    const ended = new Promise(r => { for (const e of ['end', 'close']) input.on(e, () => { over = true; r(); }); });
    tar.stderr.on('data', d => { err = (err + d).slice(-2000); });
    tar.on('error', reject);
    tar.on('exit', async rc => {
      // (tar ends at the archive's end, which may come before the sender has closed its side)
      if (!over) { input.unpipe(); input.resume(); await ended; }
      resolve({ rc: rc ?? 1, err, bytes: n });
    });
    tar.stdin.on('error', () => {});
    input.on('data', d => { n += d.length; });
    input.on('error', reject);
    if (!squeezed) { input.pipe(tar.stdin); return; }
    const z = zlib.createZstdDecompress();
    z.on('error', e => { err += e.message; tar.stdin.end(); });   // (cut short: the check after finds what is missing)
    input.pipe(z).pipe(tar.stdin);
  });
}

// ---- beside the job's client ---------------------------------------------------

// The far end over ssh: { child, done: Promise<status> }. Whoever talks to it starts to
// read each answer before asking: node drops what an ended child wrote and nobody read.
function far(ssh, cmd, what, top, own) {
  const q = s => `'${String(s).replace(/'/g, "'\\''")}'`;
  const child = spawn(ssh[0], [...ssh.slice(1), `exec ${cmd} ${what} ${q(top)}${own ? ` ${q(own)}` : ''}`], { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err = (err + d).slice(-2000); });
  child.stdin.on('error', () => {});
  const done = new Promise(r => { child.on('error', e => { err += e.message; r(127); }); child.on('close', c => r(c ?? 1)); });
  return { child, done, why: () => err.trim().split('\n').pop() };
}

// (a far end that answers without reading the question is heard all the same)
function ask(f, q) {
  const a = line(f.child.stdout);
  put(f.child.stdin, q).catch(() => {});
  return a;
}

// Make the worker's copy of TOP like TOP. ssh: the command and target, as argv; cmd:
// argus-mirror there; own: a job's name, for a copy of its own (a job that shares its
// folder with others: each has one, begun from the last copy there); keepFree: bytes
// to leave free on its disk; maxCache: bytes the usual copies there may take in all
// (null: no limit). onChild gets the ssh
// process, to kill on a cancel. Returns { sent (what fetchTree needs), files, total,
// bytes }, or { no: why } when the worker would rather not: the job can still work
// on the shared folder.
export async function sendTree({ ssh, cmd, top, own, keepFree = 0, maxCache = null, onChild = () => {} }) {
  for (const n of fs.readdirSync(top)) if (n.startsWith(STAGE)) fs.rmSync(path.join(top, n), { recursive: true, force: true });
  for (let tries = 0; ; tries++) {
    const sent = skipped(scan(top), skipList(top));
    const f = far(ssh, cmd, 'take', top, own);
    onChild(f.child);
    try {
      const r = await ask(f, { files: pack(sent), keepFree, maxCache, zstd: ZSTD, now: Date.now() });
      if (r.no) { f.child.stdin.end(); await f.done; return { no: r.no }; }
      const last = line(f.child.stdout);
      last.catch(() => {});
      const a = await archive(top, r.need, f.child.stdin, r.zstd);
      const end = await last;
      await f.done;
      if (end.no) return { no: end.no };
      // a file edited during the copy: again, so the job gets a folder that was whole once
      if (end.wrong.length && tries < 2) continue;
      return { sent, files: r.need.length, total: sent.size, bytes: a.bytes, wrong: end.wrong, skew: r.skew };
    } catch (e) {
      f.child.kill();
      const rc = await f.done;
      return { no: f.why() || `${e.message} (status ${rc})` };
    }
  }
}

// Bring back what the job changed in the worker's copy of TOP: all of it arrives
// before any of it is put in place, each file by a rename. Returns { files, deleted,
// bytes, kept: [paths changed here too, left as they are here] }; throws if it could not.
export async function fetchTree({ ssh, cmd, top, own, sent, tag = process.pid }) {
  const f = far(ssh, cmd, 'give', top, own);
  const stage = path.join(top, `${STAGE}${tag}`);
  try {
    const r = await ask(f, { zstd: ZSTD });
    if (r.no) throw new Error(r.no);
    const changed = unpack(r.changed);
    const here = p => { try {
      const s = fs.lstatSync(at(top, p), { bigint: true });
      const t = s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : '?';
      return { t, s: Number(s.size), m: String(s.mtimeNs), p: Number(s.mode & 0o7777n), l: t === 'l' ? fs.readlinkSync(at(top, p), { encoding: 'latin1' }) : '' };
    } catch { return null; } };
    const { take, drop, kept } = merge({ sent, changed, deleted: r.deleted, now: here });
    let bytes = 0;
    if (!take.length) put(f.child.stdin, { send: take }).catch(() => {});
    if (take.length) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.mkdirSync(stage);
      const coming = extract(stage, f.child.stdout, r.zstd);
      put(f.child.stdin, { send: take }).catch(() => {});
      const x = await coming;
      bytes = x.bytes;
      for (const p of take) {
        let e = null;
        try { const s = fs.lstatSync(at(stage, p), { bigint: true }); e = { s: Number(s.size), m: String(s.mtimeNs), f: s.isFile() }; } catch {}
        const w = changed.get(p);
        if (!e || (w.t === 'f' && (!e.f || e.s !== w.s || e.m !== w.m))) throw new Error(`${p} did not arrive whole${x.err ? `: ${x.err.trim().split('\n')[0]}` : ''}`);
      }
    }
    for (const p of [...drop].reverse()) { try { if (here(p)?.t === 'd') fs.rmdirSync(at(top, p)); else fs.unlinkSync(at(top, p)); } catch { /* a folder with something left in it */ } }
    for (const p of take) {
      const w = changed.get(p), n = here(p);
      if (w.t === 'd') {
        if (n && n.t !== 'd') fs.unlinkSync(at(top, p));
        fs.mkdirSync(at(top, p), { recursive: true });
        fs.chmodSync(at(top, p), w.p);
        continue;
      }
      if (n?.t === 'd') fs.rmSync(at(top, p), { recursive: true, force: true });
      const up = p.lastIndexOf('/');
      if (up > 0) fs.mkdirSync(at(top, p.slice(0, up)), { recursive: true });
      fs.renameSync(at(stage, p), at(top, p));
    }
    f.child.stdin.end();
    return { files: take.length, deleted: drop.length, bytes, kept };
  } catch (e) {
    f.child.kill();
    await f.done;
    throw new Error(f.why() && !/did not arrive/.test(e.message) ? `${e.message}: ${f.why()}` : e.message);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// ---- on the worker ---------------------------------------------------------------

const stamp = (copy, top) => fs.writeFileSync(path.join(copy, 'top'), top + '\n');
const remove = p => fs.rmSync(p, { recursive: true, force: true });

// Room for NEED bytes with KEEP left free: copies whose folder is gone go first, then
// the longest unused. Never this one, one in use (its lock is held), or one used lately.
// Room for NEED more bytes in COPY: KEEP left free on the disk, and the usual copies
// (not the jobs' own clones, which share their blocks) within MAX in all, the copy
// used longest ago removed first (one of a folder that is gone before any), but
// never one used in the last 10 minutes or locked by a job.
export function makeRoom(copy, need, keep, max = null) {
  const root = path.dirname(copy);
  const s = fs.statfsSync(root);
  let free = s.bavail * s.bsize;
  const size = c => { let n = 0; for (const e of scan(path.join(c, 'tree')).values()) n += e.b; return n; };
  let cache = max == null ? 0 : size(copy);
  const olds = [];
  for (const n of fs.readdirSync(root)) {
    const c = path.join(root, n);
    if (c === copy || /-j\d+$/.test(n)) continue;
    try { olds.push({ c, at: fs.statSync(path.join(c, 'top')).mtimeMs, gone: !fs.existsSync(fs.readFileSync(path.join(c, 'top'), 'utf8').trim()) }); } catch {}
  }
  if (max != null) for (const o of olds) cache += (o.size = size(o.c));
  // (a copy that needs nothing more is used as it is, even with the cache over its limit)
  const fits = () => free - need >= keep && (max == null || need === 0 || cache + need <= max);
  for (const o of olds.sort((a, b) => b.gone - a.gone || a.at - b.at)) {
    if (!o.gone && fits()) break;
    if (Date.now() - o.at < RECENT) continue;
    const n = o.size ?? size(o.c);
    if (spawnSync('flock', ['-n', path.join(o.c, 'lock'), 'rm', '-rf', o.c], { stdio: 'ignore' }).status === 0) { free += n; cache -= n; }
  }
  return fits();
}

// CLONE (a job's own copy): once COPY is like TOP, a clone of it there, as quick and
// as small as the disk can make one (a reflink: only what the job then changes takes
// room); where the disk can not, none, and the job works on the shared folder.
async function take(copy, top, clone) {
  const q = await line(process.stdin);
  const tree = path.join(copy, 'tree');
  fs.mkdirSync(tree, { recursive: true });
  stamp(copy, top);
  remove(path.join(copy, 'base.json'));
  const want = unpack(q.files), have = scan(tree);
  for (const [p, h] of [...have].reverse()) if (want.get(p)?.t !== h.t) { fs.rmSync(at(tree, p), { recursive: true, force: true }); have.delete(p); }
  const need = [];
  let bytes = 0;
  for (const [p, e] of want) if (!same(have.get(p), e)) { need.push(p); bytes += e.b; }
  if (!makeRoom(copy, bytes, q.keepFree || 0, q.maxCache ?? null)) return put(process.stdout, { no: `its disk has no room for a copy (${Math.round(bytes / 2 ** 20)} MB more, leaving ${Math.round((q.keepFree || 0) / 2 ** 30)} GB free${q.maxCache != null ? `, the copies within ${Math.round(q.maxCache / 2 ** 30)} GB` : ''})` });
  const zstd = ZSTD && q.zstd;
  await put(process.stdout, { need, zstd, skew: Date.now() - q.now });
  const x = await extract(tree, process.stdin, zstd);
  const now = scan(tree);
  const wrong = [];
  for (const [p, e] of want) if (!same(now.get(p), e)) wrong.push(p);
  if (wrong.some(p => !now.has(p)) && x.rc) return put(process.stdout, { no: `the copy failed: ${x.err.trim().split('\n')[0]}` });
  const state = JSON.stringify([...now].map(([p, e]) => [p, e.t, e.s, e.m, e.p, e.l, e.c]));
  fs.writeFileSync(path.join(copy, 'base.json'), state);
  if (clone) {
    fs.rmSync(clone, { recursive: true, force: true });
    fs.mkdirSync(clone, { recursive: true });
    const r = spawnSync('cp', ['-a', '--reflink=always', tree, path.join(clone, 'tree')], { encoding: 'utf8' });
    if (r.status !== 0) {
      fs.rmSync(clone, { recursive: true, force: true });
      return put(process.stdout, { no: `its disk can not clone a copy (no reflinks: ${(r.stderr || '').trim().split('\n')[0]}), and a whole one for each job would fill it` });
    }
    // (its own record: a clone's files have times of change of their own)
    const mine = scan(path.join(clone, 'tree'));
    fs.writeFileSync(path.join(clone, 'base.json'), JSON.stringify([...mine].map(([p, e]) => [p, e.t, e.s, e.m, e.p, e.l, e.c])));
    stamp(clone, top);
  }
  return put(process.stdout, { wrong });
}

async function give(copy, top) {
  const q = await line(process.stdin);
  const tree = path.join(copy, 'tree');
  let base;
  try { base = new Map(JSON.parse(fs.readFileSync(path.join(copy, 'base.json'), 'utf8')).map(([p, t, s, m, mode, l, c]) => [p, { t, s, m, p: mode, l, c }])); } catch { return put(process.stdout, { no: 'its copy is gone' }); }
  stamp(copy, top);
  const now = scan(tree);
  // (the ctime too: a file rewritten with its old time put back has changed)
  const changed = new Map();
  for (const [p, e] of now) {
    const b = base.get(p);
    if (!same(b, e)) changed.set(p, e);
    else if (e.t === 'f' && b.c !== e.c) changed.set(p, { ...e, x: 1 });
  }
  const deleted = [...base.keys()].filter(p => !now.has(p));
  const zstd = ZSTD && q.zstd;
  await put(process.stdout, { changed: pack(changed), deleted, zstd });
  const { send } = await line(process.stdin);
  if (send.length) await archive(tree, send, process.stdout, zstd);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [what, copy, top, clone] = process.argv.slice(2);
  ({ take, give })[what](copy, top, clone).then(() => process.exit(0), e => { console.error(`argus-mirror: ${e.message}`); process.exit(1); });
}
