// SQLite, through Node's own node:sqlite (Node 22.13 or later): one file, no
// server, no extra package. Times are integers (ms); JSON columns are text.
// argusd and `argusd admin` may use the file at once: WAL, and a busy timeout.
import fs from 'node:fs';
import path from 'node:path';
import { QueuedStore, jobRecord, recordToJob, LIVE_STATES } from './base.mjs';
import { keyOf } from '../jobkey.mjs';

// each entry once, in order; PRAGMA user_version counts how many have run
const SCHEMA = [
  `create table jobs (
     id text primary key, seq integer not null, kind text not null default 'run', project text, label text, dir text,
     argv text, needs text not null default '[]', spec text not null default '{}', client text not null default '{}',
     state text not null, host text, slot_index integer, moved_to text, reason text, rc integer, note text,
     created_at integer not null, granted_at integer, started_at integer, ended_at integer);
   create index jobs_state on jobs (state);
   create index jobs_ended on jobs (ended_at);
   create index jobs_project on jobs (project, argv, ended_at);
   create table events (id integer primary key autoincrement, at integer not null, job_id text, host text, kind text not null, text text not null);
   create index events_at on events (at);
   create table hosts (name text primary key, state text not null default 'active', updated_at integer, updated_by text);
   create table samples (host text not null, at integer not null, cpus integer, busy real, argus real, load1 real,
     mem_total integer, mem_avail integer, primary key (host, at));
   create table tokens (id integer primary key autoincrement, name text not null, hash text not null unique,
     created_at integer not null, last_used integer);
   create table sessions (hash text primary key, created_at integer not null, expires_at integer not null);
   create table login_links (hash text primary key, expires_at integer not null, used_at integer);`,
  // what a job is, for its history (jobkey.mjs): filled in for older rows by init()
  `alter table jobs add column job_key text;
   create index jobs_key on jobs (project, job_key, ended_at);`,
  // each host's memory as it last reported it
  `create table host_mem (name text primary key, total integer not null, at integer not null);`,
];

const live = LIVE_STATES.map(s => `'${s}'`).join(',');

export async function openSqlite(file) {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return new SqliteStore(new DatabaseSync(file), `sqlite:${file}`);
}

export class SqliteStore extends QueuedStore {
  constructor(db, name = 'sqlite') {
    super();
    this.db = db;
    this.name = name;
    this.stmts = new Map();
  }

