/* Live updates: one EventSource on GET /api/events for the whole app.
   The hub sends `event: change` with data {"type": "<kind>", "id": <id|null>}; on(kind, fn)
   subscribes (kind '*' gets every change) and returns the unsubscribe function.
   If the route isn't there or the box is unreachable it retries with a growing delay (max 60 s),
   and it reconnects when the app comes back to the front. While disconnected, on('reconnect')
   listeners are told when it's back so screens can refetch what they missed. */

const subs = new Map();   // kind -> Set(fn)
let es = null, retry = 2000, timer = null, wasDown = false;

export function on(kind, fn) {
  if (!subs.has(kind)) subs.set(kind, new Set());
  subs.get(kind).add(fn);
  connect();
  return () => subs.get(kind)?.delete(fn);
}

function emit(kind, data) {
  for (const k of [kind, '*']) for (const fn of subs.get(k) || []) { try { fn(data); } catch (e) { console.error('event handler failed', e); } }
}

/** For tests and in-page changes: tell every subscriber, as if the hub had. */
export const publishLocal = (type, id = null) => emit(type, { type, id });

function connect() {
  if (es || timer || typeof EventSource === 'undefined') return;
  es = new EventSource('/api/events');
  es.addEventListener('open', () => {
    retry = 2000;
    if (wasDown) { wasDown = false; emit('reconnect', { type: 'reconnect', id: null }); }
  });
  es.addEventListener('change', e => {
    let d = null;
    try { d = JSON.parse(e.data); } catch (err) { return; }
    if (d && typeof d.type === 'string') emit(d.type, d);
  });
  es.addEventListener('error', () => {
    if (es && es.readyState === EventSource.CONNECTING) return;  // the browser retries by itself
    es && es.close(); es = null; wasDown = true;
    timer = setTimeout(() => { timer = null; connect(); }, retry);
    retry = Math.min(retry * 2, 60000);
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!es && timer) { clearTimeout(timer); timer = null; retry = 2000; connect(); }
});
