// The placer: which waiting jobs may start now, and where. A pure function of
// the hosts, the resources and the jobs, so it can be tested on its own.
//
// hosts:     config order; each { name, main, slots, cores, cpus, shares[],
//            state: 'active'|'drain'|'pause', fresh, mountsOk, busy (processors
//            busy, or null), heldSlots[] (slot indexes held outside Argus),
//            blockedSlots[] (indexes not to hand out for a while), overcommit,
//            slow[] ('cpu', 'network': what it is slow at), copy (gets the
//            repository copied, so takes only jobs in one), mirror (a job in a repository
//            works on its own copy there, so a slow network does not matter), projects[] (only these, if set),
//            tags[] (only jobs carrying one of these, if set), mem (the memory cap of a
//            job that names none), memTotal, memAvail (bytes, or null: not known),
//            memKnown (bytes: its memory as it last reported it, also from before a
//            restart; memAge: seconds since, when that is not a fresh report),
//            memReserve (bytes never promised to jobs), memOver (bytes that may be
//            promised beyond memAvail: what its swap would carry), load (its load
//            averages, or null), loadMax (load per processor past which it takes no
//            new job while it runs any, default 1: a load of
//            its processor count) }
// resources: { name, capacity, host (jobs needing it run there), quiet[] (hosts
//            it keeps quiet), onBusy: 'wait'|'pause', external (users outside Argus),
//            down (why it does not answer, if it does not) }
// jobs:      the unfinished ones, oldest first: { id, state:
//            'waiting'|'granted'|'running', host, slotIndex, needs[], cores,
//            slot (takes a slot), remoteOk, onlyHost, movedTo, dir, folderLock,
//            mem (the cap it asks for), cap (the one it runs under), used (bytes now),
//            usualMem (the most its last good runs used, or null), usualCores (the
//            most processors they kept busy, or null), pin (the processors it runs on),
//            heavy[] ('cpu', 'network': what it leans on), gitTop (its repository), tags[],
//            here (why it may not leave the main host, when it may not) }
// busyFolders: folders whose lock is held outside Argus
//
// A host takes jobs while its processors and its memory have room for them: a
// job counts the processors it asked for, else as many as its last runs kept
// busy, else the host's `cores`; `slots` is only the most it runs at once.
//
// Returns { grants: [{ id, host, slotIndex, cores, pin }], reasons: Map id -> why it waits,
//           stop: Set of running job ids that should be stopped (SIGSTOP),
//           quiet: Set of host names kept quiet }

import { sizeText, age } from '../lib/util.mjs';

export function under(dir, shares) {
  return (shares || []).some(s => dir === s || dir.startsWith(s.endsWith('/') ? s : s + '/'));
}

// the processors a job counts for on host h
export function coresOf(j, h) {
  if (j.slot === false || j.kind === 'hold') return 0;
  if (j.cores != null) return j.cores;
  if (j.usualCores > 0) return Math.min(Math.max(1, Math.ceil(j.usualCores)), h?.cpus || Infinity);
  return h?.cores ?? 0;
}

// the processors a running job counts for: once it has run a minute, as many as it has
// kept busy so far on average (its processor time over its time), if fewer
export const BUSY_AFTER = 60e3;
export function coresNow(j, h, now = null) {
  const n = coresOf(j, h);
  if (now == null || !j.startedAt || now - j.startedAt < BUSY_AFTER || j.cpuSec == null) return n;
  return Math.min(n, Math.max(1, Math.ceil(j.cpuSec / ((now - j.startedAt) / 1000))));
}

// processors as taskset writes them: [0,1,2,5] -> "0-2,5"
export function cpuList(cpus) {
  const v = [...cpus].sort((a, b) => a - b), out = [];
  for (let i = 0; i < v.length; i++) {
    let k = i;
    while (k + 1 < v.length && v[k + 1] === v[k] + 1) k++;
    out.push(k > i ? `${v[i]}-${v[k]}` : `${v[i]}`);
    i = k;
  }
  return out.join(',');
}
const listCpus = text => String(text || '').split(',').filter(Boolean).flatMap(r => {
  const [a, b] = r.split('-').map(Number);
  return Number.isInteger(a) ? Array.from({ length: (Number.isInteger(b) ? b : a) - a + 1 }, (_, i) => a + i) : [];
});

