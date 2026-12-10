/* Web Push on the page side (adapted from recipes's apps/web/src/lib/push.ts).
   On iPhone and iPad this works only in the Home Screen app (iOS 16.4+), and turning it
   on must come straight from a tap: turnOn() calls pushManager.subscribe() before any
   await, the way Apple's own example does, so the permission prompt is tied to the tap. */

export function support() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  return {
    ios, standalone,
    push: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    permission: 'Notification' in window ? Notification.permission : 'unsupported',
  };
}

export function deviceLabel() {
  const ua = navigator.userAgent, s = support();
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (s.ios && /Macintosh/.test(ua)) ? 'iPad'
    : /Macintosh/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : /Windows/.test(ua) ? 'Windows' : 'Device';
  if (device === 'iPhone' || device === 'iPad') return `${device} · ${s.standalone ? 'Home Screen app' : 'Safari'}`;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? (navigator.brave ? 'Brave' : 'Chrome')
    : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${device} · ${browser}${s.standalone ? ' web app' : ''}`;
}

export function keyBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64url.length % 4) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

function sameKey(sub, key) {
  const k = sub?.options?.applicationServerKey;
  if (!k) return true;   // can't tell; assume it matches
  const a = new Uint8Array(k), b = keyBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

/** This install's stable id (the same one Drop uses to address files to it). */
export function deviceId() {
  try {
    let id = localStorage.getItem('hub.device.id');
    if (!/^[a-f0-9]{16,40}$/.test(id || '')) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('hub.device.id', id);
    }
    return id;
  } catch { return ''; }
}

export const save = (sub, label) => post('/api/push/subscribe', { subscription: sub.toJSON(), label, device: deviceId() || undefined });

/** Call directly from a click handler: the subscribe() call must not wait on anything first. */
export function turnOn(reg, key, label) {
  const ask = reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  return ask.then(async sub => { await save(sub, label); return sub; });
}

export async function turnOff(reg) {
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  await post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}

/** On every start: re-send this device's subscription (the hub may have lost or pruned it),
    and drop one made with old keys. Returns the live subscription or null. */
export async function sync(reg, key, label) {
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return null;
  if (!sameKey(sub, key)) { await sub.unsubscribe(); return null; }
  await save(sub, label).catch(() => {});
  return sub;
}

export const sendTest = (delaySeconds = 0, endpoint) => post('/api/push/test', { delaySeconds, ...(endpoint ? { endpoint } : {}) });
