// argusd's HTTP side: the API, logins and the page. node:http only.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sha256, randomToken, sleep } from '../lib/util.mjs';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SESSION_DAYS = 30;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// The page's password (ARGUS_PASSWORD, or ARGUS_PASSWORD_HASH from `argusd admin
// hash-password`): scrypt:N:r:p:SALT:KEY, salt and key in base64url.
const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 32768, r: 8, p: 1 };
const scryptOpts = (N, r, p) => ({ N, r, p, maxmem: 256 * N * r });

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(pw).normalize('NFC'), salt, 32, scryptOpts(SCRYPT.N, SCRYPT.r, SCRYPT.p));
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join(':');
}

export function parsePasswordHash(h) {
  const m = /^scrypt:(\d+):(\d+):(\d+):([\w-]+):([\w-]+)$/.exec(String(h || '').trim());
  if (!m) return null;
  const [N, r, p] = [m[1], m[2], m[3]].map(Number);
  if (N < 2 || (N & (N - 1)) || N > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  return { N, r, p, salt: Buffer.from(m[4], 'base64url'), key: Buffer.from(m[5], 'base64url') };
}

// does PW match the configured { plain } or { hash }?
export async function checkPassword(pw, { plain = null, hash = null } = {}) {
  pw = String(pw ?? '').normalize('NFC');
  if (hash) {
    const h = typeof hash === 'string' ? parsePasswordHash(hash) : hash;
    if (!h) return false;
    const got = await scrypt(pw, h.salt, h.key.length, scryptOpts(h.N, h.r, h.p));
    return crypto.timingSafeEqual(got, h.key);
  }
  if (plain) {
    const d = s => crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(d(pw), d(String(plain).normalize('NFC')));
  }
  return false;
}

// Wrong passwords: 5 per address in 15 minutes, 30 from everyone; then that
// address (or everyone) waits out the window.
export class LoginLimit {
  constructor({ perAddress = 5, total = 30, windowMs = 15 * 60000, now = Date.now } = {}) {
    Object.assign(this, { perAddress, total, windowMs, now, fails: new Map(), all: [] });
  }
  #trim() {
    const since = this.now() - this.windowMs;
    this.all = this.all.filter(t => t > since);
    for (const [a, ts] of this.fails) {
      const kept = ts.filter(t => t > since);
      if (kept.length) this.fails.set(a, kept); else this.fails.delete(a);
    }
  }
  blocked(addr) {
    this.#trim();
    return (this.fails.get(addr)?.length || 0) >= this.perAddress || this.all.length >= this.total;
  }
  failed(addr) {
    const t = this.now();
    this.fails.set(addr, [...(this.fails.get(addr) || []), t]);
    this.all.push(t);
  }
  succeeded(addr) { this.fails.delete(addr); }
}

// the page's files, versioned by content: { file: { mtimeMs, size, v } }
const versions = new Map();
export function webVersion(file) {
  const full = path.join(WEB, file);
  let st;
  try { st = fs.statSync(full); } catch { return null; }
  const c = versions.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.v;
  const v = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 12);
  versions.set(file, { mtimeMs: st.mtimeMs, size: st.size, v });
  return v;
}

// index.html with each local src= and href= given its file's version
function indexHtml() {
  return fs.readFileSync(path.join(WEB, 'index.html'), 'utf8').replace(/\b(src|href)="([\w.-]+\.(?:js|css|svg))"/g,
    (m, attr, f) => { const v = webVersion(f); return v ? `${attr}="${f}?v=${v}"` : m; });
}

// who is asking: behind a reverse proxy on this machine, the address it passes on
function clientAddress(req) {
  const a = req.socket.remoteAddress || '';
  if (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') {
    const h = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'];
    if (h) return String(h).split(',')[0].trim();
  }
  return a;
}