// n processors for a new job on h: the least used, from the top down (the
// bottom ones are where the rest of the machine tends to run); null for all of them
function pickCpus(h, n) {
  if (!h.cpus || !(n > 0) || n >= h.cpus) return null;
  const order = Array.from({ length: h.cpus }, (_, i) => h.cpus - 1 - i)
    .sort((a, b) => (h.pinned[a] || 0) - (h.pinned[b] || 0));
  return order.slice(0, n);
}

export function place({ hosts, resources, jobs, busyFolders = [], now = null }) {
  const H = new Map();
  for (const h of hosts) {
    H.set(h.name, {
      ...h,
      used: new Set(h.heldSlots || []),
      blocked: new Set(h.blockedSlots || []),
      argusCores: 0,
      running: 0,
      parked: 0,      // jobs there that wait on jobs they started: each lends its slot
      jobMem: 0,      // memory the jobs there use now
      promised: 0,    // memory they may still grow into, under their caps
      keeps: [],      // ... and which job each part of it is kept for: { id, bytes }
      pinned: {},     // processor -> how many jobs there are pinned to it
    });
  }
  const R = new Map();
  for (const r of resources) R.set(r.name, { quiet: [], onBusy: 'wait', capacity: 1, ...r, used: 0 });
  const folders = new Set(busyFolders);
  const live = jobs.filter(j => j.state === 'granted' || j.state === 'running');
  // A job with jobs of its own waiting or running waits on them (a test suite that
  // hands its tests to Argus): its slot's lock stays its own, so the host has a slot
  // more; its processors and the room it could grow into are lent too.
  const parents = new Set(jobs.filter(j => j.parent).map(j => j.parent));

  for (const j0 of live) {
    const h = H.get(j0.host);
    const j = onHost(j0, j0.host);
    if (h) {
      if (j.slot && j.slotIndex != null) h.used.add(j.slotIndex);
      const parked = parents.has(j.id);
      if (parked && j.slot) h.parked++;
      if (j.slot && !parked) {
        h.argusCores += coresNow(j, h, now);
        for (const c of listCpus(j.pin)) h.pinned[c] = (h.pinned[c] || 0) + 1;
      }
      if (j.slot) h.running++;
      if (j.kind !== 'hold') {
        const more = parked ? 0 : Math.max(0, grows(j.cap, j, now) - (j.used || 0));
        h.jobMem += j.used || 0; h.promised += more; if (more) h.keeps.push({ id: j.id, bytes: more });
      }
    }
    for (const n of j.needs || []) { const r = R.get(n); if (r) r.used++; }
    if (j.folderLock) folders.add(j.dir);
  }
  const busy = r => r.used + (r.external ? r.capacity : 0) >= r.capacity;
  const held = r => r.used > 0 || r.external > 0;

  const quiet = new Set();
  const stop = new Set();
  for (const r of R.values()) {
    if (!held(r)) continue;
    for (const q of r.quiet) {
      quiet.add(q);
      if (r.onBusy === 'pause') for (const j of live) if (j.host === q && j.slot) stop.add(j.id);
    }
  }
  for (const j of live) if (H.get(j.host)?.state === 'pause') stop.add(j.id);

  const reserved = new Set();
  const grants = [];
  const reasons = new Map();

  for (const j of jobs) {
    if (j.state !== 'waiting') continue;
    const needs = j.needs || [];
    if (j.folderLock && folders.has(j.dir)) { reasons.set(j.id, 'another job is running in this folder'); continue; }
    const unknown = needs.filter(n => !R.has(n));
    if (unknown.length) { reasons.set(j.id, `no such resource: ${unknown.join(', ')}`); continue; }
    // a browser that does not answer would only fail the job: it waits (a hold, by hand, may go)
    const dead = j.kind === 'hold' ? [] : needs.filter(n => R.get(n).down);
    if (dead.length) {
      reasons.set(j.id, dead.map(n => `${n} does not answer: ${R.get(n).down}`).join('; '));
      continue;
    }
    const full = needs.filter(n => busy(R.get(n)));
    if (full.length) {
      reasons.set(j.id, full.map(n => R.get(n).external && !R.get(n).used
        ? `${n} is in use outside Argus` : `waiting for ${n}`).join('; '));
      continue;
    }
    // a resource that keeps hosts quiet, with onBusy 'wait': those hosts empty first
    const emptying = [];
    for (const n of needs) {
      const r = R.get(n);
      if (r.onBusy !== 'wait') continue;
      for (const q of r.quiet) {
        quiet.add(q);   // no new work there meanwhile
        if ((H.get(q)?.running || 0) > 0) emptying.push(q);
      }
    }
    if (emptying.length) {
      reasons.set(j.id, `waiting for ${[...new Set(emptying)].join(', ')} to finish its jobs (kept quiet while ${needs.join(', ')} is in use)`);
      continue;
    }
    const bound = boundHost(j, R);
    if (bound === '!') { reasons.set(j.id, 'its resources are on different hosts'); continue; }
    const targets = [j.movedTo, j.onlyHost, bound].filter(Boolean);
    if (new Set(targets).size > 1) { reasons.set(j.id, `it may only run on ${[...new Set(targets)].join(' and ')}`); continue; }
    const target = targets[0];

    const why = [];
    const blockedOn = [];
    let grant = null;
    for (const h0 of hosts) {
      const h = H.get(h0.name);
      if (target && h.name !== target) continue;
      const jh = onHost(j, h.name);      // what its runs there say (else its runs elsewhere)
      if (h.starting) { why.push(`${h.name} has not reported since Argus started`); continue; }
      if (now != null && j.avoid?.[h.name] > now && !target) { why.push(`${h.name} could not take it lately (no copy there)`); continue; }
      if (!h.main) {
        const no = workerNever(h, j);
        if (no) { if (target) why.push(no); continue; }
        if (!h.fresh) { why.push(`${h.name} is not reporting`); continue; }
        if (h.mountsOk === false) { why.push(`${h.name} has lost its shared folders`); continue; }
        // one that is known to need more than its cap there would only be stopped at it
        const cap = j.mem ?? h.mem;
        if (cap && jh.usualMem * 1.25 > cap && !target) { why.push(`${h.name} caps it at ${sizeText(cap)}, and it has used ${sizeText(jh.usualMem)}`); continue; }
        // a job that leans on what a worker is slow at goes elsewhere, unless sent there by name
        const slow = slowFor(h, j);
        if (slow.length && j.movedTo !== h.name && j.onlyHost !== h.name) { why.push(`${h.name} is slow at ${slow.join(' and ')}`); continue; }
      }
      if (h.state === 'pause') { why.push(`${h.name} is paused`); continue; }
      if (h.state === 'drain') { why.push(`${h.name} is drained`); continue; }
      // a run queue well past its processors: what runs there is slowed already, by
      // whatever runs it (jobs that run more than their processors, or work outside Argus)
      if (j.slot && overloaded(h)) {
        why.push(`${h.name} has a load of ${h.load[0].toFixed(1)} on its ${h.cpus} processors (it takes no new job over ${(h.cpus * loadMax(h)).toFixed(1)})`);
        continue;
      }
      if (quiet.has(h.name) && j.slot) { why.push(`${h.name} is kept quiet`); continue; }
      const room = memRoom(h, jh);
      if (room) {
        why.push(room);
        // it has its turn there when those jobs end, if it would fit then: else it would only hold up the rest
        if (!memRoom({ ...h, memAvail: h.memAvail + h.jobMem, promised: 0 }, jh)) blockedOn.push(h.name);
        continue;
      }
      if (!j.slot) { grant = { id: j.id, host: h.name, slotIndex: null }; break; }
      if (reserved.has(h.name)) { why.push(`an older job is waiting for ${h.name}`); continue; }
      let k = -1;
      for (let i = 0; i < h.slots + h.parked; i++) if (!h.used.has(i) && !h.blocked.has(i)) { k = i; break; }
      if (k < 0) { why.push(`${h.name} runs ${h.slots} jobs at most, and has them${h.parked ? ` (and ${h.parked} lent)` : ''}`); blockedOn.push(h.name); continue; }
      if (!cpuOk(h, jh)) {
        const n = coresOf(jh, h);
        why.push(`${h.name} has no ${n} processor${n === 1 ? '' : 's'} to spare (${h.busy.toFixed(1)} of ${h.cpus} in use; ${h.argusCores} for its Argus jobs)`);
        blockedOn.push(h.name);
        continue;
      }
      const cores = coresOf(jh, h);
      const cpus = pickCpus(h, cores);
      grant = { id: j.id, host: h.name, slotIndex: k, cores, pin: cpus ? cpuList(cpus) : null };
      break;
    }
    if (!grant) {
      for (const b of blockedOn) reserved.add(b);
      // one that may not go elsewhere says so, while another host could have it
      if (!j.remoteOk && !target && hosts.some(x => !x.main && x.state === 'active' && x.fresh))
        why.push(`it stays on ${hosts.find(x => x.main)?.name || 'the main host'}: ${j.here || 'it was queued without --remote-ok'}`);
      reasons.set(j.id, why.join('; ') || 'no host can run it');
      continue;
    }
    grants.push(grant);
    const h = H.get(grant.host);
    if (j.kind !== 'hold') { const g = grows(j.mem ?? h.mem, onHost(j, h.name)); h.promised += g; if (g) h.keeps.push({ id: j.id, bytes: g }); }
    if (grant.slotIndex != null) {
      h.used.add(grant.slotIndex); h.argusCores += grant.cores; h.running++;
      for (const c of listCpus(grant.pin)) h.pinned[c] = (h.pinned[c] || 0) + 1;
    }
    for (const n of needs) {
      const r = R.get(n);
      r.used++;
      for (const q of r.quiet) quiet.add(q);
    }
    if (j.folderLock) folders.add(j.dir);
  }
  return { grants, reasons, stop, quiet };
}

