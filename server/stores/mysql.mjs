// MySQL or MariaDB, through mysql2 (an optional package, loaded only for this
// store). One schema for both: times are BIGINT milliseconds, JSON is text, and
// insert-or-update is ON DUPLICATE KEY UPDATE with VALUES(), which both know.
import crypto from 'node:crypto';
import { QueuedStore, jobRecord, recordToJob, LIVE_STATES } from './base.mjs';
import { keyOf } from '../jobkey.mjs';

const SCHEMA = [
  [
    `create table if not exists jobs (
      id varchar(64) primary key, seq bigint not null, kind varchar(16) not null, project varchar(255), label text,
      dir text, argv longtext, needs text, spec longtext, client text, state varchar(16) not null, host varchar(255),
      slot_index int, moved_to varchar(255), reason text, rc int, note text,
      created_at bigint not null, granted_at bigint, started_at bigint, ended_at bigint,
      argv_key char(64),
      index jobs_state (state), index jobs_ended (ended_at), index jobs_typical (project, argv_key, ended_at))`,
    `create table if not exists events (id bigint auto_increment primary key, at bigint not null, job_id varchar(64),
      host varchar(255), kind varchar(32) not null, message text not null, index events_at (at))`,
    `create table if not exists hosts (name varchar(255) primary key, state varchar(16) not null, updated_at bigint, updated_by varchar(255))`,
    `create table if not exists samples (host varchar(255) not null, at bigint not null, cpus int, busy double, argus double,
      load1 double, mem_total bigint, mem_avail bigint, primary key (host, at))`,
    `create table if not exists tokens (id bigint auto_increment primary key, name varchar(255) not null,
      hash char(64) not null unique, created_at bigint not null, last_used bigint)`,
    `create table if not exists sessions (hash char(64) primary key, created_at bigint not null, expires_at bigint not null)`,
    `create table if not exists login_links (hash char(64) primary key, expires_at bigint not null, used_at bigint)`,
  ],
  // what a job is, for its history (jobkey.mjs), as a hash: filled in for older rows by init()
  [
    'alter table jobs add column job_key char(64)',
    'create index jobs_key on jobs (project, job_key, ended_at)',
  ],
  // each host's memory as it last reported it
  [
    'create table if not exists host_mem (name varchar(255) primary key, total bigint not null, at bigint not null)',
  ],
];

const sha = s => (s == null ? null : crypto.createHash('sha256').update(s).digest('hex'));

const live = LIVE_STATES.map(s => `'${s}'`).join(',');

// url: mysql://user:password@host:port/database (mariadb:// too), with, if needed:
//   ?ssl=true          an encrypted connection, the server's certificate checked
//   ?ssl=insecure      encrypted, its certificate not checked (a self-signed one)
//   ?allowPublicKeyRetrieval=true   MySQL 8's default login over a plain connection
//   ?socket=/run/mysqld/mysqld.sock
// (MySQL 8 logs in with caching_sha2_password, which over a plain TCP connection
// needs one of the first three; MariaDB and a local socket need none.)
export async function openMysql(url) {
  const mysql = await import('mysql2/promise').catch(() => {
    throw new Error('the MySQL/MariaDB store needs the mysql2 package: pnpm install (or npm install mysql2) in Argus\'s folder');
  });
  const u = new URL(url.replace(/^mariadb:/, 'mysql:'));
  const pool = mysql.createPool({
    host: u.hostname || 'localhost', port: Number(u.port || 3306), user: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''), database: u.pathname.replace(/^\//, '') || 'argus',
    socketPath: u.searchParams.get('socket') || undefined, connectionLimit: 4, supportBigNumbers: true, bigNumberStrings: false,
    ssl: { true: {}, required: {}, insecure: { rejectUnauthorized: false } }[u.searchParams.get('ssl')] || undefined,
    allowPublicKeyRetrieval: u.searchParams.get('allowPublicKeyRetrieval') === 'true',
  });
  return new MysqlStore(pool, url.replace(/\/\/[^@/]*@/, '//…@'));
}