async function formBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 4096) throw new HttpError(413, 'too large');
    chunks.push(c);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export class Auth {
  constructor(store) { this.store = store; this.tokens = new Map(); this.sessions = new Map(); }

  async token(raw) {
    if (!raw) return null;
    const h = sha256(raw);
    if (this.tokens.has(h)) return this.tokens.get(h);
    const who = await this.store.findToken(h);
    if (!who) return null;
    this.tokens.set(h, who);
    this.store.touchToken(h, Date.now());
    return who;
  }

  async session(raw) {
    if (!raw) return null;
    const h = sha256(raw);
    const c = this.sessions.get(h);
    if (c && c.expires > Date.now()) return c.who;
    const expires = await this.store.findSession(h, Date.now());
    if (!expires) return null;
    const who = { name: 'page' };
    this.sessions.set(h, { who, expires });
    return who;
  }

  async loginLink(base) {
    const raw = randomToken();
    await this.store.addLoginLink(sha256(raw), Date.now() + 15 * 60000);
    return `${base.replace(/\/$/, '')}/login?t=${raw}`;
  }

  // a link's one use: a session for the browser that opens it
  async useLink(raw) {
    if (!await this.store.useLoginLink(sha256(raw || ''), Date.now())) return null;
    return this.newSession();
  }

  // a browser's login: the cookie's value, kept hashed
  async newSession() {
    const s = randomToken();
    const t = Date.now();
    await this.store.addSession(sha256(s), t + SESSION_DAYS * 86400e3, t);
    return s;
  }

  async logout(raw) {
    if (!raw) return;
    this.sessions.delete(sha256(raw));
    await this.store.deleteSession(sha256(raw));
  }
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1 << 20) throw new HttpError(413, 'too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'not JSON'); }
}

