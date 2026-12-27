// What every store shares: the write queue, and how a job becomes a record.
//
// A store keeps the record of jobs, events, host states, samples and logins.
// The coordinator works from memory; the store is written through (queued,
// retried) and read at start. Every time is milliseconds since 1970.
//
//   init()                          make or update the schema
//   close()
//   queued, never awaited by the coordinator:
//     saveJob(j), event(e), setHostState(name, state, by, at), setHostMem(name, total, at), sample(s),
//     touchToken(hash, at), prune(days, now)
//   reads:
//     load() -> { jobs (live, by seq), recent (ended, newest first, 200),
//                 hosts [{ name, state }], hostMem [{ name, total, at }] (each host's memory as it
//                 last reported it), events (last 200, oldest first), seq }
//     runs(project, key, n) -> the last n ended ('done') runs of one job, newest
//                                first: its key is keyOf(argv) (jobkey.mjs)
//   logins (awaited):
//     findToken(hash) -> { name } | null
//     addToken(name, hash, at), listTokens() -> [{ name, createdAt, lastUsed }],
//     revokeTokens(name) -> count
//     findSession(hash, now) -> expiresAt | null
//     addSession(hash, expiresAt, at), deleteSession(hash)
//     addLoginLink(hash, expiresAt), useLoginLink(hash, now) -> true once
//   error (the last write's failure), pending (writes waiting), idle()
import { keyOf } from '../jobkey.mjs';

export class QueuedStore {
  constructor() {
    this.queue = [];
    this.error = null;
    this.flushing = false;
  }

  get pending() { return this.queue.length; }

  // fn: a write; it runs in order, and a failure keeps it (and the rest) to retry
  write(fn) {
    this.queue.push(fn);
    if (this.queue.length > 20000) this.queue.splice(0, this.queue.length - 20000);
    this.flush();
  }

  // a failure that retrying cannot fix (a bad statement): dropped, not retried
  permanent(e) { return false; }

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        try {
          await this.queue[0]();
          this.queue.shift();
          this.error = null;
        } catch (e) {
          this.error = e.message;
          if (this.permanent(e)) { console.error('argusd: dropped a write:', e.message); this.queue.shift(); continue; }
          setTimeout(() => this.flush(), 5000);
          return;
        }
      }
    } finally { this.flushing = false; }
  }

  async idle() { while (this.queue.length && !this.error) await new Promise(r => setTimeout(r, 10)); }
}

// the parts of a job that have no column of their own
export function specOf(j) {
  return {
    cores: j.cores, slot: j.slot, remoteOk: j.remoteOk, here: j.here, hangWarn: j.hangWarn, onlyHost: j.onlyHost, folderLock: j.folderLock, heavy: j.heavy,
    gitTop: j.gitTop, envPass: j.envPass, tags: j.tags, parent: j.parent,
    limit: j.limit, report: j.report, expiresAt: j.expiresAt, pid: j.pid, sid: j.sid, pstart: j.pstart,
    pin: j.pin, cancelledBy: j.cancelledBy, typical: j.typical,
    mem: j.mem, cap: j.cap, peakMem: j.peakMem, usualMem: j.usualMem, oom: j.oom,
    cpuSec: j.cpuSec, usualCores: j.usualCores, maxQuiet: j.maxQuiet, usualQuiet: j.usualQuiet, hostPast: j.hostPast,
  };
}

// a job as every store keeps it: plain values, times in ms
export function jobRecord(j) {
  return {
    id: j.id, seq: j.seq, kind: j.kind, project: j.project ?? null, label: j.label ?? null, dir: j.dir ?? null,
    argv: j.argv || null, key: j.key ?? keyOf(j.argv), needs: j.needs || [], spec: specOf(j), client: j.client || {},
    state: j.state, host: j.host ?? null, slotIndex: j.slotIndex ?? null, movedTo: j.movedTo ?? null,
    reason: j.reason ?? null, rc: j.rc ?? null, note: j.note ?? null,
    createdAt: j.createdAt, grantedAt: j.grantedAt ?? null, startedAt: j.startedAt ?? null, endedAt: j.endedAt ?? null,
  };
}

// and back: the job the coordinator works with
export function recordToJob(r) {
  const { spec, ...rest } = r;
  return { ...rest, needs: r.needs || [], client: r.client || {}, ...(spec || {}) };
}

export const LIVE_STATES = ['waiting', 'granted', 'running'];

export function median(values) {
  const v = values.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
}
