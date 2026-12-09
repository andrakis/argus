// argusd: the coordinator. Reads ~/.config/argus/config.json (ARGUS_CONFIG) and
// the database settings from the environment (ARGUS_DATABASE_URL, or PGHOST,
// PGDATABASE, ... ; the systemd unit reads them from ~/.config/argus/server.env).
import path from 'node:path';
import { CONFIG_DIR, readJson, readEnvFile } from '../lib/util.mjs';
import { openDatabase, migrate, Store } from './store.mjs';
import { Coordinator } from './coord.mjs';
import { makeServer } from './app.mjs';

const env = { ...readEnvFile(path.join(CONFIG_DIR, 'server.env')), ...process.env };
for (const k of ['ARGUS_DATABASE_URL', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER']) if (env[k] && !process.env[k]) process.env[k] = env[k];
const config = readJson(env.ARGUS_CONFIG || path.join(CONFIG_DIR, 'config.json'));

const db = await openDatabase(env);
await migrate(db);
const store = new Store(db);
const coord = new Coordinator({ config, store });
await coord.init();

const server = makeServer({ coord, store, publicUrl: config.publicUrl || null });
const listen = config.listen || {};
server.listen(Number(env.ARGUS_PORT || listen.port || 3040), env.ARGUS_HOST || listen.host || '127.0.0.1', () => {
  const a = server.address();
  console.log(`argusd: listening on ${a.address}:${a.port}, ${coord.config.hosts.length} host(s), ${coord.config.resources.length} resource(s)`);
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
  await db.end?.();
  process.exit(0);
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