  // a statement, prepared once
  st(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  run(sql, ...p) { return this.st(sql).run(...p); }
  all(sql, ...p) { return this.st(sql).all(...p); }
  get(sql, ...p) { return this.st(sql).get(...p); }

  permanent(e) { return !/busy|locked/i.test(e.message); }

  async init() {
    this.db.exec('pragma busy_timeout = 5000');
    try { this.db.exec('pragma journal_mode = wal'); } catch {}
    this.db.exec('pragma synchronous = normal');
    this.db.exec('begin immediate');
    try {
      let v = this.db.prepare('pragma user_version').get().user_version;
      for (; v < SCHEMA.length; v++) this.db.exec(SCHEMA[v]);
      this.db.exec(`pragma user_version = ${SCHEMA.length}`);
      for (const r of this.all('select id, argv from jobs where job_key is null and argv is not null')) {
        this.run('update jobs set job_key = ? where id = ?', keyOf(JSON.parse(r.argv)), r.id);
      }
      this.db.exec('commit');
    } catch (e) {
      this.db.exec('rollback');
      throw new Error(`sqlite schema: ${e.message}`);
    }
  }

  async close() { this.db.close(); }

  saveJob(j) {
    const r = jobRecord(j);
    this.write(() => this.run(`insert into jobs (id, seq, kind, project, label, dir, argv, needs, spec, client, state, host,
        slot_index, moved_to, reason, rc, note, created_at, granted_at, started_at, ended_at, job_key)
      values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      on conflict (id) do update set state=excluded.state, host=excluded.host, slot_index=excluded.slot_index,
        moved_to=excluded.moved_to, reason=excluded.reason, rc=excluded.rc, note=excluded.note, granted_at=excluded.granted_at,
        started_at=excluded.started_at, ended_at=excluded.ended_at, spec=excluded.spec`,
    r.id, r.seq, r.kind, r.project, r.label, r.dir, JSON.stringify(r.argv), JSON.stringify(r.needs), JSON.stringify(r.spec),
    JSON.stringify(r.client), r.state, r.host, r.slotIndex, r.movedTo, r.reason, r.rc, r.note,
    r.createdAt, r.grantedAt, r.startedAt, r.endedAt, r.key));
  }

  event(e) {
    this.write(() => this.run('insert into events (at, job_id, host, kind, text) values (?,?,?,?,?)',
      e.at, e.jobId || null, e.host || null, e.kind, e.text));
  }

  setHostState(name, state, by, at = Date.now()) {
    this.write(() => this.run(`insert into hosts (name, state, updated_at, updated_by) values (?,?,?,?)
      on conflict (name) do update set state=excluded.state, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
    name, state, at, by || null));
  }

  setHostMem(name, total, at = Date.now()) {
    this.write(() => this.run(`insert into host_mem (name, total, at) values (?,?,?)
      on conflict (name) do update set total=excluded.total, at=excluded.at`, name, total, at));
  }

  sample(s) {
    this.write(() => this.run(`insert into samples (host, at, cpus, busy, argus, load1, mem_total, mem_avail) values (?,?,?,?,?,?,?,?)
      on conflict do nothing`, s.host, s.at, s.cpus ?? null, s.busy ?? null, s.argus ?? null, s.load1 ?? null, s.memTotal ?? null, s.memAvail ?? null));
  }

  touchToken(hash, at = Date.now()) { this.write(() => this.run('update tokens set last_used = ? where hash = ?', at, hash)); }

  prune(days = 30, now = Date.now()) {
    this.write(() => {
      this.run('delete from samples where at < ?', now - days * 86400e3);
      this.run('delete from events where at < ?', now - days * 6 * 86400e3);
      this.run('delete from sessions where expires_at < ?', now);
      this.run('delete from login_links where expires_at < ?', now);
    });
  }

  async load() {
    const jobs = this.all(`select * from jobs where state in (${live}) order by seq`).map(rowToJob);
    const recent = this.all(`select * from jobs where state not in (${live}) order by ended_at desc nulls last limit 200`).map(rowToJob);
    const hosts = this.all('select name, state from hosts').map(r => ({ name: r.name, state: r.state }));
    const hostMem = this.all('select name, total, at from host_mem').map(r => ({ name: r.name, total: Number(r.total), at: Number(r.at) }));
    const events = this.all('select * from events order by id desc limit 200')
      .map(e => ({ at: e.at, jobId: e.job_id, host: e.host, kind: e.kind, text: e.text })).reverse();
    const seq = Number(this.get('select coalesce(max(seq), 0) as n from jobs').n);
    return { jobs, recent, hosts, hostMem, events, seq };
  }

  async runs(project, key, n = 10) {
    return this.all(`select * from jobs where project = ? and job_key = ? and state = 'done'
      order by ended_at desc limit ?`, project, key, n).map(rowToJob);
  }

  async findToken(hash) {
    const r = this.get('select name from tokens where hash = ?', hash);
    return r ? { name: r.name } : null;
  }

  async addToken(name, hash, at = Date.now()) { this.run('insert into tokens (name, hash, created_at) values (?,?,?)', name, hash, at); }

  async listTokens() {
    return this.all('select name, created_at, last_used from tokens order by id')
      .map(r => ({ name: r.name, createdAt: r.created_at, lastUsed: r.last_used ?? null }));
  }

  async revokeTokens(name) { return Number(this.run('delete from tokens where name = ?', name).changes); }

  async findSession(hash, now = Date.now()) {
    const r = this.get('select expires_at from sessions where hash = ? and expires_at > ?', hash, now);
    return r ? r.expires_at : null;
  }

  async addSession(hash, expiresAt, at = Date.now()) {
    this.run('insert into sessions (hash, created_at, expires_at) values (?,?,?)', hash, at, expiresAt);
  }

  async deleteSession(hash) { this.run('delete from sessions where hash = ?', hash); }

  async addLoginLink(hash, expiresAt) { this.run('insert into login_links (hash, expires_at) values (?,?)', hash, expiresAt); }

  async useLoginLink(hash, now = Date.now()) {
    return Number(this.run('update login_links set used_at = ? where hash = ? and used_at is null and expires_at > ?', now, hash, now).changes) > 0;
  }
}

function rowToJob(r) {
  const j = v => (v == null ? null : JSON.parse(v));
  return recordToJob({
    id: r.id, seq: Number(r.seq), kind: r.kind, project: r.project, label: r.label, dir: r.dir,
    argv: j(r.argv), key: r.job_key ?? undefined, needs: j(r.needs), spec: j(r.spec), client: j(r.client), state: r.state, host: r.host,
    slotIndex: r.slot_index, movedTo: r.moved_to, reason: r.reason, rc: r.rc, note: r.note,
    createdAt: r.created_at, grantedAt: r.granted_at, startedAt: r.started_at, endedAt: r.ended_at,
  });
}