// ---- what can never be ----
// place() says why a job waits; these say when waiting is no use: the settings as
// they are (and a host's memory, once it has reported it) rule it out for good. A
// drained, paused, full or silent host only makes it wait. place() uses the same
// checks, so the two agree.

export const MAY_NOT_LEAVE = 'it may not leave the main host';

// why a worker (not the main host) can never take job j, or null
export function workerNever(h, j) {
  // queued without --remote-ok: never elsewhere, not even when moved there
  if (!j.remoteOk) return MAY_NOT_LEAVE;
  if (h.projects && !h.projects.includes(j.project)) return `${h.name} takes only ${h.projects.join(', ')}`;
  if (h.tags && !(j.tags || []).some(t => h.tags.includes(t))) return `${h.name} takes only jobs tagged ${h.tags.join(' or ')}`;
  if (h.copy) {
    // a copy worker gets a repository's tracked files: the job must be in one, under its shares
    if (!j.gitTop || !under(j.gitTop, h.shares)) return `${h.name} takes only jobs in a git repository under ${(h.shares || []).join(', ')}`;
  } else if (!j.dir || !under(j.dir, h.shares)) return `${h.name} does not share ${j.dir}`;
  return null;
}

// a job whose memory cap is more than the host has, less what it holds back
// (total: the host's memory, or null when it has not said)
// (total: the host's memory, as it reports it now, else as it last reported it;
// h.memAge: how many seconds ago that was, when it is not a fresh report)
export function tooSmall(h, j, total = h.memTotal ?? h.memKnown) {
  const cap = j.kind === 'hold' ? 0 : j.mem ?? h.mem ?? 0;
  if (!cap || total == null) return null;
  if (cap <= total - (h.memReserve || 0)) return null;
  const old = h.memTotal == null && h.memAge != null ? ` (it had ${sizeText(total)} when it last reported, ${age(h.memAge)} ago)` : '';
  return `${h.name} is too small for its ${sizeText(cap)} of memory${old}`;
}

