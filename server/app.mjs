// argusd's HTTP side: the API, logins and the page. node:http only.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, randomToken } from '../lib/util.mjs';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SESSION_DAYS = 30;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export class Auth {
  constructor(store) { this.store = store; this.tokens = new Map(); this.sessions = new Map(); }

  async token(raw) {
    if (!raw) return null;
    const h = sha256(raw);
    if (this.tokens.has(h)) return this.tokens.get(h);
    const r = await this.store.query('select name from tokens where hash = $1', [h]);
    if (!r.rows.length) return null;
    const who = { name: r.rows[0].name };
    this.tokens.set(h, who);
    this.store.write('update tokens set last_used = now() where hash = $1', [h]);
    return who;
  }

  async session(raw) {
    if (!raw) return null;
    const h = sha256(raw);
    const c = this.sessions.get(h);
    if (c && c.expires > Date.now()) return c.who;
    const r = await this.store.query('select expires_at from sessions where hash = $1 and expires_at > now()', [h]);
    if (!r.rows.length) return null;
    const who = { name: 'page' };
    this.sessions.set(h, { who, expires: new Date(r.rows[0].expires_at).getTime() });
    return who;
  }

  async loginLink(base) {
    const raw = randomToken();
    await this.store.query("insert into login_links (hash, expires_at) values ($1, now() + interval '15 minutes')", [sha256(raw)]);
    return `${base.replace(/\/$/, '')}/login?t=${raw}`;
  }

  // a link's one use: a session for the browser that opens it
  async useLink(raw) {
    const r = await this.store.query(`update login_links set used_at = now() where hash = $1 and used_at is null
      and expires_at > now() returning hash`, [sha256(raw || '')]);
    if (!r.rows.length) return null;
    const s = randomToken();
    await this.store.query(`insert into sessions (hash, expires_at) values ($1, now() + interval '${SESSION_DAYS} days')`, [sha256(s)]);
    return s;
  }

  async logout(raw) {
    if (!raw) return;
    this.sessions.delete(sha256(raw));
    await this.store.query('delete from sessions where hash = $1', [sha256(raw)]);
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

export function makeServer({ coord, store, auth = new Auth(store), publicUrl = null }) {
  const routes = [];
  const route = (method, pattern, fn, open = false) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, fn, open });
  };

  route('GET', '/api/health', () => ({ ok: true, db: !store.error, jobs: coord.jobs.size }), true);
  route('GET', '/api/state', () => coord.snapshot());
  route('POST', '/api/jobs', async (req, p, who) => {
    const spec = await body(req);
    const j = coord.createJob(spec, spec.client?.who || who.name);
    return coord.view(j);
  });
  route('GET', '/api/jobs/:id', (req, p) => view(p.id));
  route('GET', '/api/jobs/:id/wait', async (req, p, who, url, res) => {
    const ac = new AbortController();
    res.on('close', () => ac.abort());     // the client hung up (or the answer went)
    const v = await coord.wait(p.id, Number(url.searchParams.get('v') || 0), Math.min(Number(url.searchParams.get('ms') || 20000), 30000), ac.signal);
    if (!v) throw new HttpError(404, `no job ${p.id}`);
    return v;
  });
  route('POST', '/api/jobs/:id/started', async (req, p) => { coord.started(p.id, await body(req)); return view(p.id); });
  route('POST', '/api/jobs/:id/done', async (req, p) => { coord.done(p.id, await body(req)); return { ok: true }; });
  route('POST', '/api/jobs/:id/conflict', async (req, p) => { coord.conflict(p.id, (await body(req)).why || '?'); return view(p.id); });
  route('POST', '/api/jobs/:id/cancel', async (req, p, who) => { coord.cancel(p.id, (await body(req)).by || who.name); return view(p.id); });
  route('POST', '/api/jobs/:id/release', async (req, p, who) => { coord.release(p.id, (await body(req)).by || who.name); return { ok: true }; });
  route('POST', '/api/jobs/:id/move', async (req, p, who) => { const b = await body(req); coord.move(p.id, b.host, b.by || who.name); return view(p.id); });
  route('POST', '/api/jobs/:id/event', async (req, p) => {
    const b = await body(req);
    const j = coord.get(p.id);
    coord.event({ kind: String(b.kind || 'note').slice(0, 20), jobId: p.id, host: j?.host, text: `${p.id}: ${String(b.text || '').slice(0, 500)}` });
    return { ok: true };
  });
  route('POST', '/api/hosts/:name/report', async (req, p) => coord.report(p.name, await body(req)));
  route('POST', '/api/hosts/:name/state', async (req, p, who) => { const b = await body(req); coord.setHostState(p.name, b.state, b.by || who.name); return { ok: true }; });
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

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/login') {
        const s = await auth.useLink(url.searchParams.get('t'));
        if (!s) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('That login link is used or out of date: make another with `argus login-link`.\n'); return; }
        res.writeHead(303, {
          location: '/',
          'set-cookie': `argus_session=${s}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure(req) ? '; Secure' : ''}`,
        });
        res.end();
        return;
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
            if (!w) throw new HttpError(401, 'log in: a token (Authorization: Bearer) or a session from `argus login-link`');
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
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'content-security-policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      fs.createReadStream(full).pipe(res);
    } catch (e) {
      // the coordinator's refusals are plain Errors (400); a bug is a TypeError or the like (500)
      const status = e.status || (e.constructor === Error ? 400 : 500);
      if (status === 500) console.error('argusd:', e);
      if (!res.headersSent && !res.destroyed) send(res, status, { error: e.message });
    }
  }

  const server = http.createServer(handle);
  server.requestTimeout = 0;          // long polls
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;
  return server;
}
