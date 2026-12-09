// Things done with the database directly, on the coordinator's machine:
//   node server/admin.mjs token NAME      a new API token (for an agent or a client); printed once
//   node server/admin.mjs tokens          the tokens' names and when each was last used
//   node server/admin.mjs revoke NAME     delete a name's tokens
//   node server/admin.mjs login-link      a one-time link that logs a browser in
import path from 'node:path';
import { CONFIG_DIR, readJson, readEnvFile, randomToken, sha256 } from '../lib/util.mjs';
import { openDatabase, migrate, Store } from './store.mjs';
import { Auth } from './app.mjs';

const env = { ...readEnvFile(path.join(CONFIG_DIR, 'server.env')), ...process.env };
for (const k of ['ARGUS_DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER']) if (env[k] && !process.env[k]) process.env[k] = env[k];
const [cmd, arg] = process.argv.slice(2);
const db = await openDatabase(env);
await migrate(db);
try {
  if (cmd === 'token' && arg) {
    const t = randomToken('arg_');
    await db.query('insert into tokens (name, hash) values ($1, $2)', [arg, sha256(t)]);
    console.log(t);
  } else if (cmd === 'tokens') {
    for (const r of (await db.query('select name, created_at, last_used from tokens order by id')).rows) {
      console.log(`${r.name}\tmade ${r.created_at.toISOString()}\tlast used ${r.last_used ? r.last_used.toISOString() : 'never'}`);
    }
  } else if (cmd === 'revoke' && arg) {
    const r = await db.query('delete from tokens where name = $1', [arg]);
    console.log(`${r.rowCount} token(s) revoked`);
  } else if (cmd === 'login-link') {
    const config = readJson(env.ARGUS_CONFIG || path.join(CONFIG_DIR, 'config.json'), {});
    const base = config.publicUrl || `http://127.0.0.1:${config.listen?.port || 3040}`;
    console.log(await new Auth(new Store(db)).loginLink(base));
  } else {
    console.error('usage: node server/admin.mjs token NAME | tokens | revoke NAME | login-link');
    process.exitCode = 2;
  }
} finally { await db.end(); }
