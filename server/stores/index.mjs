// Which store argusd uses, from ARGUS_STORE (in server.env or the environment):
//
//   sqlite:PATH                 SQLite in one file (the default, at
//                               ~/.local/state/argus/argus.db)
//   json:PATH                   a JSON text file
//   postgres://USER@HOST/DB     Postgres; postgresql:// too
//   postgres:                   Postgres from the PG* settings (PGHOST, PGDATABASE, ...)
//   mysql://USER:PASS@HOST/DB   MySQL or MariaDB (mariadb:// too); needs the mysql2 package
//   redis://HOST:PORT/DB        Redis or Valkey (rediss:// for TLS; ?prefix=argus: for the
//                               keys); needs the redis package
//
// Without ARGUS_STORE, an older setup's ARGUS_DATABASE_URL, or PGHOST or
// PGDATABASE, still means Postgres.
import path from 'node:path';
import { HOME, expandHome } from '../../lib/util.mjs';

export function defaultStateDir(env = process.env) {
  return path.join(env.XDG_STATE_HOME || path.join(HOME, '.local', 'state'), 'argus');
}

export function storeSpec(env = process.env) {
  if (env.ARGUS_STORE) return env.ARGUS_STORE.trim();
  if (env.ARGUS_DATABASE_URL) return env.ARGUS_DATABASE_URL.trim();
  if (env.PGHOST || env.PGDATABASE) return 'postgres:';
  return `sqlite:${path.join(defaultStateDir(env), 'argus.db')}`;
}

// the store a spec names, opened but not yet init()ed
export async function openStore(spec) {
  const m = /^([a-z][a-z0-9+.-]*):(.*)$/is.exec(spec || '');
  if (!m) throw new Error(`ARGUS_STORE: "${spec}" is not KIND:WHERE (sqlite:PATH, json:PATH, postgres://..., mysql://..., redis://...)`);
  const kind = m[1].toLowerCase();
  const rest = m[2];
  switch (kind) {
    case 'sqlite': case 'sqlite3': {
      if (!rest) throw new Error('ARGUS_STORE: sqlite: needs a file, as in sqlite:~/.local/state/argus/argus.db');
      const { openSqlite } = await import('./sqlite.mjs');
      return openSqlite(path.resolve(expandHome(rest)));
    }
    case 'json': {
      if (!rest) throw new Error('ARGUS_STORE: json: needs a file, as in json:~/.local/state/argus/argus.jsonl');
      const { openJson } = await import('./json.mjs');
      return openJson(path.resolve(expandHome(rest)));
    }
    case 'postgres': case 'postgresql': {
      const { openPostgres } = await import('./postgres.mjs');
      return openPostgres(rest.startsWith('//') ? spec : null);
    }
    case 'mysql': case 'mariadb': {
      const { openMysql } = await import('./mysql.mjs');
      return openMysql(spec);
    }
    case 'redis': case 'rediss': case 'valkey': {
      const { openRedis } = await import('./redis.mjs');
      return openRedis(spec.replace(/^valkey:/, 'redis:'));
    }
    default:
      throw new Error(`ARGUS_STORE: no store called "${kind}" (sqlite:, json:, postgres:, mysql:, redis:)`);
  }
}