// why host h can never take job j, or null (its memory: memTotal or memKnown, if ever reported)
export function hostNever(h, j) {
  return (!h.main && workerNever(h, j)) || tooSmall(h, j);
}

// the host its resources tie it to: a name, '!' for two different ones, or null
function boundHost(j, R) {
  let bound = null;
  for (const n of j.needs || []) {
    const r = R.get(n);
    if (!r?.host) continue;
    if (bound && bound !== r.host) return '!';
    bound = r.host;
  }
  return bound;
}

// Why job j can never run, with these hosts and resources, or null when some host
// could take it some day. hosts: { name, main, shares, copy, projects, tags, mem,
// memReserve, memTotal }; resources: { name, host }.
export function cannotEver({ hosts, resources }, j) {
  if (j.kind === 'hold') return null;
  const R = new Map(resources.map(r => [r.name, r]));
  const unknown = (j.needs || []).filter(n => !R.has(n));
  if (unknown.length) return `no such resource: ${unknown.join(', ')}`;
  const bound = boundHost(j, R);
  if (bound === '!') return 'its resources are on different hosts';
  const targets = [...new Set([j.movedTo, j.onlyHost, bound].filter(Boolean))];
  if (targets.length > 1) return `it may only run on ${targets.join(' and ')}`;
  const pool = targets.length ? hosts.filter(h => h.name === targets[0]) : hosts;
  if (!pool.length) return targets.length ? `no such host: ${targets[0]}` : 'there are no hosts';
  const no = pool.map(h => hostNever(h, j));
  if (no.some(x => !x)) return null;
  if (no.length === 1) return no[0];
  const said = [...new Set(no.filter(x => x !== MAY_NOT_LEAVE))];
  return `no host can ever run it: ${said.join('; ')}${said.length < no.length ? `; and ${MAY_NOT_LEAVE} (it was queued without --remote-ok)` : ''}`;
}

