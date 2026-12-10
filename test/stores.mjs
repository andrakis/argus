// Stores for the tests: Postgres (as PGlite, in memory), SQLite and a JSON file
// (in a temporary folder). ARGUS_TEST_STORE picks the one e2e.test.mjs uses.
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PgStore } from '../server/stores/postgres.mjs';
import { openSqlite } from '../server/stores/sqlite.mjs';
import { openJson } from '../server/stores/json.mjs';

export const KINDS = ['postgres', 'sqlite', 'json'];

export async function makeStore(kind, dir) {
  let s;
  if (kind === 'postgres') s = new PgStore(new PGlite(), 'pglite');
  else if (kind === 'sqlite') s = await openSqlite(path.join(dir, 'argus.db'));
  else if (kind === 'json') s = await openJson(path.join(dir, 'argus.jsonl'));
  else throw new Error(`no test store ${kind}`);
  await s.init();
  return s;
}
