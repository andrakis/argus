// Redis (or Valkey), through the redis package (optional, loaded only for this
// store). Keys, all under a prefix (default "argus:", or ?prefix= in the URL):
//
//   job:ID        a job's record (JSON)
//   jobs          sorted set: every job id, by seq
//   live          set: the ids of waiting, granted and running jobs
//   ended         sorted set: ended job ids, by end time
//   hist:KEY      sorted set: the last 20 ended ('done') ids of one project's job (its
//                 key, jobkey.mjs), by end time;  histv: set once older jobs are in them
//   events        sorted set: "000000000123 {json}", by time (the padded id keeps order)
//   event:id      the last event id
//   hosts         hash: name -> {state, at, by}
//   hostmem       hash: name -> {total, at} (its memory as it last reported it)
//   samples:HOST  sorted set: one sample (JSON) per time
//   tokens        hash: hash -> {id, name, createdAt, lastUsed};  token:id the last id
//   sessions      hash: hash -> {createdAt, expiresAt}
//   links         hash: hash -> {expiresAt, usedAt}
//
// Redis keeps this across restarts only if it is set to save to disk (RDB or AOF).
import crypto from 'node:crypto';
import { QueuedStore, jobRecord, recordToJob, LIVE_STATES } from './base.mjs';
import { keyOf } from '../jobkey.mjs';

const LIVE = new Set(LIVE_STATES);

// url: redis://[user:password@]host:port[/db][?prefix=argus:]  (rediss:// for TLS)
export async function openRedis(url) {
  const redis = await import('redis').catch(() => {
    throw new Error('the Redis store needs the redis package: pnpm install (or npm install redis) in Argus\'s folder');
  });
  const u = new URL(url);
  const prefix = u.searchParams.get('prefix') || 'argus:';
  u.searchParams.delete('prefix');
  const client = redis.createClient({ url: u.toString() });
  client.on('error', e => console.error('argusd: redis:', e.message));
  await client.connect();
  return new RedisStore(client, prefix, url.replace(/\/\/[^@/]*@/, '//…@'));
}

// a link used once only: only when it exists, is unused and has not expired
const USE_LINK = `
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 0 end
local l = cjson.decode(v)
if l.usedAt ~= cjson.null and l.usedAt ~= nil then return 0 end
if tonumber(l.expiresAt) <= tonumber(ARGV[2]) then return 0 end
l.usedAt = tonumber(ARGV[2])
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(l))
return 1`;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// [field, value] pairs from a reply: a flat list (RESP2), a list of pairs, a Map
// or an object (RESP3), whichever the client hands back
function pairs(reply) {
  if (!reply) return [];
  if (reply instanceof Map) return [...reply.entries()].map(([k, v]) => [String(k), v]);
  if (Array.isArray(reply)) {
    if (reply.length && Array.isArray(reply[0])) return reply.map(([k, v]) => [String(k), v]);
    const out = [];
    for (let i = 0; i < reply.length; i += 2) out.push([String(reply[i]), reply[i + 1]]);
    return out;
  }
  if (typeof reply === 'object') return Object.entries(reply);
  return [];
}

export class RedisStore extends QueuedStore {
  constructor(client, prefix = 'argus:', name = 'redis') {
    super();
    this.c = client;
    this.p = prefix;
    this.name = name;
  }

  k(...parts) { return this.p + parts.join(':'); }
  cmd(...args) { return this.c.sendCommand(args.map(String)); }
  async multi(cmds) { const m = this.c.multi(); for (const a of cmds) m.addCommand(a.map(String)); return m.exec(); }

  async init() {
    await this.cmd('PING');
    if (Number(await this.cmd('EXISTS', this.k('histv')))) return;
    // jobs from before the history sets: put in them, oldest first
    const ids = await this.cmd('ZRANGE', this.k('ended'), 0, -1);
    for (let i = 0; i < ids.length; i += 500) {
      const cmds = [];
      for (const r of await this.jobsById(ids.slice(i, i + 500))) {
        const key = r.key || keyOf(r.argv);
        if (r.state === 'done' && r.project && key) cmds.push(['ZADD', this.histKey(r.project, key), r.endedAt ?? 0, r.id]);
      }
      if (cmds.length) await this.multi(cmds);
    }
    await this.cmd('SET', this.k('histv'), '1');
  }

  histKey(project, key) { return this.k('hist', sha(`${project}\n${key}`)); }
  async close() { await this.c.quit().catch(() => this.c.disconnect()); }

  saveJob(j) {
    const r = jobRecord(j);
    this.write(async () => {
      const cmds = [
        ['SET', this.k('job', r.id), JSON.stringify(r)],
        ['ZADD', this.k('jobs'), r.seq, r.id],
        LIVE.has(r.state) ? ['SADD', this.k('live'), r.id] : ['SREM', this.k('live'), r.id],
      ];
      if (!LIVE.has(r.state)) cmds.push(['ZADD', this.k('ended'), r.endedAt ?? 0, r.id]);
      if (r.state === 'done' && r.project && r.key) {
        const hist = this.histKey(r.project, r.key);
        cmds.push(['ZADD', hist, r.endedAt ?? 0, r.id]);
        cmds.push(['ZREMRANGEBYRANK', hist, 0, -21]);     // the last 20 are plenty
      }
      await this.multi(cmds);
    });
  }

  event(e) {
    this.write(async () => {
      const id = await this.cmd('INCR', this.k('event', 'id'));
      const v = { at: e.at, jobId: e.jobId || null, host: e.host || null, kind: e.kind, text: e.text };
      await this.cmd('ZADD', this.k('events'), e.at, `${String(id).padStart(12, '0')} ${JSON.stringify(v)}`);
    });
  }