// The hosts a waiting job could use if it were not pinned (--host, a move): those
// its resources do not rule out, and that could take it some day.
export function couldUse({ hosts, resources }, j) {
  const R = new Map(resources.map(r => [r.name, r]));
  const bound = boundHost(j, R);
  if (bound === '!') return [];
  return hosts.filter(h => (!bound || h.name === bound) && !hostNever(h, j));
}

// What to keep free for a job: a quarter more than its last good runs used, or,
// when it has none, its whole cap. (The cap holds either way.)
export function expects(cap, usual) {
  if (!cap) return 0;
  return usual ? Math.min(cap, Math.max(usual * 1.25, 256 * 2 ** 20)) : cap;
}

// What a job that runs is taken to grow to. One nothing is known of, under a cap it
// did not ask for, counts for half of it: few come near, and were every one kept its
// whole cap, slots would stand idle. One that has run GROWN_AFTER (5 minutes) counts
// for twice the most it has used so far (512 MB at least), if that is less: a job
// that has used 250 MB for an hour is not kept 3 GB, while others wait for it.
export const GROWN_AFTER = 5 * 60e3;
export function grows(cap, j, now = null) {
  const kept = j.usualMem || j.mem ? expects(cap, j.usualMem) : (cap || 0) / 2;
  if (now == null || !j.startedAt || now - j.startedAt < GROWN_AFTER || !j.peakMem) return kept;
  return Math.min(kept, Math.max(2 * j.peakMem, 512 * 2 ** 20));
}

// What the running jobs on a host are kept to grow into (a job waiting on jobs of its own
// lends its room to them): as place() counts it, for the page
export function memKept(jobs, host, now = null) {
  const parents = new Set(jobs.filter(j => j.parent).map(j => j.parent));
  let n = 0;
  for (const j of jobs) {
    if (j.host !== host || (j.state !== 'granted' && j.state !== 'running') || j.kind === 'hold' || parents.has(j.id)) continue;
    n += Math.max(0, grows(j.cap, onHost(j, host), now) - (j.used || 0));
  }
  return n;
}

