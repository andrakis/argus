// A JSON text file: no database at all. Everything lives in memory; each change
// is appended to the file as one line of JSON, and the file is rewritten from
// memory (compacted) once it has grown. Meant for small setups: it keeps the
// last 2000 ended jobs, and prune() drops old events and samples as the others do.
//
// argusd and `argusd admin` (a new token, a login link) may both write it: a
// lock file serialises appends, and each reads what the other appended before
// it answers a login question or writes.
import fs from 'node:fs';
import path from 'node:path';
import { QueuedStore, jobRecord, recordToJob, LIVE_STATES } from './base.mjs';
import { keyFor } from '../jobkey.mjs';

const LIVE = new Set(LIVE_STATES);
const KEEP_ENDED = 2000;
const COMPACT_LINES = 50000;

export async function openJson(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return new JsonStore(file);
}

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class JsonStore extends QueuedStore {
  constructor(file) {
    super();
    this.file = file;
    this.name = `json:${file}`;
    this.reset();
  }

  reset() {
    this.jobs = new Map();        // id -> record (jobRecord shape)
    this.events = [];             // { id, at, jobId, host, kind, text }
    this.hosts = new Map();       // name -> { state, at, by }
    this.hostMem = new Map();     // name -> { total, at }
    this.samples = [];
    this.tokens = new Map();      // hash -> { id, name, createdAt, lastUsed }
    this.sessions = new Map();    // hash -> { createdAt, expiresAt }
    this.links = new Map();       // hash -> { expiresAt, usedAt }
    this.nextEvent = 1;
    this.nextToken = 1;
    this.lines = 0;
    this.offset = 0;              // bytes of the file applied so far
    this.ino = null;
  }

  // ---- the file ----------------------------------------------------------

  apply(rec) {
    switch (rec.t) {
      case 'job': this.jobs.set(rec.v.id, rec.v); break;
      case 'event': this.events.push(rec.v); this.nextEvent = Math.max(this.nextEvent, rec.v.id + 1); break;
      case 'host': this.hosts.set(rec.name, { state: rec.state, at: rec.at, by: rec.by }); break;
      case 'hostMem': this.hostMem.set(rec.name, { total: rec.total, at: rec.at }); break;
      case 'sample': this.samples.push(rec.v); break;
      case 'token': this.tokens.set(rec.hash, { id: rec.id, name: rec.name, createdAt: rec.at, lastUsed: rec.lastUsed ?? null }); this.nextToken = Math.max(this.nextToken, rec.id + 1); break;
      case 'tokenUsed': { const t = this.tokens.get(rec.hash); if (t) t.lastUsed = rec.at; break; }
      case 'revoke': for (const [h, t] of this.tokens) if (t.name === rec.name) this.tokens.delete(h); break;
      case 'session': this.sessions.set(rec.hash, { createdAt: rec.at, expiresAt: rec.expiresAt }); break;
      case 'logout': this.sessions.delete(rec.hash); break;
      case 'link': this.links.set(rec.hash, { expiresAt: rec.expiresAt, usedAt: rec.usedAt ?? null }); break;
      case 'linkUsed': { const l = this.links.get(rec.hash); if (l) l.usedAt = rec.at; break; }
      case 'prune': this.dropOld(rec.now, rec.days); break;
      default: break;    // a later version's record: ignored
    }
    this.lines++;
  }

  // what the file holds beyond what we have read; all of it if it was rewritten
  catchUp() {
    let st;
    try { st = fs.statSync(this.file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (this.ino !== null && (st.ino !== this.ino || st.size < this.offset)) this.reset();
    this.ino = st.ino;
    if (st.size <= this.offset) return;
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(st.size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      const text = buf.toString('utf8');
      const end = text.lastIndexOf('\n') + 1;     // a line still being written waits for next time
      for (const line of text.slice(0, end).split('\n')) {
        if (!line) continue;
        try { this.apply(JSON.parse(line)); } catch { /* a torn line from a crash: skipped */ }
      }
      this.offset += Buffer.byteLength(text.slice(0, end));
    } finally { fs.closeSync(fd); }
  }

  // one writer at a time, across processes
  locked(fn) {
    const lock = `${this.file}.lock`;
    const until = Date.now() + 10000;
    for (;;) {
      try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmSync(lock, { force: true }); } catch {}
        if (Date.now() > until) throw new Error(`${lock} is held`);
        sleepSync(20);
      }
    }
    try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
  }

  // apply records here and append them there
  append(...recs) {
    this.locked(() => {
      this.catchUp();
      for (const r of recs) this.apply(r);
      const text = recs.map(r => JSON.stringify(r)).join('\n') + '\n';
      fs.appendFileSync(this.file, text);
      const st = fs.statSync(this.file);
      this.ino = st.ino;
      this.offset = st.size;
      if (this.lines > COMPACT_LINES) this.compactLocked();
    });
  }

  // the file rewritten from memory: one line per thing that still matters
  compactLocked() {
    const recs = [];
    for (const v of this.jobs.values()) recs.push({ t: 'job', v });
    for (const v of this.events) recs.push({ t: 'event', v });
    for (const [name, h] of this.hosts) recs.push({ t: 'host', name, state: h.state, at: h.at, by: h.by });
    for (const [name, m] of this.hostMem) recs.push({ t: 'hostMem', name, total: m.total, at: m.at });
    for (const v of this.samples) recs.push({ t: 'sample', v });
    for (const [hash, t] of this.tokens) recs.push({ t: 'token', hash, id: t.id, name: t.name, at: t.createdAt, lastUsed: t.lastUsed });
    for (const [hash, s] of this.sessions) recs.push({ t: 'session', hash, at: s.createdAt, expiresAt: s.expiresAt });
    for (const [hash, l] of this.links) recs.push({ t: 'link', hash, expiresAt: l.expiresAt, usedAt: l.usedAt });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, recs.map(r => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : ''), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    const st = fs.statSync(this.file);
    this.ino = st.ino;
    this.offset = st.size;
    this.lines = recs.length;
  }

  dropOld(now, days) {
    this.samples = this.samples.filter(s => s.at >= now - days * 86400e3);
    this.events = this.events.filter(e => e.at >= now - days * 6 * 86400e3);
    for (const [h, s] of this.sessions) if (s.expiresAt < now) this.sessions.delete(h);
    for (const [h, l] of this.links) if (l.expiresAt < now) this.links.delete(h);
    const ended = [...this.jobs.values()].filter(j => !LIVE.has(j.state)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (const j of ended.slice(KEEP_ENDED)) this.jobs.delete(j.id);
  }

  // ---- the store ---------------------------------------------------------

  async init() {
    this.locked(() => {
      if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, '', { mode: 0o600 });
      // a line cut off by a crash ends here, so the next record starts a line of its own
      const size = fs.statSync(this.file).size;
      if (size) {
        const fd = fs.openSync(this.file, 'r');
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, size - 1);
        fs.closeSync(fd);
        if (b[0] !== 10) fs.appendFileSync(this.file, '\n');
      }
      this.catchUp();
    });
  }

  async close() {}

  saveJob(j) { const v = jobRecord(j); this.write(() => this.append({ t: 'job', v })); }

  event(e) {
    this.write(() => this.locked(() => {
      this.catchUp();
      const v = { id: this.nextEvent, at: e.at, jobId: e.jobId || null, host: e.host || null, kind: e.kind, text: e.text };
      this.apply({ t: 'event', v });
      fs.appendFileSync(this.file, JSON.stringify({ t: 'event', v }) + '\n');
      const st = fs.statSync(this.file);
      this.offset = st.size;
      this.ino = st.ino;
    }));
  }

  setHostState(name, state, by, at = Date.now()) { this.write(() => this.append({ t: 'host', name, state, at, by: by || null })); }
  setHostMem(name, total, at = Date.now()) { this.write(() => this.append({ t: 'hostMem', name, total, at })); }

  sample(s) {
    const v = { host: s.host, at: s.at, cpus: s.cpus ?? null, busy: s.busy ?? null, argus: s.argus ?? null, load1: s.load1 ?? null, memTotal: s.memTotal ?? null, memAvail: s.memAvail ?? null };
    this.write(() => { if (!this.samples.some(x => x.host === v.host && x.at === v.at)) this.append({ t: 'sample', v }); });
  }

  touchToken(hash, at = Date.now()) { this.write(() => this.append({ t: 'tokenUsed', hash, at })); }

  prune(days = 30, now = Date.now()) {
    this.write(() => this.locked(() => { this.catchUp(); this.dropOld(now, days); this.compactLocked(); }));
  }

  async load() {
    this.catchUp();
    const all = [...this.jobs.values()];
    const jobs = all.filter(j => LIVE.has(j.state)).sort((a, b) => a.seq - b.seq).map(recordToJob);
    const recent = all.filter(j => !LIVE.has(j.state))
      .sort((a, b) => (b.endedAt ?? -Infinity) - (a.endedAt ?? -Infinity)).slice(0, 200).map(recordToJob);
    const hosts = [...this.hosts].map(([name, h]) => ({ name, state: h.state }));
    const hostMem = [...this.hostMem].map(([name, m]) => ({ name, total: m.total, at: m.at }));
    const events = [...this.events].sort((a, b) => a.id - b.id).slice(-200).map(({ id, ...e }) => e);
    const seq = all.reduce((m, j) => Math.max(m, j.seq || 0), 0);
    return { jobs, recent, hosts, hostMem, events, seq };
  }

  async runs(project, key, n = 10) {
    this.catchUp();
    return [...this.jobs.values()]
      .filter(j => j.project === project && j.state === 'done' && keyFor(j) === key)
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, n).map(recordToJob);
  }

  async findToken(hash) { this.catchUp(); const t = this.tokens.get(hash); return t ? { name: t.name } : null; }

  async addToken(name, hash, at = Date.now()) {
    this.locked(() => {
      this.catchUp();
      if (this.tokens.has(hash)) throw new Error('that token already exists');
      const rec = { t: 'token', hash, id: this.nextToken, name, at };
      this.apply(rec);
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
      this.offset = fs.statSync(this.file).size;
    });
  }

  async listTokens() {
    this.catchUp();
    return [...this.tokens.values()].sort((a, b) => a.id - b.id).map(t => ({ name: t.name, createdAt: t.createdAt, lastUsed: t.lastUsed }));
  }

  async revokeTokens(name) {
    this.catchUp();
    const n = [...this.tokens.values()].filter(t => t.name === name).length;
    if (n) this.append({ t: 'revoke', name });
    return n;
  }

  async findSession(hash, now = Date.now()) {
    this.catchUp();
    const s = this.sessions.get(hash);
    return s && s.expiresAt > now ? s.expiresAt : null;
  }

  async addSession(hash, expiresAt, at = Date.now()) { this.append({ t: 'session', hash, at, expiresAt }); }
  async deleteSession(hash) { this.append({ t: 'logout', hash }); }
  async addLoginLink(hash, expiresAt) { this.append({ t: 'link', hash, expiresAt }); }

  async useLoginLink(hash, now = Date.now()) {
    return this.locked(() => {
      this.catchUp();
      const l = this.links.get(hash);
      if (!l || l.usedAt != null || l.expiresAt <= now) return false;
      const rec = { t: 'linkUsed', hash, at: now };
      this.apply(rec);
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
      this.offset = fs.statSync(this.file).size;
      return true;
    });
  }
}
