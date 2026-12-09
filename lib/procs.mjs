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
    start: Number(f[19]),                     // starttime, in ticks after boot
  };
}

export function cmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').split('\0').join(' ');
  } catch { return ''; }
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
  return { total: m.MemTotal, available: m.MemAvailable, swapTotal: m.SwapTotal, swapFree: m.SwapFree };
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
export async function topProcesses(ms = 1000, n = 8, min = 0.05) {
  const before = new Map();
  for (const p of pids()) { const s = stat(p); if (s) before.set(p, s.ticks); }
  await new Promise(r => setTimeout(r, ms));
  const out = [];
  for (const [p, t0] of before) {
    const s = stat(p);
    if (!s) continue;
    const cpu = (s.ticks - t0) / TICKS / (ms / 1000);
    if (cpu >= min) out.push({ ...s, cpu });
  }
  out.sort((a, b) => b.cpu - a.cpu);
  return out.slice(0, n).map(s => ({
    pid: s.pid, sid: s.sid, cpu: Math.round(s.cpu * 100) / 100,
    cmd: cmdline(s.pid).slice(0, 200) || s.comm, cwd: cwd(s.pid),
  }));
}
