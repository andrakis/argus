// `argus agent`: every few seconds, tell the coordinator how this host is doing,
// and carry out its orders (kill a job whose client has gone).
// Settings: client.json's "agent": { name, shares: ["~/git"], mountHook, cdpPorts: [9222], interval: 5,
// sampleMs: 500 }  (how often each job's memory and processor time are read)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { Api } from './api.mjs';
import { expandHome, sleep } from './util.mjs';
import { stat, cmdline, cwd, cpuTicks, meminfo, cpus, topProcesses, procIo } from './procs.mjs';

const RUNS = process.env.ARGUS_RUN_DIR || '/tmp/argus-run';

// the processor's name, as the kernel gives it ("AMD Ryzen 5 7500X3D 6-Core Processor")
function cpuModel() {
  const m = os.cpus()[0]?.model?.replace(/\s+/g, ' ').trim();
  return m || null;
}

export async function agent(cfg) {
  const a = cfg.agent || {};
  const name = a.name || os.hostname().split('.')[0];
  const api = new Api(cfg);
  const interval = Math.max(2, Number(a.interval || 5)) * 1000;
  const shares = (a.shares || []).map(expandHome);
  let last = cpuTicks();
  let killed = [];
  let quiet = 0;
  console.log(`argus agent: ${name}, reporting to ${cfg.url} every ${interval / 1000} s`);

  // Between reports, each job's scope is read every half second: the most memory it
  // has used and its processor time so far. A job of a few seconds ends between two
  // reports; its peak goes in the next one all the same.
  // A job's scope also leaves a note as it ends (argus-cap): its processor time to
  // the end, and the most memory it used less the page cache it then held, which
  // stands in for the samples when there are none (a job of a moment).
  // Its I/O too (hang warnings: a job busy with its disk or network is getting
  // somewhere): each process's storage reads and writes (/proc/PID/io), counted up
  // as they grow, and the bytes on its TCP connections, read at each report.
  const peaks = new Map();       // job id -> { mem, cpu, endMem, gone, disk, net }
  const ioSeen = new Map();      // "pid:start" -> { disk, job, at } as last read
  const netSeen = new Map();     // a connection (local peer pid) -> { bytes, job, at }
  const sampleJobs = () => {
    for (const p of peaks.values()) p.gone = true;
    const at = Date.now();
    for (const [id, x] of Object.entries(jobStats())) {
      const fresh = !peaks.has(id);
      const p = peaks.get(id) || { mem: 0, cpu: 0, disk: 0, net: 0 };
      p.mem = Math.max(p.mem, x.mem);
      if (x.cpu != null) p.cpu = Math.max(p.cpu, x.cpu);
      for (const pid of x.pids || []) {
        p.seen ||= new Set(); if (p.seen.size < 100000) p.seen.add(pid);
        const io = procIo(pid);
        if (!io) continue;
        const k = `${pid}:${io.start}`, was = ioSeen.get(k);
        // a process first seen counts all it did, unless the job is new to this agent
        // (one running before the agent started: its past is not news)
        if (was) p.disk += Math.max(0, io.disk - was.disk);
        else if (!fresh) p.disk += io.disk;
        ioSeen.set(k, { disk: io.disk, job: id, at });
      }
      p.gone = false;
      peaks.set(id, p);
    }
    for (const [k, v] of ioSeen) if (v.at !== at) ioSeen.delete(k);   // ended
    for (const [id, e] of Object.entries(endNotes())) {
      const p = peaks.get(id) || { mem: 0, cpu: 0 };
      if (e.mem != null) p.endMem = e.mem;
      if (e.cpu != null) p.cpu = Math.max(p.cpu, e.cpu);
      p.gone = true;
      peaks.set(id, p);
    }
  };
  setInterval(sampleJobs, Math.max(100, Number(a.sampleMs || 500))).unref();

  for (;;) {
    const t0 = Date.now();
    try {
      const top = await topProcesses(1000);
      const now = cpuTicks();
      const n = cpus();
      const busy = now.total > last.total ? (now.busy - last.busy) / (now.total - last.total) * n : 0;
      last = now;
      const mounts = await mountsOk(shares, a.mountHook);
      let disk = null;
      try { const s = fs.statfsSync(os.homedir()); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch {}
      sampleJobs();
      await sampleNet(peaks, netSeen);
      const sent = [...peaks.entries()].map(([id, p]) => [id, p, p.gone]);
      const rep = {
        cpus: n, busy: Math.round(busy * 100) / 100, load: os.loadavg().map(x => Math.round(x * 100) / 100),
        mem: meminfo(), disk, uptime: Math.round(os.uptime()), mountsOk: mounts, cpuModel: cpuModel(),
        top, runs: runs(), jobMem: jobMem(), cdp: a.cdpPorts?.length ? await cdpUsers(a.cdpPorts) : undefined, killed,
        jobPeak: Object.fromEntries(sent.map(([id, p]) => [id, { mem: p.mem || p.endMem || 0, cpu: Math.round(p.cpu * 100) / 100, procs: p.seen?.size,
          io: { disk: p.disk ?? 0, net: p.net ?? 0 } }])),
      };
      // (asked after the connections were listed, so the question is not counted as a user)
      if (a.cdpPorts?.length) rep.cdpUp = await cdpProbe(a.cdpPorts);
      const out = await api.post(`/api/hosts/${encodeURIComponent(name)}/report`, rep, 10000);
      for (const [id, p, wasGone] of sent) if (wasGone && peaks.get(id) === p) peaks.delete(id);   // ended before it was sent: told
      killed = [];
      for (const k of out.kill || []) killed.push(kill(k));
      if (quiet) { console.log('argus agent: the coordinator answers again'); quiet = 0; }
    } catch (e) {
      if (quiet++ % 60 === 0) console.error(`argus agent: ${e.message}`);
    }
    await sleep(Math.max(500, interval - (Date.now() - t0)));
  }
}

// The bytes each job's TCP connections have carried, added to its count (peaks: job
// id -> { seen: its processes, net }). Read by `ss`, which gives each connection's
// counters and the processes that have it; a connection first seen counts all it has
// carried, unless its job is new to this agent.
export async function sampleNet(peaks, netSeen, run = ssTcp) {
  const byPid = new Map();
  for (const [id, p] of peaks) if (!p.gone) for (const pid of p.seen || []) byPid.set(pid, id);
  if (!byPid.size) return;
  const text = await run();
  if (text == null) return;
  const at = Date.now();
  for (const c of tcpConns(text)) {
    const id = c.pids.map(x => byPid.get(x)).find(Boolean);
    if (!id) continue;
    const p = peaks.get(id), k = `${c.local} ${c.peer} ${c.pids[0]}`, was = netSeen.get(k);
    if (was) p.net += Math.max(0, c.bytes - was.bytes);
    else if (p.netKnown) p.net += c.bytes;
    netSeen.set(k, { bytes: c.bytes, job: id, at });
  }
  for (const p of peaks.values()) if (!p.gone) p.netKnown = true;
  for (const [k, v] of netSeen) if (v.at !== at) netSeen.delete(k);
}

function ssTcp() {
  return new Promise(resolve => execFile('ss', ['-tinpH'], { timeout: 5000, maxBuffer: 16 << 20 }, (e, out) => resolve(e ? null : String(out))));
}

// `ss -tinpH`: each connection a line (state, queues, local, peer, users:((...pid=N...)))
// and then, indented, its counters (bytes_acked:N, bytes_received:N, ...):
// [{ local, peer, pids, bytes }]
export function tcpConns(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    if (/^\S/.test(line)) {
      const f = line.trim().split(/\s+/);
      cur = { local: f[3], peer: f[4], pids: [...line.matchAll(/pid=(\d+)/g)].map(m => Number(m[1])), bytes: 0 };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const n = k => Number(new RegExp(`\\b${k}:(\\d+)`).exec(line)?.[1] || 0);
    cur.bytes += (n('bytes_acked') || n('bytes_sent')) + n('bytes_received');
  }
  return out.filter(c => c.pids.length);
}

// a job whose client has gone: kill its session, if it is still the same process
function kill({ jobId, pid, pstart }) {
  const s = stat(pid);
  if (s && s.start === pstart) {
    console.log(`argus agent: killing ${jobId} (session ${pid}): its client has gone`);
    try { process.kill(-pid, 'SIGTERM'); } catch {}
    setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 10000).unref();
  }
  return jobId;
}

