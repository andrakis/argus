// Postgres (or PGlite in the tests): `db` is anything with query(sql, params)
// -> { rows }. The schema is migrations/*.sql, each run once, in order.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueuedStore, jobRecord, recordToJob, LIVE_STATES } from './base.mjs';
import { keyOf } from '../jobkey.mjs';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

// url: postgres://... , or null for the PG* environment (PGHOST, PGDATABASE, ...)
export async function openPostgres(url) {
  const pg = (await import('pg').catch(() => {
    throw new Error('the Postgres store needs the pg package: pnpm install (or npm install pg) in Argus\'s folder');
  })).default;
  const pool = new pg.Pool(url ? { connectionString: url, max: 4 } : { max: 4 });
  pool.on('error', e => console.error('argusd: database:', e.message));
  return new PgStore(pool, url ? url.replace(/\/\/[^@/]*@/, '//…@') : 'postgres (PG* settings)');
}

const ts = ms => (ms == null ? null : new Date(ms));
const ms = v => (v == null ? null : new Date(v).getTime());
const live = LIVE_STATES.map(s => `'${s}'`).join(',');

export class PgStore extends QueuedStore {
  constructor(db, name = 'postgres') {
    super();
    this.db = db;
    this.name = name;
  }

  q(sql, params) { return this.db.query(sql, params); }
  permanent(e) { return /syntax|violates|invalid input|does not exist/.test(e.message); }

  // each schema file once, in order, each in a transaction; a lock keeps two
  // processes (argusd starting, an admin command) from running them at once
  async init() {
    const c = this.db.connect ? await this.db.connect() : this.db;
    try {
      await c.query('select pg_advisory_lock(7317001)');
      await c.query('create table if not exists migrations (name text primary key, at timestamptz not null default now())');
      const done = new Set((await c.query('select name from migrations')).rows.map(r => r.name));
      for (const f of fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
        if (done.has(f)) continue;
        const sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');
        const run = c.exec ? s => c.exec(s) : s => c.query(s);
        try {
          await run(`begin;\n${sql}\n;insert into migrations (name) values ('${f.replace(/'/g, "''")}');\ncommit;`);
        } catch (e) {
          await c.query('rollback').catch(() => {});
          throw new Error(`migration ${f}: ${e.message}`);
        }
      }
      // rows from before job_key: their keys, worked out here
      const old = (await c.query('select id, argv from jobs where job_key is null and argv is not null')).rows;
      for (let i = 0; i < old.length; i += 500) {
        const part = old.slice(i, i + 500);
        await c.query('update jobs set job_key = v.k from unnest($1::text[], $2::text[]) as v(id, k) where jobs.id = v.id',
          [part.map(r => r.id), part.map(r => keyOf(r.argv))]);
      }
    } finally {
      await c.query('select pg_advisory_unlock(7317001)').catch(() => {});
      if (c !== this.db) c.release();
    }
  }

  async close() { await (this.db.end?.() ?? this.db.close?.()); }

  saveJob(j) {
    const r = jobRecord(j);
    this.write(() => this.q(`insert into jobs (id, seq, kind, project, label, dir, argv, needs, spec, client, state, host, slot_index,
        moved_to, reason, rc, note, created_at, granted_at, started_at, ended_at, job_key)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      on conflict (id) do update set state=$11, host=$12, slot_index=$13, moved_to=$14, reason=$15, rc=$16, note=$17,
        granted_at=$19, started_at=$20, ended_at=$21, spec=$9`,
    [r.id, r.seq, r.kind, r.project, r.label, r.dir, JSON.stringify(r.argv), JSON.stringify(r.needs),
      JSON.stringify(r.spec), JSON.stringify(r.client), r.state, r.host, r.slotIndex, r.movedTo, r.reason,
      r.rc, r.note, ts(r.createdAt), ts(r.grantedAt), ts(r.startedAt), ts(r.endedAt), r.key]));
  }

  event(e) {
    this.write(() => this.q('insert into events (at, job_id, host, kind, text) values ($1,$2,$3,$4,$5)',
      [ts(e.at), e.jobId || null, e.host || null, e.kind, e.text]));
  }

  setHostState(name, state, by, at = Date.now()) {
    this.write(() => this.q(`insert into hosts (name, state, updated_at, updated_by) values ($1,$2,$3,$4)
      on conflict (name) do update set state=$2, updated_at=$3, updated_by=$4`, [name, state, ts(at), by || null]));
  }

