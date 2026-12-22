// Small helpers shared by the CLI, the agent and the coordinator. No dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// The home folder: $HOME, unless Argus's config is missing there and is in the
// home the password file gives (a caller may run its tests with
// HOME=/nonexistent; its jobs still need the token in ~/.config/argus).
export function pickHome(envHome, pwHome, exists = fs.existsSync) {
  const conf = (h) => exists(path.join(h, '.config', 'argus'));
  if (pwHome && pwHome !== envHome && !conf(envHome) && conf(pwHome)) return pwHome;
  return envHome;
}
function passwdHome() { try { return os.userInfo().homedir; } catch { return null; } }
export const HOME = process.env.ARGUS_CONFIG_DIR ? os.homedir() : pickHome(os.homedir(), passwdHome());
export const CONFIG_DIR = process.env.ARGUS_CONFIG_DIR || path.join(HOME, '.config', 'argus');

export function expandHome(p) {
  if (typeof p !== 'string') return p;
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' && fallback !== undefined) return fallback; throw new Error(`${file}: ${e.message}`); }
}

// KEY=VALUE lines (systemd EnvironmentFile style); quotes around a value are dropped
export function readEnvFile(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// 90 -> 0h01m (c4-lock's style)
export function age(sec) {
  sec = Math.max(0, Math.floor(sec));
  return `${Math.floor(sec / 3600)}h${String(Math.floor(sec % 3600 / 60)).padStart(2, '0')}m`;
}

// 30, 30s, 10m, 2h, 1h30m -> seconds
export function parseDuration(s) {
  if (s == null || s === '') return null;
  if (/^\d+$/.test(String(s))) return Number(s);
  let total = 0, any = false;
  const re = /(\d+(?:\.\d+)?)([smhd])/g;
  let m;
  let rest = String(s);
  while ((m = re.exec(s))) {
    any = true;
    total += Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
    rest = rest.replace(m[0], '');
  }
  if (!any || rest.trim()) throw new Error(`not a duration: ${s}`);
  return Math.round(total);
}

// 512M, 1.5G, 2g (powers of 1024) -> bytes; a number is bytes already
export function parseSize(s) {
  if (s == null || s === '') return null;
  if (typeof s === 'number' && s >= 0) return Math.round(s);
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT])(?:i?B)?$/i.exec(String(s).trim());
  if (!m) throw new Error(`not a size (512M, 2G): ${s}`);
  return Math.round(Number(m[1]) * 1024 ** ' KMGT'.indexOf(m[2].toUpperCase()));
}

// bytes -> "640 MB", "1.5 GB"
export function sizeText(b) {
  return b < 2 ** 30 ? `${Math.round(b / 2 ** 20)} MB` : `${(b / 2 ** 30).toFixed(1).replace(/\.0$/, '')} GB`;
}

export function utcTime(ms = Date.now()) {
  return new Date(ms).toISOString().slice(11, 19);
}

// a word quoted for a POSIX shell
export function shq(s) {
  s = String(s);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export function md5_12(s) {
  return crypto.createHash('md5').update(s).digest('hex').slice(0, 12);
}

export function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function randomToken(prefix = '') {
  return prefix + crypto.randomBytes(24).toString('base64url');
}

// `{md5_12}` and `{dir}` in a lock-file pattern
export function fillPattern(pattern, dir) {
  return expandHome(pattern).replace('{md5_12}', md5_12(dir)).replace('{dir}', dir);
}

export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// The CLI's and agent's settings: ~/.config/argus/client.json, then env
export function clientConfig() {
  const c = readJson(path.join(CONFIG_DIR, 'client.json'), {});
  return {
    ...c,
    url: process.env.ARGUS_URL || c.url || 'http://127.0.0.1:3040',
    token: process.env.ARGUS_TOKEN || c.token || '',
  };
}

// A job's make, its -j lowered to the n processors it runs on: more than those
// only queues up on them, and the host's load says it is busier than it is.
// The make is the command itself (after timeout, nice or env and theirs), or one
// in the text of `sh -c TEXT`. -jM above n, or -j with no number, becomes -jn;
// one below n stays. Returns { argv, from } (from: what it had, or null: unchanged).
export function fitMake(argv, n) {
  const none = { argv, from: null };
  if (!(n > 0) || !Array.isArray(argv) || !argv.length) return none;
  let from = null;
  const fit = (word, next) => {   // a -j word (and the number after a lone -j): its new form, or null
    let m = /^-j(\d*)$/.exec(word) || /^--jobs(?:=(\d+))?$/.exec(word);
    if (!m) return null;
    let k = m[1], used = 1;
    if (!k && /^\d+$/.test(next || '') && word === '-j') { k = next; used = 2; }
    if (k && Number(k) <= n) return null;
    from = k ? `-j${k}` : word;
    return { word: `-j${n}`, used };
  };
  const base = w => String(w).split('/').pop();
  if (['sh', 'bash'].includes(base(argv[0])) && argv[1] === '-c' && typeof argv[2] === 'string') {
    const text = argv[2].replace(/(\bmake\b)([^;&|\n]*)/g, (all, mk, rest) =>
      mk + rest.replace(/(\s)(-j\s*\d*|--jobs(?:=\d+)?)(?=\s|$)/g, (x, sp, flag) => {
        const r = fit(flag.replace(/\s+/g, ''));
        return r ? sp + r.word : x;
      }));
    return from ? { argv: [argv[0], argv[1], text, ...argv.slice(3)], from } : none;
  }
  let k = 0;   // past the wrappers to the make
  const wrapper = /^(timeout|nice|ionice|env|stdbuf|-.*|\d+(\.\d+)?[smhd]?|[A-Za-z_]\w*=.*)$/;
  while (k < argv.length && !/^g?make$/.test(base(argv[k])) && wrapper.test(argv[k])) k++;
  if (k >= argv.length || !/^g?make$/.test(base(argv[k]))) return none;
  const out = argv.slice(0, k + 1);
  for (let i = k + 1; i < argv.length; i++) {
    if (argv[i] === '--') { out.push(...argv.slice(i)); break; }
    const r = fit(argv[i], argv[i + 1]);
    if (r) { out.push(r.word); i += r.used - 1; } else out.push(argv[i]);
  }
  return from ? { argv: out, from } : none;
}