// remote jobs here: /tmp/argus-run/ID.pgid, written by argus-remote-run
function runs() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(RUNS); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith('.pgid')) continue;
    const sid = Number(fs.readFileSync(`${RUNS}/${f}`, 'utf8').trim());
    if (sid && stat(sid)) out.push({ id: f.slice(0, -5), sid });
  }
  return out;
}

// what each job under a cap uses now: { jobId: bytes }, without the page cache,
// which MemAvailable counts as free (its scope is named by argus-run)
function jobMem() {
  return Object.fromEntries(Object.entries(jobStats()).map(([id, x]) => [id, x.mem]));
}

// each job's scope now: { jobId: { mem: bytes without the page cache, cpu: seconds of processor time,
// pids: its processes } }
export function jobStats(slice = argusSlice()) {
  const out = {};
  let names = [];
  try { names = fs.readdirSync(slice); } catch { return out; }
  for (const f of names) {
    const m = /^argus-job-(j\d+)-\d+\.scope$/.exec(f);
    if (!m) continue;
    try {
      const cache = fs.readFileSync(`${slice}/${f}/memory.stat`, 'utf8').matchAll(/^(?:in)?active_file (\d+)$/gm);
      let n = Number(fs.readFileSync(`${slice}/${f}/memory.current`, 'utf8'));
      for (const c of cache) n -= Number(c[1]);
      let cpu = null;
      try { const u = /^usage_usec (\d+)$/m.exec(fs.readFileSync(`${slice}/${f}/cpu.stat`, 'utf8')); if (u) cpu = Number(u[1]) / 1e6; } catch {}
      let pids = [];
      try { pids = fs.readFileSync(`${slice}/${f}/cgroup.procs`, 'utf8').split('\n').filter(Boolean).map(Number); } catch {}
      out[m[1]] = { mem: Math.max(0, n), cpu, pids };
    } catch { /* it has just ended */ }
  }
  return out;
}

