// The coordinator's state and rules: jobs, hosts, resources, leases. No HTTP here
// (app.mjs), no SQL here (store.mjs), and no placing (sched.mjs).
import os from 'node:os';
import { place, memKept, cannotEver, couldUse, pastOn } from './sched.mjs';
import { expandHome, fillPattern, age, parseSize } from '../lib/util.mjs';
import { fileLocks, lockHolders } from '../lib/procs.mjs';
import { keyOf, keyFor } from './jobkey.mjs';
import { median } from './stores/base.mjs';
import { HANG_DEFAULTS, newWatch, noteOutput, noteProcs, noteCpu, noteIo, activityOf, suspectOf, longestQuiet } from './hang.mjs';

const LIVE = new Set(['waiting', 'granted', 'running']);
const FRESH_MS = 20000;
const STARTING_MS = 30000;      // after a start, how long a host that has not reported yet takes nothing
const AVOID_MS = 10 * 60e3;     // how long a job keeps off a host that could not take it
const MEM_SAVE_MS = 10 * 60e3;   // how often a host's unchanged memory is saved again (so its age reads true)
const HIST = 360;               // CPU readings kept a host for the page: 30 minutes at the agent's 5 s, to fill a wide box
export const SLOW_KINDS = ['cpu', 'network'];

// a list of 'cpu' / 'network' (a string with commas will do)
function kinds(v, what) {
  const list = (Array.isArray(v) ? v : String(v || '').split(',')).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  for (const k of list) if (!SLOW_KINDS.includes(k)) throw new Error(`${what}: "${k}" is not one of ${SLOW_KINDS.join(', ')}`);
  return [...new Set(list)];
}

// A copy worker: no shared folders; the repository's tracked files are copied
// to it, under `root` (relative to its user's home), before each job.
// { root, env[] }: env names the variables it gets (it gets no others).
const COPY_ENV = ['LANG', 'LC_ALL', 'TZ', 'MAKEFLAGS', 'CI'];
function copyConfig(h) {
  if (!h.copy) return null;
  const c = h.copy === true ? {} : h.copy;
  const root = String(c.root || 'argus-jobs').replace(/\/+$/, '');
  if (root.startsWith('/') || root.split('/').includes('..')) throw new Error(`host ${h.name}: copy.root is a folder under the worker's home, as argus-jobs`);
  return { root, env: c.env ? [].concat(c.env).map(String) : COPY_ENV };
}

