// argusd: the coordinator. Reads ~/.config/argus/config.json (ARGUS_CONFIG), and
// from ~/.config/argus/server.env or the environment: the store (ARGUS_STORE:
// sqlite:, json: or postgres:, see stores/index.mjs; SQLite in
// ~/.local/state/argus/ if none) and the page's password (ARGUS_PASSWORD_HASH or
// ARGUS_PASSWORD).
import path from 'node:path';
import { CONFIG_DIR, readJson, readEnvFile } from '../lib/util.mjs';
import { openStore, storeSpec } from './stores/index.mjs';
import { Coordinator } from './coord.mjs';
import { makeServer, parsePasswordHash } from './app.mjs';

// the settings: config.json, and server.env under the environment argusd started with
function readSettings() {
  const env = { ...readEnvFile(path.join(CONFIG_DIR, 'server.env')), ...process.env };
  const config = readJson(env.ARGUS_CONFIG || path.join(CONFIG_DIR, 'config.json'));
  // the page's password: ARGUS_PASSWORD_HASH (from `argusd admin hash-password`), or
  // ARGUS_PASSWORD as it is; neither, and the page takes login links only
  let password = null;
  if (env.ARGUS_PASSWORD_HASH) {
    const hash = parsePasswordHash(env.ARGUS_PASSWORD_HASH);
    if (!hash) throw new Error('ARGUS_PASSWORD_HASH is not a hash from `argusd admin hash-password`');
    if (env.ARGUS_PASSWORD) console.warn('argusd: both ARGUS_PASSWORD_HASH and ARGUS_PASSWORD are set; using the hash');
    password = { hash };
  } else if (env.ARGUS_PASSWORD) {
    password = { plain: env.ARGUS_PASSWORD };
  }
  return { env, config, password };
}

let settings;
try { settings = readSettings(); } catch (e) { console.error(`argusd: ${e.message}`); process.exit(78); }
const { env, config, password } = settings;
for (const k of ['ARGUS_DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER']) if (env[k] && !process.env[k]) process.env[k] = env[k];

const store = await openStore(storeSpec(env));
await store.init();
const coord = new Coordinator({ config, store });
await coord.init();

// a reload: hosts, resources, defaults, the page's address and password at once;
// where argusd listens and which store it uses need a restart
const startSpec = storeSpec(env);
const startListen = JSON.stringify(config.listen || {});
async function reload(by) {
  const s = readSettings();
  const changed = coord.setConfig(s.config, by);
  server.setPassword(s.password);
  server.setPublicUrl(s.config.publicUrl);
  const restart = [];
  if (storeSpec(s.env) !== startSpec) restart.push('the store (ARGUS_STORE)');
  if (JSON.stringify(s.config.listen || {}) !== startListen) restart.push('where it listens (listen)');
  console.log(`argusd: settings reloaded by ${by}${restart.length ? `; a restart is needed for ${restart.join(' and ')}` : ''}`);
  return { ...changed, restartNeeded: restart };
}

const server = makeServer({ coord, store, publicUrl: config.publicUrl || null, password, reload });
const listen = config.listen || {};
server.listen(Number(env.ARGUS_PORT || listen.port || 3040), env.ARGUS_HOST || listen.host || '127.0.0.1', () => {
  const a = server.address();
  console.log(`argusd: listening on ${a.address}:${a.port}, ${coord.config.hosts.length} host(s), ${coord.config.resources.length} resource(s); store ${store.name}; the page's login: ${password ? 'a password, or a link' : 'a link only'}`);
});

const tick = setInterval(() => { try { coord.tick(); } catch (e) { console.error('argusd: tick:', e); } }, 2000);
const prune = setInterval(() => store.prune(), 6 * 3600 * 1000);
store.prune();

async function stop(sig) {
  console.log(`argusd: ${sig}, stopping`);
  clearInterval(tick); clearInterval(prune);
  server.close();
  for (const w of [...coord.waiters]) w.resolve();
  await Promise.race([store.idle(), new Promise(r => setTimeout(r, 3000))]);
  await store.close().catch(() => {});
  process.exit(0);
}
process.on('SIGHUP', () => reload('SIGHUP').catch(e => console.error(`argusd: reload: ${e.message}; the old settings stay`)));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
