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