  setHostMem(name, total, at = Date.now()) {
    this.write(() => this.q(`insert into host_mem (name, total, at) values ($1,$2,$3)
      on conflict (name) do update set total=$2, at=$3`, [name, total, ts(at)]));
  }

  sample(s) {
    this.write(() => this.q(`insert into samples (host, at, cpus, busy, argus, load1, mem_total, mem_avail) values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict do nothing`, [s.host, ts(s.at), s.cpus, s.busy, s.argus, s.load1, s.memTotal, s.memAvail]));
  }

  touchToken(hash, at = Date.now()) {
    this.write(() => this.q('update tokens set last_used = $2 where hash = $1', [hash, ts(at)]));
  }

  prune(days = 30, now = Date.now()) {
    this.write(() => this.q('delete from samples where at < $1', [ts(now - days * 86400e3)]));
    this.write(() => this.q('delete from events where at < $1', [ts(now - days * 6 * 86400e3)]));
    this.write(() => this.q('delete from sessions where expires_at < $1', [ts(now)]));
    this.write(() => this.q('delete from login_links where expires_at < $1', [ts(now)]));
  }

  async load() {
    const jobs = (await this.q(`select * from jobs where state in (${live}) order by seq`)).rows.map(rowToJob);
    const recent = (await this.q(`select * from jobs where state not in (${live})
      order by ended_at desc nulls last limit 200`)).rows.map(rowToJob);
    const hosts = (await this.q('select name, state from hosts')).rows;
    const hostMem = (await this.q('select name, total, at from host_mem')).rows.map(r => ({ name: r.name, total: Number(r.total), at: ms(r.at) }));
    const events = (await this.q('select * from events order by id desc limit 200')).rows.map(e => ({
      at: ms(e.at), jobId: e.job_id, host: e.host, kind: e.kind, text: e.text,
    })).reverse();
    const seq = Number((await this.q('select coalesce(max(seq), 0) as n from jobs')).rows[0].n);
    return { jobs, recent, hosts, hostMem, events, seq };
  }

  async runs(project, key, n = 10) {
    const r = await this.q(`select * from jobs where project = $1 and job_key = $2 and state = 'done'
      order by ended_at desc limit $3`, [project, key, n]);
    return r.rows.map(rowToJob);
  }

  async findToken(hash) {
    const r = await this.q('select name from tokens where hash = $1', [hash]);
    return r.rows.length ? { name: r.rows[0].name } : null;
  }

  async addToken(name, hash, at = Date.now()) {
    await this.q('insert into tokens (name, hash, created_at) values ($1, $2, $3)', [name, hash, ts(at)]);
  }

  async listTokens() {
    return (await this.q('select name, created_at, last_used from tokens order by id')).rows
      .map(r => ({ name: r.name, createdAt: ms(r.created_at), lastUsed: ms(r.last_used) }));
  }

  async revokeTokens(name) {
    const r = await this.q('delete from tokens where name = $1', [name]);
    return r.rowCount ?? r.affectedRows ?? 0;     // pg, PGlite
  }

  async findSession(hash, now = Date.now()) {
    const r = await this.q('select expires_at from sessions where hash = $1 and expires_at > $2', [hash, ts(now)]);
    return r.rows.length ? ms(r.rows[0].expires_at) : null;
  }

  async addSession(hash, expiresAt, at = Date.now()) {
    await this.q('insert into sessions (hash, created_at, expires_at) values ($1, $2, $3)', [hash, ts(at), ts(expiresAt)]);
  }

  async deleteSession(hash) { await this.q('delete from sessions where hash = $1', [hash]); }

  async addLoginLink(hash, expiresAt) {
    await this.q('insert into login_links (hash, expires_at) values ($1, $2)', [hash, ts(expiresAt)]);
  }

  async useLoginLink(hash, now = Date.now()) {
    const r = await this.q(`update login_links set used_at = $2 where hash = $1 and used_at is null
      and expires_at > $2 returning hash`, [hash, ts(now)]);
    return r.rows.length > 0;
  }
}

function rowToJob(r) {
  return recordToJob({
    id: r.id, seq: Number(r.seq), kind: r.kind, project: r.project, label: r.label, dir: r.dir,
    argv: r.argv, key: r.job_key ?? undefined, needs: r.needs, spec: r.spec, client: r.client, state: r.state, host: r.host,
    slotIndex: r.slot_index, movedTo: r.moved_to, reason: r.reason, rc: r.rc, note: r.note,
    createdAt: ms(r.created_at), grantedAt: ms(r.granted_at), startedAt: ms(r.started_at), endedAt: ms(r.ended_at),
  });
}
