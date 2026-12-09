// Postgres: the record of every job, event, host state, sample and token.
// `db` is anything with query(sql, params) -> { rows } (pg's Pool, or PGlite in
// the tests). Writes go through a queue that retries, so the coordinator keeps
// working from memory while the database is away.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function openDatabase(env = process.env) {
  const pg = (await import('pg')).default;
  const pool = new pg.Pool(env.ARGUS_DATABASE_URL ? { connectionString: env.ARGUS_DATABASE_URL, max: 4 } : { max: 4 });
  pool.on('error', e => console.error('argusd: database:', e.message));
  return pool;
}

// each schema file once, in order, each in a transaction; a lock keeps two
// processes (argusd starting, an admin command) from running them at once
export async function migrate(db) {
  const c = db.connect ? await db.connect() : db;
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
  } finally {
    await c.query('select pg_advisory_unlock(7317001)').catch(() => {});
    if (c !== db) c.release();
  }
}

const ts = ms => (ms == null ? null : new Date(ms));

export class Store {
  constructor(db) {
    this.db = db;
    this.queue = [];
    this.error = null;     // the last write's failure, shown on the page
    this.flushing = false;
  }

  query(sql, params) { return this.db.query(sql, params); }

  // queued writes, in order; a failure keeps the rest and retries
  write(sql, params) {
    this.queue.push([sql, params]);
    if (this.queue.length > 20000) this.queue.splice(0, this.queue.length - 20000);
    this.flush();
  }

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        const [sql, params] = this.queue[0];
        try {
          await this.db.query(sql, params);
          this.queue.shift();
          this.error = null;
        } catch (e) {
          this.error = e.message;
          if (/syntax|violates|invalid input|does not exist/.test(e.message)) { console.error('argusd: dropped a write:', e.message); this.queue.shift(); continue; }
          setTimeout(() => this.flush(), 5000);
          return;
        }
      }
    } finally { this.flushing = false; }
  }

  async idle() { while (this.queue.length && !this.error) await new Promise(r => setTimeout(r, 10)); }

  saveJob(j) {
    this.write(`insert into jobs (id, seq, kind, project, label, dir, argv, needs, spec, client, state, host, slot_index,
        moved_to, reason, rc, note, created_at, granted_at, started_at, ended_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
      on conflict (id) do update set state=$11, host=$12, slot_index=$13, moved_to=$14, reason=$15, rc=$16, note=$17,
        granted_at=$19, started_at=$20, ended_at=$21, spec=$9`,
    [j.id, j.seq, j.kind, j.project, j.label, j.dir, JSON.stringify(j.argv || null), JSON.stringify(j.needs || []),
      JSON.stringify(specOf(j)), JSON.stringify(j.client || {}), j.state, j.host, j.slotIndex, j.movedTo, j.reason,
      j.rc, j.note, ts(j.createdAt), ts(j.grantedAt), ts(j.startedAt), ts(j.endedAt)]);
  }

  event(e) {
    this.write('insert into events (at, job_id, host, kind, text) values ($1,$2,$3,$4,$5)',
      [ts(e.at), e.jobId || null, e.host || null, e.kind, e.text]);
  }

  setHostState(name, state, by) {
    this.write(`insert into hosts (name, state, updated_at, updated_by) values ($1,$2,now(),$3)
      on conflict (name) do update set state=$2, updated_at=now(), updated_by=$3`, [name, state, by || null]);
  }

  sample(s) {
    this.write(`insert into samples (host, at, cpus, busy, argus, load1, mem_total, mem_avail) values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict do nothing`, [s.host, ts(s.at), s.cpus, s.busy, s.argus, s.load1, s.memTotal, s.memAvail]);
  }

  prune(days = 30) {
    this.write(`delete from samples where at < now() - ($1 || ' days')::interval`, [String(days)]);
    this.write(`delete from events where at < now() - ($1 || ' days')::interval`, [String(days * 6)]);
    this.write('delete from sessions where expires_at < now()', []);
    this.write('delete from login_links where expires_at < now()', []);
  }

  async load() {
    const jobs = (await this.query(`select * from jobs where state in ('waiting','granted','running') order by seq`)).rows.map(rowToJob);
    const recent = (await this.query(`select * from jobs where state not in ('waiting','granted','running')
      order by ended_at desc nulls last limit 200`)).rows.map(rowToJob);
    const hosts = (await this.query('select name, state from hosts')).rows;
    const events = (await this.query('select * from events order by id desc limit 200')).rows.map(e => ({
      at: new Date(e.at).getTime(), jobId: e.job_id, host: e.host, kind: e.kind, text: e.text,
    })).reverse();
    const seq = Number((await this.query('select coalesce(max(seq), 0) as n from jobs')).rows[0].n);
    return { jobs, recent, hosts, events, seq };
  }

  // how long this project's same command took lately (for estimates)
  async typical(project, argv) {
    const r = await this.query(`select extract(epoch from (ended_at - started_at)) as s from jobs
      where project = $1 and argv = $2 and state = 'done' and rc = 0 and started_at is not null
      order by ended_at desc limit 5`, [project, JSON.stringify(argv)]);
    const v = r.rows.map(x => Number(x.s)).sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  }
}

function specOf(j) {
  return {
    cores: j.cores, slot: j.slot, remoteOk: j.remoteOk, onlyHost: j.onlyHost, folderLock: j.folderLock,
    limit: j.limit, report: j.report, expiresAt: j.expiresAt, pid: j.pid, sid: j.sid, pstart: j.pstart,
    pin: j.pin, cancelledBy: j.cancelledBy, typical: j.typical,
  };
}

function rowToJob(r) {
  const s = r.spec || {};
  const t = v => (v ? new Date(v).getTime() : null);
  return {
    id: r.id, seq: Number(r.seq), kind: r.kind, project: r.project, label: r.label, dir: r.dir,
    argv: r.argv, needs: r.needs || [], client: r.client || {}, state: r.state, host: r.host,
    slotIndex: r.slot_index, movedTo: r.moved_to, reason: r.reason, rc: r.rc, note: r.note,
    createdAt: t(r.created_at), grantedAt: t(r.granted_at), startedAt: t(r.started_at), endedAt: t(r.ended_at),
    ...s,
  };
}