export class MysqlStore extends QueuedStore {
  constructor(pool, name = 'mysql') {
    super();
    this.pool = pool;
    this.name = name;
  }

  async q(sql, params = []) { const [rows] = await this.pool.query(sql, params); return rows; }
  permanent(e) { return /ER_PARSE|ER_BAD_FIELD|ER_NO_SUCH_TABLE|ER_DUP_ENTRY|ER_TRUNCATED|ER_DATA_TOO_LONG/.test(e.code || ''); }

  // the schema, each step once; a named lock keeps argusd and `argusd admin` from doing it together
  async init() {
    const c = await this.pool.getConnection();
    try {
      await c.query("select get_lock('argus_schema', 60)");
      await c.query('create table if not exists argus_schema (version int not null)');
      const [rows] = await c.query('select version from argus_schema');
      let v = rows.length ? Number(rows[0].version) : 0;
      if (!rows.length) await c.query('insert into argus_schema (version) values (0)');
      for (; v < SCHEMA.length; v++) {
        for (const s of SCHEMA[v]) await c.query(s);
        await c.query('update argus_schema set version = ?', [v + 1]);
      }
      const [old] = await c.query('select id, argv from jobs where job_key is null and argv is not null');
      for (const r of old) await c.query('update jobs set job_key = ? where id = ?', [sha(keyOf(JSON.parse(r.argv))), r.id]);
    } finally {
      await c.query("select release_lock('argus_schema')").catch(() => {});
      c.release();
    }
  }

  async close() { await this.pool.end(); }

  saveJob(j) {
    const r = jobRecord(j);
    this.write(() => this.q(`insert into jobs (id, seq, kind, project, label, dir, argv, needs, spec, client, state, host,
        slot_index, moved_to, reason, rc, note, created_at, granted_at, started_at, ended_at, argv_key, job_key)
      values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, sha2(?, 256), ?)
      on duplicate key update state=values(state), host=values(host), slot_index=values(slot_index), moved_to=values(moved_to),
        reason=values(reason), rc=values(rc), note=values(note), granted_at=values(granted_at), started_at=values(started_at),
        ended_at=values(ended_at), spec=values(spec)`,
    [r.id, r.seq, r.kind, r.project, r.label, r.dir, JSON.stringify(r.argv), JSON.stringify(r.needs), JSON.stringify(r.spec),
      JSON.stringify(r.client), r.state, r.host, r.slotIndex, r.movedTo, r.reason, r.rc, r.note,
      r.createdAt, r.grantedAt, r.startedAt, r.endedAt, JSON.stringify(r.argv), sha(r.key)]));
  }

  event(e) {
    this.write(() => this.q('insert into events (at, job_id, host, kind, message) values (?,?,?,?,?)',
      [e.at, e.jobId || null, e.host || null, e.kind, e.text]));
  }

  setHostState(name, state, by, at = Date.now()) {
    this.write(() => this.q(`insert into hosts (name, state, updated_at, updated_by) values (?,?,?,?)
      on duplicate key update state=values(state), updated_at=values(updated_at), updated_by=values(updated_by)`,
    [name, state, at, by || null]));
  }

  setHostMem(name, total, at = Date.now()) {
    this.write(() => this.q(`insert into host_mem (name, total, at) values (?,?,?)
      on duplicate key update total=values(total), at=values(at)`, [name, total, at]));
  }

  sample(s) {
    this.write(() => this.q(`insert ignore into samples (host, at, cpus, busy, argus, load1, mem_total, mem_avail) values (?,?,?,?,?,?,?,?)`,
      [s.host, s.at, s.cpus ?? null, s.busy ?? null, s.argus ?? null, s.load1 ?? null, s.memTotal ?? null, s.memAvail ?? null]));
  }

