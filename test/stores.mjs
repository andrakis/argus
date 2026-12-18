// Stores for the tests: Postgres (as PGlite, in memory), SQLite and a JSON file
// (in a temporary folder), and, when their servers are given, MySQL/MariaDB
// (ARGUS_TEST_MYSQL=mysql://root:pw@host:port) and Redis (ARGUS_TEST_REDIS=
// redis://host:port). Each test folder gets a database or key prefix of its own,
// removed again by dropTestData(). ARGUS_TEST_STORE picks the one e2e.test.mjs uses.
import path from 'node:path';
import crypto from 'node:crypto';
import { PgStore } from '../server/stores/postgres.mjs';
import { openSqlite } from '../server/stores/sqlite.mjs';
import { openJson } from '../server/stores/json.mjs';

export const KINDS = ['postgres', 'sqlite', 'json',
  ...(process.env.ARGUS_TEST_MYSQL ? ['mysql'] : []), ...(process.env.ARGUS_TEST_REDIS ? ['redis'] : [])];

const tag = dir => 'argus_t_' + crypto.createHash('sha1').update(dir).digest('hex').slice(0, 12);

export async function makeStore(kind, dir) {
  let s;
  if (kind === 'postgres') { const { PGlite } = await import('@electric-sql/pglite'); s = new PgStore(new PGlite(), 'pglite'); }
  else if (kind === 'sqlite') s = await openSqlite(path.join(dir, 'argus.db'));
  else if (kind === 'json') s = await openJson(path.join(dir, 'argus.jsonl'));
  else if (kind === 'mysql') {
    const mysql = await import('mysql2/promise');
    const root = new URL(process.env.ARGUS_TEST_MYSQL);
    const db = tag(dir);
    const admin = await mysql.createConnection({ host: root.hostname, port: Number(root.port || 3306), user: decodeURIComponent(root.username), password: decodeURIComponent(root.password), allowPublicKeyRetrieval: true });
    await admin.query(`create database if not exists ${db}`);
    await admin.end();
    const { openMysql } = await import('../server/stores/mysql.mjs');
    root.pathname = '/' + db;
    if (!root.searchParams.has('ssl')) root.searchParams.set('allowPublicKeyRetrieval', 'true');   // a test server, on 127.0.0.1
    s = await openMysql(root.toString());
    s.dropTestData = async () => { await s.q(`drop database ${db}`); };
  } else if (kind === 'redis') {
    const { openRedis } = await import('../server/stores/redis.mjs');
    const u = new URL(process.env.ARGUS_TEST_REDIS);
    u.searchParams.set('prefix', tag(dir) + ':');
    s = await openRedis(u.toString());
    s.dropTestData = async () => {
      let cursor = '0';
      do {
        const [next, keys] = await s.cmd('SCAN', cursor, 'MATCH', s.p + '*', 'COUNT', 500);
        if (keys.length) await s.cmd('DEL', ...keys);
        cursor = next;
      } while (cursor !== '0');
    };
  } else throw new Error(`no test store ${kind}`);
  await s.init();
  return s;
}
