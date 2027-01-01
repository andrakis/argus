// What /proc says about processes, processors, memory and file locks (Linux).
import fs from 'node:fs';
import os from 'node:os';

export const TICKS = 100;   // USER_HZ on Linux

// /proc/PID/stat, split after the command (which may hold spaces and parens)
export function stat(pid) {
  let s;
  try { s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  const r = s.lastIndexOf(')');
  const f = s.slice(r + 2).split(' ');
  // f[0] is field 3 (state)
  return {
    pid: Number(pid),
    comm: s.slice(s.indexOf('(') + 1, r),
    state: f[0],
    ppid: Number(f[1]),
    pgid: Number(f[2]),
    sid: Number(f[3]),
    ticks: Number(f[11]) + Number(f[12]),   // utime + stime
    kids: Number(f[13]) + Number(f[14]),    // cutime + cstime: children it has waited for
    start: Number(f[19]),                     // starttime, in ticks after boot
  };
}

// what a process has read from and written to storage (/proc/PID/io: read_bytes +
// write_bytes), with its start time to tell it from a later one with the same pid;
// null when it can not be read (gone, or another user's)
export function procIo(pid) {
  let t;
  try { t = fs.readFileSync(`/proc/${pid}/io`, 'utf8'); } catch { return null; }
  const s = stat(pid);
  if (!s) return null;
  const n = k => Number(new RegExp(`^${k}: (\\d+)$`, 'm').exec(t)?.[1] || 0);
  return { start: s.start, disk: n('read_bytes') + n('write_bytes') };
}

export function cmdline(pid) {
  return argvOf(pid).join(' ');
}

export function argvOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').split('\0');
  } catch { return []; }
}

// Interpreters, and their options that take the next word as a value: for these
// the script is what tells one process from another.
const INTERPRETERS = {
  node: ['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--title', '--stack-size', '--max-old-space-size'],
  nodejs: null, bun: [], deno: [], tsx: [], 'ts-node': [],
  python: ['-W', '-X', '-c', '-m'], python3: null,
  sh: ['-o'], bash: ['-o', '--rcfile', '--init-file'], dash: ['-o'], zsh: ['-o'],
  perl: ['-I', '-M', '-e'], ruby: ['-I', '-r', '-e'], java: ['-cp', '-classpath', '--class-path'],
};
INTERPRETERS.nodejs = INTERPRETERS.node;
INTERPRETERS.python3 = INTERPRETERS.python;

const base = s => s.replace(/\/+$/, '').split('/').pop();

// a path cut to its last part; NAME=/a/b keeps its name (NAME=b); URLs and
// words with spaces stay as they are
function shortenPath(a) {
  if (!a.includes('/') || a.includes(' ') || /^[a-z]+:\/\//i.test(a)) return a;
  const eq = a.indexOf('=');
  if (eq > 0 && !a.slice(0, eq).includes('/')) return a.slice(0, eq + 1) + (base(a.slice(eq + 1)) || a.slice(eq + 1));
  return base(a) || a;
}

// A short name for a command line: the program's name, or for an interpreter
// (node, python, sh, ...) its script, then the first few arguments, paths cut
// to their last part. ['/x/bin/node', '--require', 'a.cjs', '/p/run.mjs', 'b']
// -> 'node run.mjs b'.
export function shortCommand(argv, max = 80) {
  if (!argv.length) return '';
  const prog = base(argv[0]);
  const takes = INTERPRETERS[prog.replace(/[\d.]+$/, '')] ?? INTERPRETERS[prog];
  let rest = argv.slice(1);
  if (takes) {
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-') && rest[i] !== '-') {
      const opt = rest[i];
      if (opt === '-c' || opt === '-e' || opt === '-m') { i++; break; }   // the code or module is the "script"
      i += !opt.includes('=') && takes.includes(opt) ? 2 : 1;
    }
    rest = rest.slice(i);
  }
  const words = [prog, ...rest.map(shortenPath)];
  let out = '';
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > max) return `${(out || w.slice(0, max - 1))}…`;
    out = next;
  }
  return out;
}

export function cwd(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return ''; }
}

export function pids() {
  return fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)).map(Number);
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// every process in a session (a job runs in a session of its own)
export function session(sid) {
  const out = [];
  for (const p of pids()) { const s = stat(p); if (s && s.sid === sid) out.push(s); }
  return out;
}

// A job's processes, still alive: those in its session, and those anywhere
// that carry its mark (ARGUS_JOB=MARK) in their environment -- one that went
// to a session of its own (setsid, a daemon) keeps the environment it was
// started with. Zombies are dead already, and `but` (the asker) is left out.
export function jobProcs(sid, mark, but = process.pid) {
  const tag = Buffer.from(`ARGUS_JOB=${mark}\0`);
  const out = [];
  for (const p of pids()) {
    if (p === but) continue;
    const s = stat(p);
    if (!s || s.state === 'Z') continue;
    if (s.sid === sid) { out.push(s); continue; }
    if (!mark) continue;
    let env;
    try { env = fs.readFileSync(`/proc/${p}/environ`); } catch { continue; }   // (another user's: not ours)
    const at = env.indexOf(tag);
    if (at === 0 || (at > 0 && env[at - 1] === 0)) out.push(s);
  }
  return out;
}