// the notes jobs' scopes left as they ended (argus-cap), each read once:
// { jobId: { mem: bytes, cpu: seconds } }
export function endNotes(dir = process.env.ARGUS_END_DIR || path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${os.userInfo().uid}`, 'argus-end')) {
  const out = {};
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const f of names) {
    const m = /^argus-job-(j\d+)-\d+$/.exec(f);
    const file = path.join(dir, f);
    if (!m) { if (f.endsWith('.tmp')) continue; try { fs.rmSync(file, { force: true }); } catch {} continue; }
    try {
      const [mem, usec] = fs.readFileSync(file, 'utf8').trim().split(/\s+/).map(Number);
      out[m[1]] = { mem: Number.isFinite(mem) && mem >= 0 ? mem : null, cpu: Number.isFinite(usec) ? usec / 1e6 : null };
    } catch {}
    try { fs.rmSync(file, { force: true }); } catch {}
  }
  return out;
}

function argusSlice() {
  const uid = os.userInfo().uid;
  return `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/argus.slice`;
}

// are the shared folders mounted (and answering)? A hung NFS mount must not hang the agent.
async function mountsOk(shares, hook) {
  if (!shares.length) return true;
  const check = p => new Promise(resolve => {
    const c = execFile('mountpoint', ['-q', p], e => resolve(!e));
    setTimeout(() => { try { c.kill('SIGKILL'); } catch {} resolve(false); }, 5000).unref();
  });
  let ok = (await Promise.all(shares.map(check))).every(Boolean);
  if (!ok && hook) {
    await new Promise(resolve => { const c = spawn(expandHome(hook), { stdio: 'ignore' }); c.on('exit', resolve); c.on('error', resolve); setTimeout(resolve, 30000).unref(); });
    ok = (await Promise.all(shares.map(check))).every(Boolean);
  }
  return ok;
}

// does a browser answer on each CDP port? { port: { up, browser } | { up: false, why } }
// Nothing listening usually means a tunnel that is down; a listener that does not
// answer, a tunnel whose browser is not running.
async function cdpProbe(ports) {
  const res = {};
  await Promise.all(ports.map(async p => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(2500) });
      const j = await r.json();
      res[p] = { up: true, browser: String(j.Browser || 'a browser').slice(0, 60) };
    } catch (e) {
      const code = e.cause?.code || e.code || e.name;
      res[p] = { up: false, why: code === 'ECONNREFUSED' ? 'nothing is listening (is its tunnel up?)' : 'no browser answers (is it running?)' };
    }
  }));
  return res;
}

// who is connected to the CDP ports: { port: [{ pid, sid, cmd, cwd }] }
function cdpUsers(ports) {
  return new Promise(resolve => {
    execFile('ss', ['-tnpH', 'state', 'established'], { timeout: 5000 }, (e, out) => {
      const res = {};
      for (const p of ports) res[p] = [];
      if (e) return resolve(res);
      for (const line of String(out).split('\n')) {
        const f = line.trim().split(/\s+/);
        if (f.length < 5) continue;
        const peer = f[3];
        const port = Number(peer.slice(peer.lastIndexOf(':') + 1));
        if (!(port in res)) continue;
        const local = f[2];
        if (!/^(127\.|\[::1\]|\[::ffff:127\.)/.test(local)) continue;
        for (const m of line.matchAll(/pid=(\d+)/g)) {
          const pid = Number(m[1]);
          if (pid === process.pid || res[port].some(x => x.pid === pid)) continue;
          const s = stat(pid);
          res[port].push({ pid, sid: s?.sid || null, cmd: cmdline(pid).slice(0, 200), cwd: cwd(pid) });
        }
      }
      resolve(res);
    });
  });
}