// A mirror worker: it has the shared folders, but a job works on its own copy of
// the repository, and what it changed is brought back (lib/mirror.mjs). Null when
// this job is to work on the shared folder itself.
function mirrorConfig(h) {
  if (!h.mirror) return null;
  if (h.copy) throw new Error(`host ${h.name}: copy and mirror exclude each other`);
  const m = h.mirror === true ? {} : h.mirror;
  return { keepFree: parseSize(m.keepFree ?? '4G'), maxCache: m.maxCache != null ? parseSize(m.maxCache) : null };
}
export function mirrorOf(hc, j) {
  if (!hc?.mirror || !j.gitTop || j.kind === 'hold') return null;
  if (!(hc.shares || []).some(s => j.gitTop.startsWith(s.replace(/\/*$/, '/')))) return null;
  // one that shares its folder (--share-folder) runs beside others in it: a copy of its own
  return { top: j.gitTop, own: j.folderLock ? null : j.id, keepFree: hc.mirror.keepFree, maxCache: hc.mirror.maxCache ?? null, cmd: hc.runner.replace(/argus-remote-run$/, 'argus-mirror') };
}

// where a copy worker keeps a repository, and runs a job from a folder in it:
// root/<share's last part>/<path under the share>
export function copyPaths(hc, j) {
  const top = j.gitTop;
  const share = (hc.shares || []).find(s => top === s || top.startsWith(s.endsWith('/') ? s : s + '/'));
  if (!share) return null;
  const rel = top.slice(share.length).replace(/^\/+/, '');
  const to = [hc.copy.root, share.replace(/\/+$/, '').split('/').pop(), rel].filter(Boolean).join('/');
  const sub = j.dir === top ? '' : j.dir.slice(top.length).replace(/^\/+/, '');
  return { from: top, to, runDir: sub ? `${to}/${sub}` : to, env: hc.copy.env };
}

// a job's --mem: enough to start anything at all
function sizeOf(v) {
  const n = parseSize(v);
  if (!(n >= 16 * 2 ** 20)) throw new Error(`mem: at least 16M, not ${v}`);
  return n;
}

export function normalizeConfig(c) {
  const hosts = (c.hosts || []).map((h, i) => ({
    slots: 2, cores: c.defaults?.cores ?? 3, nice: 10, overcommit: 1,
    ...h,
    main: h.main ?? (!h.ssh && i === 0),
    shares: (h.shares || []).map(expandHome),
    slotLocks: (h.slotLocks || []).map(expandHome),
    runner: h.runner || '$HOME/opt/argus/bin/argus-remote-run',
    slow: kinds(h.slow, `host ${h.name}: slow`),
    mem: parseSize(h.mem ?? c.defaults?.mem) || null,       // a job's memory cap there, unless it asks otherwise
    swap: parseSize(h.swap) || 0,                           // ... and the swap it may use beyond it
    memReserve: parseSize(h.memReserve ?? '256M'),          // never promised to jobs
    memOver: parseSize(h.memOver) || 0,                     // ... and what may be promised beyond what is free (swap would carry it)
    copy: copyConfig(h),
    mirror: mirrorConfig(h),
    memBalloon: !!h.memBalloon,                             // memory its own host has taken back returns when asked for
    projects: h.projects ? [].concat(h.projects).map(String) : null,
    tags: h.tags ? [].concat(h.tags).map(String) : null,
  }));
  if (!hosts.some(h => h.main) && hosts.length) hosts[0].main = true;
  return {
    leaseSeconds: 30,
    ...c,
    hosts,
    resources: (c.resources || []).map(r => ({ capacity: 1, quiet: [], onBusy: 'wait', ...r })),
    folderLock: c.folderLock ? expandHome(c.folderLock) : null,
    defaults: { cores: 3, limit: 14400, report: 7200, ...(c.defaults || {}) },
    hangWarnings: c.hangWarnings === true,   // off unless asked for (README: Hang detection)
    hangs: hangConfig(c.hangs),
  };
}

// when a running job is said to look stuck (server/hang.mjs): times as durations
// ("5m", or seconds), overdue as a multiple of its usual time, cpuIdle in processors
function hangConfig(x = {}) {
  const ms = (v, d) => (v == null ? d : typeof v === 'number' ? v * 1000 : parseDurationMs(v));
  return {
    overdue: Number(x.overdue ?? HANG_DEFAULTS.overdue), cpuIdle: Number(x.cpuIdle ?? HANG_DEFAULTS.cpuIdle),
    minQuiet: ms(x.minQuiet, HANG_DEFAULTS.minQuiet), maxQuiet: ms(x.maxQuiet, HANG_DEFAULTS.maxQuiet),
    noHistory: ms(x.noHistory, HANG_DEFAULTS.noHistory), pastDue: ms(x.pastDue, HANG_DEFAULTS.pastDue),
    longWait: ms(x.longWait, HANG_DEFAULTS.longWait),
    ioMin: x.ioMin == null ? HANG_DEFAULTS.ioMin : typeof x.ioMin === 'number' ? x.ioMin : parseSizeBytes(x.ioMin),
    ioSpan: ms(x.ioSpan, HANG_DEFAULTS.ioSpan),
  };
}
function parseSizeBytes(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([KMG]?)B?$/i.exec(String(v).trim());
  if (!m) throw new Error(`hangs: not a size: ${v}`);
  return Math.round(Number(m[1]) * { '': 1, K: 1024, M: 1 << 20, G: 1 << 30 }[m[2].toUpperCase()]);
}
function parseDurationMs(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) throw new Error(`hangs: not a duration: ${v}`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 's'];
}

export class Coordinator {
  constructor({ config, store, now = () => Date.now(), checkLocks = true, hostname = os.hostname() }) {
    this.config = normalizeConfig(config);
    this.hostname = hostname;     // the main host's: `argus run` starts jobs from there
    this.store = store;
    this.now = now;
    this.checkLocks = checkLocks;
    this.jobs = new Map();          // live jobs
    this.recent = [];               // finished ones, newest first
    this.events = [];
    this.seq = 0;
    this.hosts = new Map();         // name -> { state, report, reportAt, blocked: Map index -> until, kills: [] }
    for (const h of this.config.hosts) this.hosts.set(h.name, { state: 'active', report: null, reportAt: 0, blocked: new Map(), kills: [] });
    this.waiters = new Set();       // long polls: { id, version, resolve }
    this.heldSlots = new Map();     // host -> [index] held outside Argus (old lock files)
    this.busyFolders = [];
    this.reasons = new Map();
    this.quiet = new Set();
    this.external = new Map();      // resource -> [{ pid, cmd, cwd }]
    this.lastSample = 0;
    this.hostMem = new Map();       // name -> { total, at }: its memory as it last reported it (kept in the store)
  }

  async init() {
    this.startedAt = this.now();
    const s = await this.store.load();
    this.seq = s.seq;
    const t = this.now();
    for (const j of s.jobs) {
      j.version = 1; j.polls = 0; j.lastSeen = t;   // a restart gives every client a lease's time to come back
      j.stop = false; j.cancel = false;
      this.jobs.set(j.id, j);
    }
    this.recent = s.recent;
    this.events = s.events;
    for (const h of s.hosts) if (this.hosts.has(h.name)) this.hosts.get(h.name).state = h.state;
    for (const m of s.hostMem || []) if (m.total > 0) this.hostMem.set(m.name, { total: m.total, at: m.at });
    this.event({ kind: 'start', text: `argusd started: ${this.jobs.size} job(s) carried over` });
  }

  hostConfig(name) { return this.config.hosts.find(h => h.name === name); }

  // New settings, taking effect at once. Hosts and resources may be added, changed
  // or removed; a job running on a host that is gone runs on to its end, and one
  // waiting for it says why. A bad config throws, and the old one stays.
  // Returns what changed: { hosts: { added, removed, changed }, resources: {...} }.
  setConfig(raw, by = 'reload') {
    const next = normalizeConfig(raw);
    const diff = (a, b) => {
      const A = new Map(a.map(x => [x.name, JSON.stringify(x)])), B = new Map(b.map(x => [x.name, JSON.stringify(x)]));
      return {
        added: [...B.keys()].filter(n => !A.has(n)),
        removed: [...A.keys()].filter(n => !B.has(n)),
        changed: [...B.keys()].filter(n => A.has(n) && A.get(n) !== B.get(n)),
      };
    };
    const d = { hosts: diff(this.config.hosts, next.hosts), resources: diff(this.config.resources, next.resources) };
    for (const h of next.hosts) {
      if (!this.hosts.has(h.name)) this.hosts.set(h.name, { state: 'active', report: null, reportAt: 0, blocked: new Map(), kills: [] });
    }
    for (const n of d.hosts.removed) {
      if (![...this.jobs.values()].some(j => j.host === n)) this.hosts.delete(n);
    }
    this.config = next;
    const say = (what, x) => ['added', 'removed', 'changed'].filter(k => x[k].length).map(k => `${what} ${k} ${x[k].join(', ')}`);
    const parts = [...say('hosts', d.hosts), ...say('resources', d.resources)];
    this.event({ kind: 'config', text: `settings reloaded by ${by}${parts.length ? `: ${parts.join('; ')}` : ' (no change to hosts or resources)'}` });
    this.endImpossible();
    this.schedule();
    return d;
  }

  event(e) {
    e = { at: this.now(), ...e };
    this.events.push(e);
    if (this.events.length > 300) this.events.splice(0, this.events.length - 300);
    this.store.event(e);
  }

  touch(j) {
    j.version = (j.version || 0) + 1;
    this.store.saveJob(j);
    for (const w of [...this.waiters]) if (w.id === j.id && j.version > w.version) w.resolve();
  }

  // ---- jobs -------------------------------------------------------------

  createJob(spec, who = 'cli') {
    const d = this.config.defaults;
    const kind = spec.kind === 'hold' ? 'hold' : 'run';
    if (!spec.dir && kind === 'run') throw new Error('a job needs a folder (dir)');
    if (kind === 'run' && (!Array.isArray(spec.argv) || !spec.argv.length)) throw new Error('a job needs a command (argv)');
    const needs = [...new Set(spec.needs || [])];
    for (const n of needs) if (!this.config.resources.some(r => r.name === n)) throw new Error(`no such resource: ${n}`);
    if (spec.onlyHost && !this.hostConfig(spec.onlyHost)) throw new Error(`no such host: ${spec.onlyHost}`);
    // a job runs here or over ssh from here: its client must be on the main host
    if (kind === 'run' && spec.client?.host && spec.client.host !== this.hostname) {
      throw new Error(`a job is started on ${this.hostname}, where the coordinator runs (this is ${spec.client.host}): ssh there and run argus`);
    }
    const t = this.now();
    const seq = this.seq + 1;
    const j = {
      id: `j${seq}`, seq, kind,
      project: spec.project || null, label: spec.label || null, dir: spec.dir || null,
      argv: spec.argv || null, key: kind === 'run' ? keyOf(spec.argv) : null, needs,
      cores: kind === 'hold' ? 0 : spec.cores != null ? Number(spec.cores) : null,   // null: the host's
      slot: kind === 'hold' ? false : spec.slot !== false,
      remoteOk: !!spec.remoteOk, onlyHost: spec.onlyHost || null, movedTo: null,
      here: !spec.remoteOk && spec.here ? String(spec.here).slice(0, 200) : null,   // why it may not leave
      hangWarn: spec.hangWarn === false ? false : undefined,                        // --no-hang-warn
      heavy: kind === 'hold' ? [] : kinds(spec.heavy, 'heavy'),
      mem: kind === 'hold' || spec.mem == null ? null : sizeOf(spec.mem), cap: null,   // asked for; the cap where it runs
      gitTop: kind === 'hold' ? null : (spec.gitTop ? String(spec.gitTop) : null),
      tags: [...new Set([].concat(spec.tags || []).map(String).filter(t => /^[\w.:-]{1,40}$/.test(t)))],
      envPass: kind === 'hold' ? [] : [].concat(spec.envPass || []).map(String).filter(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)),
      folderLock: kind === 'hold' ? false : spec.folderLock !== false,
      limit: spec.limit ?? d.limit, report: spec.report ?? d.report,
      expiresAt: kind === 'hold' ? t + 1000 * Math.min(Number(spec.seconds || 1800), 4 * 3600) : null,
      client: spec.client || {},
      // the job that started this one, if it is still here: it waits on this one
      parent: spec.parent && this.jobs.has(String(spec.parent)) ? String(spec.parent) : null,
      state: 'waiting', host: null, slotIndex: null, reason: null, rc: null, note: null,
      createdAt: t, grantedAt: null, startedAt: null, endedAt: null,
      cancel: false, stop: false, version: 0, polls: 0, lastSeen: t,
    };
    // a client whose job was let go while it could not reach us (a long outage)
    // brings it back as it is: running there, on that slot
    const r = spec.resume;
    const resuming = r && kind === 'run' && r.host && this.hostConfig(r.host);
    // one that no host can ever take is refused here, rather than wait for ever
    if (!resuming) {
      const no = cannotEver(this.fitInput(), j);
      if (no) throw new Error(`refused: this job can never run${j.onlyHost ? ` on ${j.onlyHost}` : ''}: ${no}. Nothing was queued`);
    }
    this.seq = seq;
    if (resuming) {
      Object.assign(j, { state: 'running', host: r.host, slotIndex: r.slotIndex ?? null, grantedAt: t, startedAt: r.startedAt || t,
        pid: r.pid || null, sid: r.sid || null, pstart: r.pstart || null });
      this.jobs.set(j.id, j);
      this.touch(j);
      this.event({ kind: 'resumed', jobId: j.id, host: r.host, text: `${j.id} came back running on ${r.host} (was ${r.oldId || '?'}): ${describe(j)}` });
      return j;
    }
    setPast(j, this.recentRuns(j));    // what is known at once; the store's record follows
    j.reasonSince = t;
    this.jobs.set(j.id, j);
    this.touch(j);
    this.event({ kind: 'queued', jobId: j.id, text: `${j.id} queued by ${who}: ${describe(j)}` });
    if (j.project && j.key) {
      this.store.runs(j.project, j.key, 10).then(rows => {
        // (this one's own copy of a run first: a peak reported after its end may not be written yet)
        const mine = this.recentRuns(j), seen = new Set(mine.map(r => r.id));
        const runs = [...mine, ...rows.filter(r => !seen.has(r.id))].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
        const before = JSON.stringify([j.typical, j.usualMem, j.usualCores, j.hostPast]);
        setPast(j, runs);
        if (this.jobs.has(j.id) && before !== JSON.stringify([j.typical, j.usualMem, j.usualCores, j.hostPast])) { this.touch(j); this.schedule(); }
      }).catch(() => {});
    }
    this.schedule();
    return j;
  }

  // its earlier runs that this coordinator still has in memory (same project and key), newest first
  recentRuns(j) {
    if (!j.project || !j.key) return [];
    return this.recent.filter(r => r.state === 'done' && r.project === j.project && keyFor(r) === j.key);
  }

  get(id) { return this.jobs.get(id) || this.recent.find(j => j.id === id) || null; }

  view(j) {
    const h = j.host ? this.hostConfig(j.host) : null;
    const waiting = [...this.jobs.values()].filter(x => x.state === 'waiting').sort((a, b) => a.seq - b.seq);
    return {
      id: j.id, kind: j.kind, state: j.state, version: j.version,
      project: j.project, label: j.label, dir: j.dir, argv: j.argv, needs: j.needs,
      cores: j.cores, pin: j.pin || null, slot: j.slot, remoteOk: j.remoteOk, here: j.here || null, onlyHost: j.onlyHost, movedTo: j.movedTo, heavy: j.heavy || [], tags: j.tags || [],
      host: j.host, slotIndex: j.slotIndex, main: h ? !!h.main : null,
      ssh: h && !h.main ? h.ssh : null, runner: h && !h.main ? h.runner : null, nice: h ? h.nice : null, slow: h ? h.slow || [] : [],
      cap: j.cap || null, swap: h ? h.swap : 0, used: j.state === 'running' ? j.used ?? null : null, peakMem: j.peakMem || null, oom: j.oom || null,
      cpuSec: j.cpuSec ?? null, usualMem: j.usualMem ?? null, usualCores: j.usualCores ?? null,
      suspect: this.suspectView(j), waitWarn: this.waitView(j), refused: j.refused || null,
      // what it has been doing lately (hang.mjs activityOf), for heartbeats and `argus wait`
      activity: j.state === 'running' && j.kind !== 'hold' ? activityOf(j.watch, this.now()) : null, now: this.now(),
      copy: h && h.copy && j.gitTop ? copyPaths(h, j) : null, mirror: mirrorOf(h, j), gitTop: j.gitTop || null,
      // (a slot lent by a job waiting on its own has no file in the list: the first one's name, .N)
      slotLock: h && j.slotIndex != null ? h.slotLocks[j.slotIndex] || (h.slotLocks.length ? `${h.slotLocks[0]}.${j.slotIndex}` : null) : null,
      folderLockFile: j.folderLock && this.config.folderLock && j.dir ? fillPattern(this.config.folderLock, j.dir) : null,
      cancel: j.cancel, cancelledBy: j.cancelledBy || null, stop: j.stop, reason: j.reason, rc: j.rc, note: j.note,
      parent: j.parent || null, lent: [...this.jobs.values()].filter(x => x.parent === j.id && x.state !== 'done').length,
      position: j.state === 'waiting' ? waiting.indexOf(j) + 1 : null, waitingCount: waiting.length,
      createdAt: j.createdAt, grantedAt: j.grantedAt, startedAt: j.startedAt, endedAt: j.endedAt,
      expiresAt: j.expiresAt, limit: j.limit, report: j.report,
      // its usual time where it runs (or is pinned): from its runs there, else from its runs
      // elsewhere, and then typicalFrom names those hosts
      ...(p => ({ typical: p.typical || null, typicalFrom: p.typicalFrom }))(pastOn(j, j.host || j.movedTo || j.onlyHost)),
      client: j.client, pid: j.pid || null, sid: j.sid || null,
    };
  }

  // a long poll: resolves when the job changes past `version`, or after `ms`. A
  // watcher's (`argus wait`: watch) keeps no lease: only the job's own client does.
  wait(id, version, ms = 20000, signal = null, { watch = false } = {}) {
    const j = this.get(id);
    if (!j) return Promise.resolve(null);
    const mine = !watch && this.jobs.has(id);
    if (mine) { j.polls++; j.lastSeen = this.now(); }
    const done = () => {
      if (mine && this.jobs.has(id)) { j.polls = Math.max(0, j.polls - 1); j.lastSeen = this.now(); }
      return this.view(j);
    };
    if (j.version > version || !this.jobs.has(id)) return Promise.resolve(done());
    return new Promise(resolve => {
      const w = { id, version, resolve: () => {
        if (w.over) return;
        w.over = true;
        clearTimeout(w.timer);
        this.waiters.delete(w);
        resolve(done());
      } };
      w.timer = setTimeout(w.resolve, ms);
      this.waiters.add(w);
      signal?.addEventListener('abort', w.resolve, { once: true });   // the client hung up
    });
  }

  seen(id) { const j = this.jobs.get(id); if (j) j.lastSeen = this.now(); }

  started(id, { pid, sid, pstart } = {}) {
    const j = this.jobs.get(id);
    if (!j || j.state !== 'granted') throw new Error(`${id} is not granted`);
    Object.assign(j, { state: 'running', startedAt: this.now(), pid: pid || null, sid: sid || null, pstart: pstart || null, lastSeen: this.now() });
    j.watch = newWatch(this.now());
    this.touch(j);
  }

  // ---- hang warnings (server/hang.mjs) ----
  watchOf(j) { return j.watch || (j.watch = newWatch(this.now())); }   // (one running before a restart: from now)

  // from its client: how long since its output had a new line, and any byte
  output(id, b = {}) {
    const j = this.jobs.get(id);
    if (!j || j.state !== 'running') return;
    j.lastSeen = this.now();
    noteOutput(this.watchOf(j), this.now(), { lineQuiet: Number(b.lineQuiet), bytesQuiet: Number(b.bytesQuiet), outBytes: b.outBytes == null ? NaN : Number(b.outBytes), known: b.known !== false });
  }

  suspectView(j) {
    if (!j.suspectSince || j.state !== 'running' || !this.config.hangWarnings) return null;
    const s = suspectOf({ ...j, ...pastOn(j, j.host) }, this.now(), this.config.hangs);
    return s ? { ...s, since: j.suspectSince } : null;
  }

  // a warning that comes or goes is an event, and wakes the job's client. With
  // hangWarnings off (or the job run with --no-hang-warn) there are none, and any
  // standing one goes without a word.
  checkHangs(t) {
    const on = this.config.hangWarnings;
    const parents = new Set([...this.jobs.values()].filter(x => x.parent).map(x => x.parent));
    for (const j of this.jobs.values()) {
      if (j.state !== 'running' || j.kind === 'hold') continue;
      const judged = on && j.hangWarn !== false && !parents.has(j.id);
      if (!judged) { if (j.suspectSince) { j.suspectSince = null; this.touch(j); } continue; }
      const s = suspectOf({ ...j, ...pastOn(j, j.host), watch: this.watchOf(j) }, t, this.config.hangs);
      if (!!s === !!j.suspectSince) continue;
      j.suspectSince = s ? t : null;
      this.event(s
        ? { kind: 'suspect', jobId: j.id, host: j.host, text: `${j.id} on ${j.host} may be stuck: ${s.text}` }
        : { kind: 'progress', jobId: j.id, host: j.host, text: `${j.id} on ${j.host} gets somewhere again` });
      this.touch(j);
    }
  }

  // ---- what can never run (sched.mjs cannotEver) ----
  // a host's memory: { memTotal } from a fresh report; else { memKnown, memAge }, as
  // it last reported it (before a restart too: the store keeps it), and how long ago
  memOf(name) {
    const h = this.hosts.get(name), t = this.now();
    const rep = h?.report?.mem?.total ? { total: h.report.mem.total, at: h.reportAt } : null;
    const saved = this.hostMem.get(name);
    const m = rep && (!saved || rep.at >= saved.at) ? rep : saved;
    if (!m) return { memTotal: null, memKnown: null, memAge: null };
    if (t - m.at <= FRESH_MS) return { memTotal: m.total, memKnown: m.total, memAge: null };
    return { memTotal: null, memKnown: m.total, memAge: Math.round((t - m.at) / 1000) };
  }

  // the hosts and resources as the settings have them, with each host's memory as it
  // last reported it (memory does not come and go; a host never heard from is not judged on it)
  fitInput() {
    return {
      hosts: this.config.hosts.map(hc => ({
        name: hc.name, main: hc.main, shares: hc.shares, copy: !!hc.copy, projects: hc.projects, tags: hc.tags,
        mem: hc.mem, memReserve: hc.memReserve, ...this.memOf(hc.name),
      })),
      resources: this.config.resources.map(r => ({ name: r.name, host: r.host || null })),
    };
  }

  // a waiting job that new settings (or a host's memory, once known) rule out for good
  // ends, with the reason: its client exits with status 2. (It ends as cancelled, by
  // Argus, which older clients know to stop at.)
  endImpossible() {
    let input = null;
    for (const j of [...this.jobs.values()]) {
      if (j.state !== 'waiting' || j.kind === 'hold') continue;
      const no = cannotEver(input ||= this.fitInput(), j);
      if (!no) continue;
      const pin = j.movedTo || j.onlyHost;
      j.refused = no; j.cancel = true; j.cancelledBy = 'Argus';
      this.event({ kind: 'refused', jobId: j.id, host: pin || undefined, text: `${j.id} can never run${pin ? ` on ${pin}` : ''}, so it is ended: ${no}` });
      this.finish(j, 'cancelled', { rc: 2, note: `refused: ${no}` });
    }
  }

  // ---- long waits: a warning, under hangWarnings ----
  waitView(j) {
    if (!j.waitWarn || j.state !== 'waiting' || !this.config.hangWarnings) return null;
    return { ...j.waitWarn, text: this.waitText(j, j.waitWarn.idle, this.now()) };
  }

  waitText(j, could, t) {
    const pin = j.movedTo || j.onlyHost;
    const hint = pin && !could.includes(pin) ? `; argus unpin ${j.id} lets it go anywhere, argus move ${j.id} ${could[0]} --force sends it there` : '';
    return `waited ${age((t - j.createdAt) / 1000)} (${age((t - j.reasonSince) / 1000)} for the same reason) while ${could.join(', ')} ${could.length > 1 ? 'are' : 'is'} idle: ${j.reason || 'its turn'}${hint}`;
  }

  // A waiting job that has waited longWait with the same reason, while a host it
  // could use (were it not pinned) is idle, is warned of; nothing is done to it.
  // One waiting for its folder or a resource that another Argus job has is let be:
  // that job ends some day. Hosts are idle when they are active, reporting, run no
  // Argus job and have less than a processor busy.
  checkWaits(t) {
    const on = this.config.hangWarnings, after = this.config.hangs.longWait;
    const live = [...this.jobs.values()].filter(x => x.state === 'granted' || x.state === 'running');
    const hosts = this.lastHosts || [];
    const idle = new Set(hosts.filter(h => h.fresh && h.state === 'active' && !(h.busy >= 1)
      && !live.some(x => x.host === h.name && x.slot)).map(h => h.name));
    let input = null;
    for (const j of this.jobs.values()) {
      if (j.state !== 'waiting' || j.kind === 'hold') continue;
      let could = [];
      if (on && j.hangWarn !== false && j.reasonSince != null && t - j.reasonSince >= after && idle.size
        && !(j.folderLock && live.some(x => x.folderLock && x.dir === j.dir)) && !(j.folderLock && this.busyFolders.includes(j.dir))
        && !(j.needs || []).some(n => live.some(x => x.needs.includes(n)))) {
        could = couldUse(input ||= this.fitInput(), j).map(h => h.name).filter(n => idle.has(n));
      }
      if (!could.length) { if (j.waitWarn) { j.waitWarn = null; this.touch(j); } continue; }
      if (j.waitWarn && j.waitWarn.idle.join() === could.join()) continue;
      if (!j.waitWarn) this.event({ kind: 'longwait', jobId: j.id, text: `${j.id} has ${this.waitText(j, could, t)} (a warning: nothing is done to it)` });
      j.waitWarn = { since: j.waitWarn?.since ?? t, idle: could };
      this.touch(j);
    }
  }

  // the job could not take its slot (an old lock file was held): wait again, and
  // leave that slot alone for a while
  // (its client says so after it has reported the start, since the lock files
  // are taken by the started command: 'running' is let back too)
  // (avoid: the host could not take it at all, a mirror worker with no copy for it, say:
  // it goes elsewhere, or waits, for AVOID_MS)
  conflict(id, why, avoid = false) {
    const j = this.jobs.get(id);
    if (!j || (j.state !== 'granted' && j.state !== 'running') || j.kind === 'hold') return;
    const h = this.hosts.get(j.host);
    if (avoid) (j.avoid ||= {})[j.host] = this.now() + AVOID_MS;
    else if (h && j.slotIndex != null) h.blocked.set(j.slotIndex, this.now() + 15000);
    this.event({ kind: 'conflict', jobId: id, host: j.host, text: `${id} could not take ${j.host} slot ${j.slotIndex} or its folder: ${why}` });
    Object.assign(j, { state: 'waiting', host: null, slotIndex: null, grantedAt: null, startedAt: null, pid: null, sid: null, pstart: null, stop: false, cap: null, used: null, pin: null, reasonKey: null, reasonSince: this.now(), waitWarn: null });
    this.touch(j);
    this.schedule();
  }

  finish(j, state, { rc = null, note = null } = {}) {
    if (!this.jobs.has(j.id)) return;
    if (j.watch && j.state === 'running') j.maxQuiet = longestQuiet(j.watch, this.now());
    Object.assign(j, { state, rc, note: note || j.note, endedAt: this.now(), cancel: false, suspectSince: null, waitWarn: null });
    this.jobs.delete(j.id);
    this.recent.unshift(j);
    if (this.recent.length > 200) this.recent.length = 200;
    this.touch(j);
    this.schedule();
  }

  done(id, { rc, note, oom } = {}) {
    const j = this.jobs.get(id);
    if (!j) return;
    if (oom === 'cap' || oom === 'host') j.oom = oom;
    const ran = j.startedAt ? ` after ${age((this.now() - j.startedAt) / 1000)}` : '';
    const state = j.cancel ? 'cancelled' : 'done';
    this.event({ kind: state, jobId: id, host: j.host, text: `${id} ${state === 'cancelled' ? 'cancelled' : 'ended'}${ran}${rc != null ? `, status ${rc}` : ''}${note ? `: ${note}` : ''}` });
    this.finish(j, state, { rc, note });
  }

  cancel(id, by = 'someone') {
    const j = this.jobs.get(id);
    if (!j) throw new Error(`no live job ${id}`);
    j.cancelledBy = by;
    if (j.state === 'waiting' || j.kind === 'hold') {
      this.event({ kind: 'cancelled', jobId: id, text: `${id} cancelled by ${by} while ${j.state}` });
      j.cancel = true;
      this.finish(j, 'cancelled', { note: `cancelled by ${by}` });
      return;
    }
    j.cancel = true;
    this.event({ kind: 'cancel', jobId: id, host: j.host, text: `${id} on ${j.host}: cancel asked by ${by}` });
    this.touch(j);
  }

  release(id, by = 'someone') {
    const j = this.jobs.get(id);
    if (!j || j.kind !== 'hold') throw new Error(`no hold ${id}`);
    this.event({ kind: 'released', jobId: id, text: `${id} (${j.needs.join(', ')}) released by ${by}` });
    this.finish(j, 'done', { note: `released by ${by}` });
  }

  // A waiting job only: one that runs is where it is. Its client keeps waiting either
  // way, and runs it wherever it is granted.
  waitingJob(id, what) {
    const j = this.jobs.get(id);
    if (!j || j.kind === 'hold') throw new Error(`no job ${id}`);
    if (j.state !== 'waiting') throw new Error(`${id} is ${j.state}: only a waiting job can be ${what}`);
    return j;
  }

  // move: send a waiting job to host. A job queued for one host (--host) goes
  // elsewhere only with force, which pins it to the new one instead.
  move(id, host, by = 'someone', { force = false } = {}) {
    const j = this.waitingJob(id, 'moved');
    const h = this.hostConfig(host);
    if (!h) throw new Error(`no such host: ${host}`);
    const repin = j.onlyHost && host !== j.onlyHost;
    if (repin && !force) throw new Error(`${id} may only run on ${j.onlyHost} (it was queued with --host): argus move ${id} ${host} --force pins it to ${host}, argus unpin ${id} lets it go anywhere`);
    // a job queued without --remote-ok is not safe elsewhere (its client said so): no move overrides that
    if (!h.main && !j.remoteOk) throw new Error(`${id} may not leave the main host (it was queued without --remote-ok)`);
    const no = cannotEver(this.fitInput(), { ...j, onlyHost: repin ? host : j.onlyHost, movedTo: host });
    if (no) throw new Error(`${id} can never run on ${host}: ${no}`);
    const was = j.onlyHost;
    if (repin) j.onlyHost = host;
    j.movedTo = host;
    this.event({ kind: 'moved', jobId: id, host, text: `${id} moved to ${host} by ${by}${repin ? ` (pinned to ${host}; it was pinned to ${was})` : ''}` });
    this.touch(j);
    this.schedule();
  }

  // unpin: a waiting job's host of its own (--host, or a move) let go: it goes where
  // there is room. What its resources bind it to stays (a browser on one host, say).
  unpin(id, by = 'someone') {
    const j = this.waitingJob(id, 'unpinned');
    const was = [j.onlyHost && `--host ${j.onlyHost}`, j.movedTo && j.movedTo !== j.onlyHost && `moved to ${j.movedTo}`].filter(Boolean);
    if (!was.length) throw new Error(`${id} is not pinned to a host`);
    j.onlyHost = null;
    j.movedTo = null;
    this.event({ kind: 'unpinned', jobId: id, text: `${id} unpinned by ${by} (it had ${was.join(' and ')})` });
    this.touch(j);
    this.schedule();
  }

  setHostState(name, state, by = 'someone') {
    if (!this.hosts.has(name)) throw new Error(`no such host: ${name}`);
    if (!['active', 'drain', 'pause'].includes(state)) throw new Error(`no such state: ${state}`);
    this.hosts.get(name).state = state;
    this.store.setHostState(name, state, by);
    this.event({ kind: 'host', host: name, text: `${name} ${{ active: 'resumed', drain: 'drained', pause: 'paused' }[state]} by ${by}` });
    this.schedule();
  }

  // ---- agents -----------------------------------------------------------

  report(name, rep) {
    const h = this.hosts.get(name);
    if (!h) throw new Error(`no such host: ${name}`);
    if (rep.mem?.balloon && this.hostConfig(name)?.memBalloon) {
      rep.mem.available = Math.min(rep.mem.total, rep.mem.available + rep.mem.balloon);
    }
    h.report = rep;
    h.reportAt = this.now();
    // its size, for after a restart: when it changes, and now and then so that its age reads true
    const total = rep.mem?.total;
    if (Number.isFinite(total) && total > 0) {
      const saved = this.hostMem.get(name);
      if (!saved || saved.total !== total || h.reportAt - saved.at >= MEM_SAVE_MS) {
        this.hostMem.set(name, { total, at: h.reportAt });
        this.store.setHostMem?.(name, total, h.reportAt);
      }
    }
    // the last few minutes of how busy it was, for the page's graph
    if (rep.cpus && rep.busy != null) {
      (h.hist ||= []).push(Math.round(rep.busy / rep.cpus * 1000) / 1000);
      if (h.hist.length > HIST) h.hist.splice(0, h.hist.length - HIST);
    }
    for (const r of rep.runs || []) {
      const j = this.jobs.get(r.id);
      if (j && j.host === name && r.sid && j.sid !== r.sid) { j.sid = r.sid; }
    }
    for (const [id, n] of Object.entries(rep.jobMem || {})) {
      const j = this.jobs.get(id);
      if (j && j.host === name && Number.isFinite(n)) { j.used = n; j.peakMem = Math.max(j.peakMem || 0, n); }
    }
    // the most each job used between reports (sampled often), and its processor time;
    // a job that has just ended gets the last of it in its record
    for (const [id, p] of Object.entries(rep.jobPeak || {})) {
      const j = this.jobs.get(id) || this.recent.find(x => x.id === id);
      if (!j || j.host !== name || !p) continue;
      let more = false;
      if (Number.isFinite(p.mem) && p.mem > (j.peakMem || 0)) { j.peakMem = p.mem; more = true; }
      if (Number.isFinite(p.cpu) && p.cpu > (j.cpuSec || 0)) { j.cpuSec = Math.round(p.cpu * 100) / 100; more = true; }
      if (j.state === 'running' && this.jobs.has(id)) {
        const w = this.watchOf(j);
        noteCpu(w, this.now(), p.cpu, this.config.hangs.cpuIdle);
        noteProcs(w, this.now(), p.procs);
        if (p.io) noteIo(w, this.now(), p.io, this.config.hangs);   // (older agents send none)
      }
      if (more && !this.jobs.has(id)) this.store.saveJob(j);
    }
    const killed = new Set(rep.killed || []);
    h.kills = h.kills.filter(k => !killed.has(k.jobId) && this.now() - k.at < 120000);
    this.computeExternal();
    this.schedule();
    return { kill: h.kills };
  }

  // what the agent on a resource's host last heard on its port: { up, browser | why },
  // or null when nobody asks (no port, the port not watched there, or no fresh report)
  answerOf(r) {
    if (!r.port || !r.host) return null;
    const h = this.hosts.get(r.host);
    if (!h?.report || this.now() - h.reportAt > FRESH_MS) return null;
    return h.report.cdpUp?.[r.port] || null;
  }

  computeExternal() {
    this.external = new Map();
    for (const r of this.config.resources) {
      if (!r.port || !r.host) continue;
      const h = this.hosts.get(r.host);
      if (!h?.report || this.now() - h.reportAt > FRESH_MS) continue;
      const conns = h.report.cdp?.[r.port] || [];
      const holders = [...this.jobs.values()].filter(j => j.state !== 'waiting' && j.needs.includes(r.name));
      if (holders.some(j => j.kind === 'hold')) continue;     // a hand-held lease: its holder's connections
      const sids = new Set(holders.map(j => j.sid).filter(Boolean));
      const outside = conns.filter(c => !sids.has(c.sid));
      if (outside.length) this.external.set(r.name, outside);
    }
  }

  // ---- the clock ----------------------------------------------------------

  tick() {
    const t = this.now();
    const lease = this.config.leaseSeconds * 1000;
    for (const j of [...this.jobs.values()]) {
      if (j.kind === 'hold') {
        if (j.state === 'running' && j.expiresAt && t > j.expiresAt) {
          this.event({ kind: 'expired', jobId: j.id, text: `${j.id} (${j.needs.join(', ')}) ran out of time` });
          this.finish(j, 'done', { note: 'ran out of time' });
        }
        // a hold still waiting needs its client: fall through to the lease check
        if (j.state === 'running') continue;
      }
      if (j.polls > 0 || t - j.lastSeen <= lease) continue;
      const where = j.host ? ` on ${j.host}` : '';
      this.event({ kind: 'lost', jobId: j.id, host: j.host, text: `${j.id}${where}: its client stopped answering; its claims are let go` });
      const hc = j.host ? this.hostConfig(j.host) : null;
      if (j.state === 'running' && hc?.main && j.pid && j.pstart) this.hosts.get(j.host).kills.push({ jobId: j.id, pid: j.pid, pstart: j.pstart, at: t });
      this.finish(j, 'lost', { note: 'client lost' });
    }
    for (const h of this.hosts.values()) for (const [k, until] of h.blocked) if (until < t) h.blocked.delete(k);
    this.endImpossible();
    this.checkHangs(t);
    this.checkWaits(t);
    this.computeExternal();
    if (t - this.lastSample >= 60000) { this.lastSample = t; this.sample(); }
    this.schedule();
  }

  // old lock files (c4-lock's): slots and folders held outside Argus
  readLocks() {
    const locks = fileLocks();
    this.heldSlots = new Map();
    for (const h of this.config.hosts) {
      const held = [];
      h.slotLocks.forEach((f, i) => { if (lockHolders(f, locks).length) held.push(i); });
      this.heldSlots.set(h.name, held);
    }
    this.busyFolders = [];
    if (this.config.folderLock) {
      for (const j of this.jobs.values()) {
        if (j.state === 'waiting' && j.folderLock && j.dir && lockHolders(fillPattern(this.config.folderLock, j.dir), locks).length) this.busyFolders.push(j.dir);
      }
    }
  }

  sample() {
    for (const hc of this.config.hosts) {
      const h = this.hosts.get(hc.name);
      if (!h.report || this.now() - h.reportAt > FRESH_MS) continue;
      const r = h.report;
      this.store.sample({ host: hc.name, at: this.now(), cpus: r.cpus, busy: r.busy, argus: this.argusCores(hc.name),
        load1: r.load?.[0], memTotal: r.mem?.total, memAvail: r.mem?.available });
    }
  }

  argusCores(host) {
    let n = 0;
    for (const j of this.jobs.values()) if (j.host === host && j.state !== 'waiting' && j.slot) n += j.cores;
    return n;
  }

  placerInput() {
    if (this.checkLocks) this.readLocks();     // a lock taken since the last tick must stop a grant now
    const t = this.now();
    const hosts = this.config.hosts.map(hc => {
      const h = this.hosts.get(hc.name);
      const fresh = !!h.report && t - h.reportAt <= FRESH_MS;
      return {
        name: hc.name, main: hc.main, slots: hc.slots, cores: hc.cores, shares: hc.shares,
        overcommit: hc.overcommit, state: h.state, fresh,
        // just started, and no word from its agent yet: nothing known of its memory or processors
        starting: !fresh && this.startedAt != null && t - this.startedAt < STARTING_MS, slow: hc.slow, copy: !!hc.copy, mirror: !!hc.mirror, projects: hc.projects, tags: hc.tags,
        cpus: fresh ? h.report.cpus : null, busy: fresh ? h.report.busy : null,
        load: fresh ? h.report.load ?? null : null, loadMax: hc.loadMax,
        mem: hc.mem, memReserve: hc.memReserve, memOver: hc.memOver,
        memTotal: fresh ? h.report.mem?.total ?? null : null, memAvail: fresh ? h.report.mem?.available ?? null : null,
        memKnown: this.memOf(hc.name).memKnown, memAge: fresh ? null : this.memOf(hc.name).memAge,
        mountsOk: fresh ? h.report.mountsOk !== false : null,
        heldSlots: this.heldSlots.get(hc.name) || [], blockedSlots: [...h.blocked.keys()],
      };
    });
    const resources = this.config.resources.map(r => {
      const a = this.answerOf(r);
      return { ...r, external: (this.external.get(r.name) || []).length, down: a && !a.up ? a.why : null };
    });
    const jobs = [...this.jobs.values()].sort((a, b) => a.seq - b.seq);
    this.lastHosts = hosts;
    return { hosts, resources, jobs, busyFolders: this.busyFolders, now: t };
  }

  schedule() {
    if (this.scheduling) { this.again = true; return; }
    this.scheduling = true;
    try {
      do {
        this.again = false;
        const out = place(this.placerInput());
        this.quiet = out.quiet;
        for (const g of out.grants) {
          const j = this.jobs.get(g.id);
          const t = this.now();
          Object.assign(j, { host: g.host, slotIndex: g.slotIndex, grantedAt: t, reason: null, reasonKey: null, waitWarn: null });
          j.cap = j.kind === 'hold' ? null : j.mem ?? this.hostConfig(g.host).mem;
          // the processors it counts for there (asked, or as many as its last runs kept busy), and which
          j.cores = j.slot ? g.cores ?? j.cores ?? this.hostConfig(g.host).cores : 0;
          j.pin = j.slot ? g.pin ?? null : null;
          if (j.kind === 'hold') { j.state = 'running'; j.startedAt = t; } else j.state = 'granted';
          this.event({ kind: 'granted', jobId: j.id, host: g.host,
            text: `${j.id} ${j.kind === 'hold' ? `holds ${j.needs.join(', ')}` : `goes to ${g.host}${g.slotIndex != null ? ` slot ${g.slotIndex}` : ''}`} after ${age((t - j.createdAt) / 1000)}` });
          this.touch(j);
        }
        for (const [id, why] of out.reasons) {
          const j = this.jobs.get(id);
          if (!j) continue;
          // the same reason with other figures in it (memory free, a load) is the same reason
          const key = why.replace(/\d+(\.\d+)?/g, '#');
          if (j.reasonKey !== key) { j.reasonKey = key; j.reasonSince = this.now(); }
          if (j.reason !== why) { j.reason = why; this.touch(j); }
        }
        for (const j of this.jobs.values()) {
          if (j.state !== 'running' || j.kind === 'hold') continue;
          const want = out.stop.has(j.id);
          if (j.stop !== want) {
            j.stop = want;
            this.event({ kind: want ? 'stop' : 'continue', jobId: j.id, host: j.host, text: `${j.id} on ${j.host} ${want ? 'stopped' : 'continued'}` });
            this.touch(j);
          }
        }
      } while (this.again);
    } finally { this.scheduling = false; }
  }

  // ---- what the page and `argus status` show ---------------------------------

  snapshot({ recent = 50 } = {}) {
    const t = this.now();
    const live = [...this.jobs.values()].sort((a, b) => a.seq - b.seq);
    const sidJob = new Map();
    for (const j of live) if (j.sid) sidJob.set(`${j.host}:${j.sid}`, j.id);
    return {
      now: t,
      db: { ok: !this.store.error, error: this.store.error, queued: this.store.pending, store: this.store.name || null },
      hosts: this.config.hosts.map(hc => {
        const h = this.hosts.get(hc.name);
        const r = h.report;
        const fresh = !!r && t - h.reportAt <= FRESH_MS;
        return {
          name: hc.name, main: hc.main, state: h.state, slots: hc.slots, cores: hc.cores, slow: hc.slow, copy: !!hc.copy, mirror: !!hc.mirror,
          fresh, reportAge: r ? Math.round((t - h.reportAt) / 1000) : null,
          cpus: r?.cpus ?? null, busy: r?.busy ?? null, load: r?.load ?? null, mem: r?.mem ?? null,
          disk: r?.disk ?? null, mountsOk: r?.mountsOk ?? null, uptime: r?.uptime ?? null, cpuModel: r?.cpuModel ?? null,
          memCap: hc.mem, argusCores: this.argusCores(hc.name), quiet: this.quiet.has(hc.name),
          // its memory as it last reported it, kept across restarts (the store), and when
          memKnown: (m => (m.memKnown ? { total: m.memKnown, at: t - (m.memAge || 0) * 1000 } : null))(this.memOf(hc.name)),
          // what its running jobs are kept to grow into, and what is left to give the next one
          // (free memory, and what swap may carry, less those and what is held back)
          ...(() => {
            const kept = memKept([...this.jobs.values()], hc.name, t);
            const give = fresh && r.mem ? Math.max(0, r.mem.available + (hc.memOver || 0) - (hc.memReserve || 0) - kept) : null;
            return { memKept: kept, memGive: give };
          })(),
          heldOutside: this.heldSlots.get(hc.name) || [],
          top: (r?.top || []).map(p => ({ ...p, job: sidJob.get(`${hc.name}:${p.sid}`) || null })),
          hist: fresh ? h.hist || [] : [],
        };
      }),
      resources: this.config.resources.map(r => ({
        name: r.name, capacity: r.capacity, host: r.host || null, port: r.port || null, quiet: r.quiet, onBusy: r.onBusy,
        runsOn: r.runsOn || null, about: r.about || null, answer: this.answerOf(r),
        holders: live.filter(j => j.state !== 'waiting' && j.needs.includes(r.name)).map(j => j.id),
        outside: this.external.get(r.name) || [],
      })),
      jobs: live.map(j => this.view(j)),
      recent: this.recent.slice(0, Math.max(1, Math.min(200, Math.floor(recent) || 50))).map(j => this.view(j)),
      events: this.events.slice(-60).reverse(),
    };
  }
}

export function describe(j) {
  if (j.kind === 'hold') return `hold ${j.needs.join(', ')}${j.label ? ` (${j.label})` : ''}`;
  const cmd = (j.argv || []).join(' ');
  return `${j.project ? `[${j.project}] ` : ''}${cmd.length > 120 ? cmd.slice(0, 117) + '...' : cmd}${j.needs.length ? ` (needs ${j.needs.join(', ')})` : ''}`;
}

// What a job's past runs say (runs: ended ones, newest first). Each looks at the
// last five that count for it:
//   typical     seconds: the median of good runs (status 0)
//   usualMem    bytes: the most a good run used; one stopped at its cap counts its
//               cap, as it needs that much at least
//   usualCores  processors: the most a good run kept busy on average (its
//               processor time over its time), to a tenth
//   usualQuiet  seconds: the longest a good run went without progress (hang.mjs)
// A job's history: over every host it ran on (its own fields), and for each host
// (hostPast: host -> what pastOf says of its runs there), so that one host's own
// runs say what it does there (sched.mjs pastOn).
export function setPast(j, runs) {
  Object.assign(j, pastOf(runs));
  const by = {};
  for (const r of runs) if (r.host) (by[r.host] ||= []).push(r);
  const hp = {};
  for (const [h, rs] of Object.entries(by)) {
    const p = pastOf(rs);
    if (Object.values(p).some(v => v != null)) hp[h] = p;
  }
  j.hostPast = Object.keys(hp).length ? hp : null;
}

export function pastOf(runs) {
  const good = runs.filter(r => r.rc === 0 && r.startedAt != null && r.endedAt != null);
  const t = median(good.slice(0, 5).map(r => (r.endedAt - r.startedAt) / 1000));
  const used = r => (r.oom === 'cap' ? r.cap : r.rc === 0 ? r.peakMem : null);
  const mem = runs.filter(r => used(r)).slice(0, 5).map(used);
  const cores = good.filter(r => r.cpuSec != null && r.endedAt - r.startedAt >= 1000).slice(0, 5)
    .map(r => r.cpuSec / ((r.endedAt - r.startedAt) / 1000));
  return {
    typical: t ?? null,
    usualMem: mem.length ? Math.max(...mem) : null,
    usualCores: cores.length ? Math.ceil(Math.max(...cores) * 10) / 10 : null,
    usualQuiet: (q => (q.length ? Math.max(...q) : null))(good.slice(0, 5).map(r => r.maxQuiet).filter(Number.isFinite)),
  };
}