  setHostState(name, state, by, at = Date.now()) {
    this.write(() => this.cmd('HSET', this.k('hosts'), name, JSON.stringify({ state, at, by: by || null })));
  }

  setHostMem(name, total, at = Date.now()) {
    this.write(() => this.cmd('HSET', this.k('hostmem'), name, JSON.stringify({ total, at })));
  }

  sample(s) {
    const key = this.k('samples', s.host);
    const v = { at: s.at, cpus: s.cpus ?? null, busy: s.busy ?? null, argus: s.argus ?? null, load1: s.load1 ?? null, memTotal: s.memTotal ?? null, memAvail: s.memAvail ?? null };
    this.write(async () => {
      if (Number(await this.cmd('ZCOUNT', key, s.at, s.at)) === 0) await this.cmd('ZADD', key, s.at, JSON.stringify(v));
    });
  }

  touchToken(hash, at = Date.now()) {
    this.write(async () => {
      const v = await this.cmd('HGET', this.k('tokens'), hash);
      if (v) await this.cmd('HSET', this.k('tokens'), hash, JSON.stringify({ ...JSON.parse(v), lastUsed: at }));
    });
  }

  prune(days = 30, now = Date.now()) {
    this.write(async () => {
      let cursor = '0';
      do {
        const [next, keys] = await this.cmd('SCAN', cursor, 'MATCH', this.k('samples', '*'), 'COUNT', 200);
        for (const key of keys) await this.cmd('ZREMRANGEBYSCORE', key, '-inf', `(${now - days * 86400e3}`);
        cursor = next;
      } while (cursor !== '0');
      await this.cmd('ZREMRANGEBYSCORE', this.k('events'), '-inf', `(${now - days * 6 * 86400e3}`);
      for (const h of ['sessions', 'links']) {
        for (const [f, v] of pairs(await this.cmd('HGETALL', this.k(h)))) {
          if (JSON.parse(v).expiresAt < now) await this.cmd('HDEL', this.k(h), f);
        }
      }
    });
  }

  async jobsById(ids) {
    if (!ids.length) return [];
    const vals = await this.cmd('MGET', ...ids.map(id => this.k('job', id)));
    return vals.filter(Boolean).map(v => JSON.parse(v));
  }

  async load() {
    const liveIds = await this.cmd('SMEMBERS', this.k('live'));
    const jobs = (await this.jobsById(liveIds)).filter(r => LIVE.has(r.state)).sort((a, b) => a.seq - b.seq).map(recordToJob);
    const endedIds = await this.cmd('ZRANGE', this.k('ended'), 0, 199, 'REV');
    const recent = (await this.jobsById(endedIds)).map(recordToJob);
    const hosts = pairs(await this.cmd('HGETALL', this.k('hosts'))).map(([name, v]) => ({ name, state: JSON.parse(v).state }));
    const hostMem = pairs(await this.cmd('HGETALL', this.k('hostmem'))).map(([name, v]) => ({ name, ...JSON.parse(v) }));
    const ev = await this.cmd('ZRANGE', this.k('events'), 0, 199, 'REV');
    const events = ev.map(m => JSON.parse(m.slice(m.indexOf(' ') + 1))).reverse();
    const top = pairs(await this.cmd('ZRANGE', this.k('jobs'), 0, 0, 'REV', 'WITHSCORES'));
    return { jobs, recent, hosts, hostMem, events, seq: top.length ? Number(top[0][1]) : 0 };
  }

  async runs(project, key, n = 10) {
    const ids = await this.cmd('ZRANGE', this.histKey(project, key), 0, n - 1, 'REV');
    return (await this.jobsById(ids)).filter(r => r.state === 'done').map(recordToJob);
  }

  async findToken(hash) {
    const v = await this.cmd('HGET', this.k('tokens'), hash);
    return v ? { name: JSON.parse(v).name } : null;
  }

  async addToken(name, hash, at = Date.now()) {
    const id = await this.cmd('INCR', this.k('token', 'id'));
    const ok = await this.cmd('HSETNX', this.k('tokens'), hash, JSON.stringify({ id: Number(id), name, createdAt: at, lastUsed: null }));
    if (!Number(ok)) throw new Error('that token already exists');
  }

  async listTokens() {
    const out = pairs(await this.cmd('HGETALL', this.k('tokens'))).map(([, v]) => JSON.parse(v));
    return out.sort((a, b) => a.id - b.id).map(t => ({ name: t.name, createdAt: t.createdAt, lastUsed: t.lastUsed ?? null }));
  }

  async revokeTokens(name) {
    const gone = pairs(await this.cmd('HGETALL', this.k('tokens'))).filter(([, v]) => JSON.parse(v).name === name).map(([f]) => f);
    if (gone.length) await this.cmd('HDEL', this.k('tokens'), ...gone);
    return gone.length;
  }

  async findSession(hash, now = Date.now()) {
    const v = await this.cmd('HGET', this.k('sessions'), hash);
    if (!v) return null;
    const s = JSON.parse(v);
    return s.expiresAt > now ? s.expiresAt : null;
  }

  async addSession(hash, expiresAt, at = Date.now()) {
    await this.cmd('HSET', this.k('sessions'), hash, JSON.stringify({ createdAt: at, expiresAt }));
  }

  async deleteSession(hash) { await this.cmd('HDEL', this.k('sessions'), hash); }

  async addLoginLink(hash, expiresAt) {
    await this.cmd('HSET', this.k('links'), hash, JSON.stringify({ expiresAt, usedAt: null }));
  }

  async useLoginLink(hash, now = Date.now()) {
    return Number(await this.cmd('EVAL', USE_LINK, 1, this.k('links'), hash, now)) === 1;
  }
}