// Is there memory on this host for the job, with every job there free to grow to
// what is kept for it? Why not, or null when there is (or nothing is known of it).
export function memRoom(h, j) {
  const cap = j.kind === 'hold' ? 0 : j.mem ?? h.mem ?? 0;
  const small = tooSmall(h, j);     // (also from what it said before a restart, before it reports again)
  if (small) return small;
  if (!cap || h.memAvail == null) return null;
  const reserve = h.memReserve || 0;
  // one never run before starts with room for half its cap (a cap is a limit, not a
  // measure: few come near it); once running it is kept all of a cap it asked for until
  // it has shown what it uses (grows), so the next ones still count it in full
  const need = j.usualMem ? expects(cap, j.usualMem) : cap / 2;
  const free = h.memAvail + (h.memOver || 0) - reserve - (h.promised || 0);
  if (need <= free) return null;
  // how that comes about: what is free, and what running jobs may still grow into
  const keeps = [...(h.keeps || [])].sort((a, b) => b.bytes - a.bytes);
  const who = keeps.slice(0, 3).map(k => `${k.id} (${sizeText(k.bytes)})`).join(', ') + (keeps.length > 3 ? ` and ${keeps.length - 3} more` : '');
  const parts = [`${sizeText(h.memAvail)} free`];
  if (h.memOver) parts.push(`${sizeText(h.memOver)} its swap may carry`);
  let how = parts.join(' and ');
  const less = [];
  if (h.promised) less.push(`${sizeText(h.promised)} kept for ${who} to grow into`);
  if (reserve) less.push(`${sizeText(reserve)} held back`);
  if (less.length) how += `, less ${less.join(' and ')}`;
  const whole = j.usualMem ? `: its last good runs used up to ${sizeText(j.usualMem)}` : ' (half its cap: no good run of it yet)';
  return `${h.name} has ${sizeText(Math.max(0, free))} of memory to give, and it needs ${sizeText(need)}${whole}. Of ${how}`;
}

// what of the job's heavy use this host is slow at (the main host never counts as slow)
// load per processor past which a host that runs jobs takes no new one
export const loadMax = h => h.loadMax ?? 1;
export function overloaded(h) {
  return h.running > 0 && !!h.cpus && Array.isArray(h.load) && h.load[0] > h.cpus * loadMax(h);
}

export function slowFor(h, j) {
  if (h.main) return [];
  const mirrored = h.mirror && j.gitTop;
  return (j.heavy || []).filter(x => (h.slow || []).includes(x) && !(x === 'network' && mirrored));
}

// Room on a host's processors: its Argus jobs' cores, plus what is busy outside
// Argus, plus this job's, must fit (with `overcommit` to spare, default 1). A
// host running no Argus job always takes one, so nothing waits for ever.
export function cpuOk(h, j) {
  if (h.busy == null || !h.cpus) return true;
  if (h.running === 0) return true;
  const outside = Math.max(0, h.busy - h.argusCores);
  return outside + h.argusCores + coresOf(j, h) <= h.cpus + (h.overcommit ?? 1);
}

// ---- history, by host ----
// A job's usual time, memory, processors and quiet stretch (coord.mjs pastOf) are
// kept for every host it ran on (j.hostPast) and over all of them (j.typical, ...).
// On one host its own runs there say what it does; where they say nothing yet, its
// runs elsewhere do, unscaled (Argus has no measure of how much faster one host is),
// and <field>From names the hosts they ran on. A record from before hostPast was kept
// has only the overall figures, with no From.
const PAST = ['typical', 'usualMem', 'usualCores', 'usualQuiet'];
export function pastOn(j, host) {
  const out = {}, hp = j.hostPast;
  for (const f of PAST) {
    const mine = host && hp ? hp[host]?.[f] : null;
    if (mine != null || !hp || !host) { out[f] = mine ?? j[f] ?? null; out[`${f}From`] = null; continue; }
    out[f] = j[f] ?? null;
    const from = Object.keys(hp).filter(n => n !== host && hp[n]?.[f] != null);
    out[`${f}From`] = out[f] != null && from.length ? from : null;
  }
  return out;
}

// the job as the placer sees it on one host: its memory and processors from its runs there
export function onHost(j, host) {
  if (!j.hostPast || !host) return j;
  const p = pastOn(j, host);
  return { ...j, usualMem: p.usualMem, usualCores: p.usualCores };
}
