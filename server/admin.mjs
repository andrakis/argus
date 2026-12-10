// Things done with the store directly, on the coordinator's machine (argusd admin ...):
//   token NAME      a new API token (for an agent or a client); printed once
//   tokens          the tokens' names and when each was last used
//   revoke NAME     delete a name's tokens
//   login-link      a one-time link that logs a browser in
//   hash-password   asks for the page's password (or reads it from a pipe) and
//                   prints ARGUS_PASSWORD_HASH=...
//   store           which store argusd uses (ARGUS_STORE, or the default)
import path from 'node:path';
import { CONFIG_DIR, readJson, readEnvFile, randomToken, sha256 } from '../lib/util.mjs';
import { openStore, storeSpec } from './stores/index.mjs';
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

if (cmd === 'store') {   // which store argusd would use
  console.log(storeSpec(env).replace(/\/\/[^@/]*@/, '//…@'));
  process.exit(0);
}

const store = await openStore(storeSpec(env));
await store.init();
const iso = ms => (ms ? new Date(ms).toISOString() : 'never');
try {
  if (cmd === 'token' && arg) {
    const t = randomToken('arg_');
    await store.addToken(arg, sha256(t));
    console.log(t);
  } else if (cmd === 'tokens') {
    for (const r of await store.listTokens()) console.log(`${r.name}\tmade ${iso(r.createdAt)}\tlast used ${iso(r.lastUsed)}`);
  } else if (cmd === 'revoke' && arg) {
    console.log(`${await store.revokeTokens(arg)} token(s) revoked`);
  } else if (cmd === 'login-link') {
    const config = readJson(env.ARGUS_CONFIG || path.join(CONFIG_DIR, 'config.json'), {});
    const base = config.publicUrl || `http://127.0.0.1:${config.listen?.port || 3040}`;
    console.log(await new Auth(store).loginLink(base));
  } else {
    console.error('usage: argusd admin token NAME | tokens | revoke NAME | login-link | hash-password | store');
    process.exitCode = 2;
  }
} finally { await store.idle(); await store.close(); }
