// Things done with the database directly, on the coordinator's machine:
//   node server/admin.mjs token NAME      a new API token (for an agent or a client); printed once
//   node server/admin.mjs tokens          the tokens' names and when each was last used
//   node server/admin.mjs revoke NAME     delete a name's tokens
//   node server/admin.mjs login-link      a one-time link that logs a browser in
//   node server/admin.mjs hash-password   asks for the page's password (or reads it
//                                         from a pipe) and prints ARGUS_PASSWORD_HASH=...
import path from 'node:path';
import { CONFIG_DIR, readJson, readEnvFile, randomToken, sha256 } from '../lib/util.mjs';
import { openDatabase, migrate, Store } from './store.mjs';
import { Auth, hashPassword } from './app.mjs';

const env = { ...readEnvFile(path.join(CONFIG_DIR, 'server.env')), ...process.env };
for (const k of ['ARGUS_DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER']) if (env[k] && !process.env[k]) process.env[k] = env[k];
const [cmd, arg] = process.argv.slice(2);

// a line typed without being shown, or the first line of a pipe
async function readSecret(prompt) {
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const c of process.stdin) s += c;
    return s.split(/\r?\n/)[0];
  }
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let s = '';
    const done = () => { process.stdin.off('data', on); process.stdin.setRawMode(false); process.stdin.pause(); process.stderr.write('\n'); };
    const on = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { done(); return resolve(s); }
        if (c === '\u0003' || c === '\u0004') { done(); return reject(new Error('cancelled')); }
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1); else s += c;
      }
    };
    process.stdin.on('data', on);
  });
}

if (cmd === 'hash-password') {
  const pw = await readSecret('The page\'s password: ');
  if (process.stdin.isTTY && pw !== await readSecret('Again: ')) { console.error('they differ'); process.exit(1); }
  if (pw.length < 8) { console.error('at least 8 characters, please'); process.exit(1); }
  console.log(`ARGUS_PASSWORD_HASH=${await hashPassword(pw)}`);
  process.exit(0);
}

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
    console.error('usage: node server/admin.mjs token NAME | tokens | revoke NAME | login-link | hash-password');
    process.exitCode = 2;
  }
} finally { await db.end(); }
