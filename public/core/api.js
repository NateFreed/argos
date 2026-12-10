/* The hub's JSON API from the page. api(path, {method, body}) -> parsed JSON; throws ApiError
   (with .status and .error) on any non-2xx. soft() turns a missing route (404) or an unreachable
   box into a fallback value, for screens that must show an empty state instead of an error while
   a route doesn't exist yet. */

export class ApiError extends Error {
  constructor(status, error, data) { super(error || `HTTP ${status}`); this.status = status; this.error = error; this.data = data; }
}

export async function api(path, opts = {}) {
  const method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
  const init = { method, cache: 'no-store', headers: {}, signal: opts.signal };
  if (opts.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  let r;
  try { r = await fetch(path.startsWith('/') ? path : '/api/' + path, init); }
  catch (e) { if (e && e.name === 'AbortError') throw e; throw new ApiError(0, 'offline'); }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!r.ok) throw new ApiError(r.status, (data && data.error) || `HTTP ${r.status}`, data);
  return data;
}

/** Like api(), but a 404, 405, 501 or no connection gives `fallback` instead of throwing. */
export async function soft(path, fallback = null, opts) {
  try { return await api(path, opts); }
  catch (e) {
    if (e instanceof ApiError && (e.status === 0 || e.status === 404 || e.status === 405 || e.status === 501 || e.status === 502 || e.status === 503)) return fallback;
    throw e;
  }
}

/** True when the error means "this route isn't there (yet)". */
export const missing = e => e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501);
