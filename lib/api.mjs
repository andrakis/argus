// The coordinator's HTTP API, from a client or an agent.
export class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

export class Api {
  constructor({ url, token }) { this.url = url.replace(/\/$/, ''); this.token = token; }

  // status 0: the coordinator did not answer
  async call(method, path, body, timeoutMs = 15000, signal = null) {
    let res;
    try {
      const t = AbortSignal.timeout(timeoutMs);
      res = await fetch(this.url + path, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([t, signal]) : t,
      });
    } catch (e) {
      throw new ApiError(0, `no answer from ${this.url} (${e.cause?.code || e.name || e.message})`);
    }
    let out;
    try { out = await res.json(); } catch { out = {}; }
    if (!res.ok) throw new ApiError(res.status, out.error || `HTTP ${res.status}`);
    return out;
  }

  get(path, t) { return this.call('GET', path, undefined, t); }
  post(path, body = {}, t) { return this.call('POST', path, body, t); }
}