// processors' busy and total ticks, from /proc/stat's first line
export function cpuTicks() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
  const v = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = v[3] + (v[4] || 0);
  const total = v.reduce((a, b) => a + b, 0);
  return { busy: total - idle, total };
}

export function meminfo() {
  const m = {};
  for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const r = /^(\w+):\s+(\d+)/.exec(line);
    if (r) m[r[1]] = Number(r[2]) * 1024;
  }
  // what a virtual machine's host has taken back (a "balloon"): it counts as used here
  let balloon = 0;
  try {
    const v = fs.readFileSync('/proc/vmstat', 'utf8');
    const n = k => Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(v)?.[1] || 0);
    balloon = Math.max(0, n('balloon_inflate') - n('balloon_deflate')) * 4096;
  } catch { /* none */ }
  return { balloon, total: m.MemTotal, available: m.MemAvailable, swapTotal: m.SwapTotal, swapFree: m.SwapFree };
}

export function cpus() { return os.cpus().length || 1; }

// held file locks: Map "major:minor:inode" -> [{ pid, kind }]
export function fileLocks() {
  const out = new Map();
  let text = '';
  try { text = fs.readFileSync('/proc/locks', 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    // "1: FLOCK  ADVISORY  WRITE 1234 fd:00:5678 0 EOF"; a waiter's line has "->" after the number
    if (f.length < 6 || f[1] === '->') continue;
    const [maj, min, ino] = f[5].split(':');
    const key = `${parseInt(maj, 16)}:${parseInt(min, 16)}:${ino}`;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push({ pid: Number(f[4]), kind: f[1] });
  }
  return out;
}

// the key fileLocks() uses for a file, or null when it does not exist
export function lockKey(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const dev = Number(st.dev);
  // Linux's dev_t: major in bits 8-19 (and 32+), minor in 0-7 and 20-31
  const major = ((dev >> 8) & 0xfff) | (Math.floor(dev / 2 ** 32) & ~0xfff);
  const minor = (dev & 0xff) | ((dev >> 12) & ~0xff);
  return `${major}:${minor}:${st.ino}`;
}

// is this file locked by anyone? (pids of the holders, or [])
export function lockHolders(file, locks = fileLocks()) {
  const k = lockKey(file);
  return k ? (locks.get(k) || []).map(l => l.pid) : [];
}

// CPU use per process over `ms`: [{ pid, cpu (processors), ... }], busiest first
// The busiest processes over `ms`. A make or a script whose work is done by
// many short programs (a compiler a file) is credited with what its children
// used and it waited for in that time: their CPU reaches its cutime/cstime
// when they end, and none of them lives long enough to be seen on its own. A
// process seen before that ends in the window was counted for itself, so what
// it had then is taken off the share of its nearest ancestor still running
// (whose cutime it reaches, through any that ended with it); a process new in
// the window counts whole.
export async function topProcesses(ms = 1000, n = 8, min = 0.05) {
  const before = new Map();
  for (const p of pids()) { const s = stat(p); if (s) before.set(p, s); }
  await new Promise(r => setTimeout(r, ms));
  const now = new Map();
  for (const p of pids()) { const s = stat(p); if (s) now.set(p, s); }
  const lives = (p, s0) => { const s = now.get(p); return s && s.start === s0.start; };
  const gone = new Map();      // pid -> what processes that ended below it had before
  for (const [p, s0] of before) {
    if (lives(p, s0)) continue;
    let a = s0.ppid;
    for (let hops = 0; hops < 64 && before.has(a) && !lives(a, before.get(a)); hops++) a = before.get(a).ppid;
    gone.set(a, (gone.get(a) || 0) + s0.ticks + s0.kids);
  }
  const out = [];
  for (const [p, s] of now) {
    const s0 = before.get(p);
    const ticks = s0 && s0.start === s.start
      ? (s.ticks - s0.ticks) + Math.max(0, (s.kids - s0.kids) - (gone.get(p) || 0))
      : s.ticks + s.kids;
    const cpu = ticks / TICKS / (ms / 1000);
    if (cpu >= min) out.push({ ...s, cpu });
  }
  out.sort((a, b) => b.cpu - a.cpu);
  return out.slice(0, n).map(s => {
    const argv = argvOf(s.pid);
    return {
      pid: s.pid, sid: s.sid, cpu: Math.round(s.cpu * 100) / 100,
      cmd: argv.join(' ').slice(0, 200) || s.comm, short: shortCommand(argv) || s.comm, cwd: cwd(s.pid),
    };
  });
}