  touchToken(hash, at = Date.now()) { this.write(() => this.q('update tokens set last_used = ? where hash = ?', [at, hash])); }

  prune(days = 30, now = Date.now()) {
    this.write(async () => {
      await this.q('delete from samples where at < ?', [now - days * 86400e3]);
      await this.q('delete from events where at < ?', [now - days * 6 * 86400e3]);
      await this.q('delete from sessions where expires_at < ?', [now]);
      await this.q('delete from login_links where expires_at < ?', [now]);
    });
  }

  async load() {
    const jobs = (await this.q(`select * from jobs where state in (${live}) order by seq`)).map(rowToJob);
    const recent = (await this.q(`select * from jobs where state not in (${live})
      order by ended_at is null, ended_at desc limit 200`)).map(rowToJob);
    const hosts = (await this.q('select name, state from hosts')).map(r => ({ name: r.name, state: r.state }));
    const hostMem = (await this.q('select name, total, at from host_mem')).map(r => ({ name: r.name, total: Number(r.total), at: Number(r.at) }));
    const events = (await this.q('select * from events order by id desc limit 200'))
      .map(e => ({ at: Number(e.at), jobId: e.job_id, host: e.host, kind: e.kind, text: e.message })).reverse();
    const seq = Number((await this.q('select coalesce(max(seq), 0) as n from jobs'))[0].n);
    return { jobs, recent, hosts, hostMem, events, seq };
  }

  async runs(project, key, n = 10) {
    return (await this.q(`select * from jobs where project = ? and job_key = ? and state = 'done'
      order by ended_at desc limit ?`, [project, sha(key), n])).map(rowToJob);
  }

  async findToken(hash) {
    const r = await this.q('select name from tokens where hash = ?', [hash]);
    return r.length ? { name: r[0].name } : null;
  }

  async addToken(name, hash, at = Date.now()) { await this.q('insert into tokens (name, hash, created_at) values (?,?,?)', [name, hash, at]); }

  async listTokens() {
    return (await this.q('select name, created_at, last_used from tokens order by id'))
      .map(r => ({ name: r.name, createdAt: Number(r.created_at), lastUsed: r.last_used == null ? null : Number(r.last_used) }));
  }

  async revokeTokens(name) { return (await this.q('delete from tokens where name = ?', [name])).affectedRows; }

  async findSession(hash, now = Date.now()) {
    const r = await this.q('select expires_at from sessions where hash = ? and expires_at > ?', [hash, now]);
    return r.length ? Number(r[0].expires_at) : null;
  }

  async addSession(hash, expiresAt, at = Date.now()) {
    await this.q('insert into sessions (hash, created_at, expires_at) values (?,?,?)', [hash, at, expiresAt]);
  }

  async deleteSession(hash) { await this.q('delete from sessions where hash = ?', [hash]); }

  async addLoginLink(hash, expiresAt) { await this.q('insert into login_links (hash, expires_at) values (?,?)', [hash, expiresAt]); }

  async useLoginLink(hash, now = Date.now()) {
    const r = await this.q('update login_links set used_at = ? where hash = ? and used_at is null and expires_at > ?', [now, hash, now]);
    return r.affectedRows > 0;
  }
}

function rowToJob(r) {
  const j = v => (v == null ? null : JSON.parse(v));
  const n = v => (v == null ? null : Number(v));
  return recordToJob({
    id: r.id, seq: Number(r.seq), kind: r.kind, project: r.project, label: r.label, dir: r.dir,
    argv: j(r.argv), needs: j(r.needs), spec: j(r.spec), client: j(r.client), state: r.state, host: r.host,
    slotIndex: r.slot_index, movedTo: r.moved_to, reason: r.reason, rc: r.rc, note: r.note,
    createdAt: n(r.created_at), grantedAt: n(r.granted_at), startedAt: n(r.started_at), endedAt: n(r.ended_at),
  });
}