function send(res, status, obj, headers = {}) {
  const text = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

function secure(req) {
  return req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
}

// password: { plain } or { hash } for the page's password login, or null for
// login links only; failDelayMs slows each wrong password down.
// reload: an async function (by) -> what changed, for POST /api/reload (argus reload)
export function makeServer({ coord, store, auth = new Auth(store), publicUrl = null, password = null, limit = new LoginLimit(), failDelayMs = 500, reload = null }) {
  let usePassword = !!(password && (password.plain || password.hash));
  const routes = [];
  const route = (method, pattern, fn, open = false) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, fn, open });
  };

  route('GET', '/api/health', () => ({ ok: true, db: !store.error, jobs: coord.jobs.size }), true);
  route('GET', '/api/login', () => ({ password: usePassword }), true);
  // ?recent=N: that many ended jobs (50 unless asked; at most 200), for the page's timeline
  route('GET', '/api/state', (req, p, w, url) => coord.snapshot({ recent: Number(url.searchParams.get('recent')) || 50 }));
  route('POST', '/api/jobs', async (req, p, who) => {
    const spec = await body(req);
    const j = coord.createJob(spec, spec.client?.who || who.name);
    return coord.view(j);
  });
  route('GET', '/api/jobs/:id', (req, p) => view(p.id));
  route('GET', '/api/jobs/:id/wait', async (req, p, who, url, res) => {
    const ac = new AbortController();
    res.on('close', () => ac.abort());     // the client hung up (or the answer went)
    const v = await coord.wait(p.id, Number(url.searchParams.get('v') || 0), Math.min(Number(url.searchParams.get('ms') || 20000), 30000), ac.signal,
      { watch: url.searchParams.get('watch') === '1' });   // `argus wait`: keeps no lease
    if (!v) throw new HttpError(404, `no job ${p.id}`);
    return v;
  });
  route('POST', '/api/jobs/:id/started', async (req, p) => { coord.started(p.id, await body(req)); return view(p.id); });
  route('POST', '/api/jobs/:id/done', async (req, p) => { coord.done(p.id, await body(req)); return { ok: true }; });
  route('POST', '/api/jobs/:id/conflict', async (req, p) => { const b = await body(req); coord.conflict(p.id, b.why || '?', !!b.avoid); return view(p.id); });
  route('POST', '/api/jobs/:id/cancel', async (req, p, who) => { coord.cancel(p.id, (await body(req)).by || who.name); return view(p.id); });
  route('POST', '/api/jobs/:id/release', async (req, p, who) => { coord.release(p.id, (await body(req)).by || who.name); return { ok: true }; });
  route('POST', '/api/jobs/:id/move', async (req, p, who) => { const b = await body(req); coord.move(p.id, b.host, b.by || who.name, { force: !!b.force }); return view(p.id); });
  route('POST', '/api/jobs/:id/output', async (req, p) => { coord.output(p.id, await body(req)); return { ok: true }; });
  route('POST', '/api/jobs/:id/unpin', async (req, p, who) => { const b = await body(req); coord.unpin(p.id, b.by || who.name); return view(p.id); });
  route('POST', '/api/jobs/:id/event', async (req, p) => {
    const b = await body(req);
    const j = coord.get(p.id);
    coord.event({ kind: String(b.kind || 'note').slice(0, 20), jobId: p.id, host: j?.host, text: `${p.id}: ${String(b.text || '').slice(0, 500)}` });
    return { ok: true };
  });
  route('POST', '/api/hosts/:name/report', async (req, p) => coord.report(p.name, await body(req)));
  route('POST', '/api/hosts/:name/state', async (req, p, who) => { const b = await body(req); coord.setHostState(p.name, b.state, b.by || who.name); return { ok: true }; });
  route('POST', '/api/reload', async (req, p, who) => {
    if (!reload) throw new HttpError(404, 'this argusd cannot reload its settings');
    return reload(who.name);
  });
  route('POST', '/api/login-links', async (req) => ({ url: await auth.loginLink(publicUrl || `${secure(req) ? 'https' : 'http'}://${req.headers.host}`) }));

  function view(id) {
    const j = coord.get(id);
    if (!j) throw new HttpError(404, `no job ${id}`);
    return coord.view(j);
  }

  async function who(req) {
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) return auth.token(h.slice(7).trim());
    // the page: its session cookie is SameSite=Strict, and its changes must be JSON (below)
    return auth.session(cookies(req).argus_session);
  }

  const loggedIn = (req, res, s) => {
    res.writeHead(303, {
      location: '/',
      'set-cookie': `argus_session=${s}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure(req) ? '; Secure' : ''}`,
    });
    res.end();
  };
  const back = (res, why) => { res.writeHead(303, { location: `/?login=${why}` }); res.end(); };

  // the page's form: the password, from a form post
  async function passwordLogin(req, res) {
    if (!usePassword) return back(res, 'off');
    const addr = clientAddress(req);
    const pw = (await formBody(req)).get('password') || '';
    if (limit.blocked(addr)) return back(res, 'wait');
    if (await checkPassword(pw, password)) {
      limit.succeeded(addr);
      return loggedIn(req, res, await auth.newSession());
    }
    limit.failed(addr);
    console.log(`argusd: a wrong password from ${addr}`);
    await sleep(failDelayMs);
    return back(res, limit.blocked(addr) ? 'wait' : 'wrong');
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/login' && req.method === 'POST') return await passwordLogin(req, res);
      if (url.pathname === '/login') {
        const s = await auth.useLink(url.searchParams.get('t'));
        if (!s) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('That login link is used or out of date: make another with `argus login-link`.\n'); return; }
        return loggedIn(req, res, s);
      }
      if (url.pathname === '/logout' && req.method === 'POST') {
        await auth.logout(cookies(req).argus_session);
        res.writeHead(303, { location: '/', 'set-cookie': 'argus_session=; Path=/; Max-Age=0' });
        res.end();
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.re.exec(url.pathname);
          if (!m) continue;
          const p = {};
          r.keys.forEach((k, i) => { p[k] = decodeURIComponent(m[i + 1]); });
          let w = null;
          if (!r.open) {
            w = await who(req);
            if (!w) throw new HttpError(401, 'log in: a token (Authorization: Bearer), or the page\'s login (its password, or a link from `argus login-link`)');
            if (req.method !== 'GET' && !req.headers.authorization && !/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON only');
          }
          const out = await r.fn(req, p, w, url, res);
          if (!res.headersSent && !res.destroyed) send(res, 200, out);
          return;
        }
        throw new HttpError(404, 'no such call');
      }
      // the page
      let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (file.includes('..') || !/^[\w.-]+$/.test(file)) throw new HttpError(404, 'not found');
      const full = path.join(WEB, file);
      if (!fs.existsSync(full)) throw new HttpError(404, 'not found');
      // index.html names its files with ?v=<hash of the file>, so a cache in
      // between (a CDN that gives scripts hours of browser cache, say) can keep
      // each version as long as it likes: the next version has another address
      const versioned = file !== 'index.html' && url.searchParams.get('v') === webVersion(file);
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
        'content-security-policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      if (file === 'index.html') res.end(indexHtml());
      else fs.createReadStream(full).pipe(res);
    } catch (e) {
      // the coordinator's refusals are plain Errors (400); a bug is a TypeError or the like (500)
      const status = e.status || (e.constructor === Error ? 400 : 500);
      if (status === 500) console.error('argusd:', e);
      if (!res.headersSent && !res.destroyed) send(res, status, { error: e.message });
    }
  }

  const server = http.createServer(handle);
  // settings that a reload may change
  server.setPassword = p => { password = p; usePassword = !!(p && (p.plain || p.hash)); };
  server.setPublicUrl = u => { publicUrl = u || null; };
  server.requestTimeout = 0;          // long polls
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;
  return server;
}
