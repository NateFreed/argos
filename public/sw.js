/* The hub's service worker.
   - The app shell (index, styles, core modules, the sector modules) is cached at install, so the
     app opens offline and shows its last screen's empty states.
   - App files: network first (so every change shows up at once and modules never mix
     versions), with the cached copy used if the box doesn't answer within 4 s or is
     unreachable. Pattern from trumpet-practice's sw.js. Bump VERSION only to throw
     away everything cached.
   - /api/, /version.txt and /review/ (the design prototypes) always go to the network;
     /images/ (Image Studio, a separate server) is left alone entirely. /voice/ (the voice bridge
     and the speech detector, ~13 MB) uses the browser's own HTTP cache, not this one.
   - Notification taps keep the link's #/sector/path hash, so they open the right item.
   - Web Push: show every push as a notification (iOS drops the subscription of an app
     that receives pushes without showing them), and open the app when one is tapped. */
const VERSION = 'v3';
const CACHE = 'hub-' + VERSION;
const SHELL = ['/', '/app.css', '/tokens.css', '/app.js', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/apple-touch-icon.png', '/icons/favicon.svg',
  '/core/shell.js', '/core/dom.js', '/core/icons.js', '/core/api.js', '/core/events.js', '/core/fmt.js', '/core/ui.js',
  '/core/marks.js', '/core/tiles.js', '/core/board.js', '/core/convo.js', '/core/updates.js', '/core/wakelock.js',
  '/core/audio.js', '/core/push.js', '/core/speech.js', '/core/composer.js', '/core/md.js', '/core/modes.js',
  '/sectors/secretary/data.js', '/sectors/secretary/today.js', '/sectors/secretary/item.js', '/sectors/secretary/calendar.js',
  '/sectors/secretary/briefs.js', '/sectors/secretary/sector.js',
  '/sectors/secretary.js', '/sectors/study.js', '/sectors/builder.js', '/sectors/drop.js', '/sectors/settings.js',
  '/sectors/settings-pages.js'];
const NETWORK_WAIT_MS = 4000;

self.addEventListener('install', e => {
  // One missing file (a sector module renamed by another branch) mustn't stop the install.
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('hub-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function networkFirst(req, key) {
  return new Promise(resolve => {
    let settled = false;
    const fromCache = () => caches.match(key || req).then(hit => hit || caches.match(req, { ignoreSearch: true }));
    const timer = setTimeout(() => fromCache().then(hit => { if (hit && !settled) { settled = true; resolve(hit); } }), NETWORK_WAIT_MS);
    fetch(req).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(key || req, copy)); }
      clearTimeout(timer); if (!settled) { settled = true; resolve(r); }
    }).catch(() => {
      clearTimeout(timer);
      fromCache().then(hit => { if (!settled) { settled = true; resolve(hit || Response.error()); } });
    });
  });
}

/* The last notification tap, kept until the page picks it up. On iOS a message to a page that
   was frozen in the background is often lost, and openWindow can land on the start URL, so the
   page also asks for it (GET /sw-pending-open) on start and whenever it becomes visible. Kept in
   Cache Storage because the worker's globals don't survive it being stopped. */
const PENDING = 'argos-pending-open', PENDING_URL = '/sw-pending-open', PENDING_MAX_MS = 2 * 60 * 1000;
async function setPending(path) {
  try { const c = await caches.open(PENDING); await c.put(PENDING_URL, new Response(JSON.stringify({ path, at: Date.now() }), { headers: { 'Content-Type': 'application/json' } })); } catch (err) {}
}
async function takePending() {
  let out = { path: null };
  try {
    const c = await caches.open(PENDING); const r = await c.match(PENDING_URL);
    if (r) { const j = await r.json(); await c.delete(PENDING_URL); if (j && typeof j.path === 'string' && Date.now() - j.at < PENDING_MAX_MS) out = { path: sameOriginPath(j.path) }; }
  } catch (err) {}
  return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === PENDING_URL) { e.respondWith(takePending()); return; }
  if (url.pathname.startsWith('/api/') || url.pathname === '/version.txt') return;
  // The review prototypes are copied in at any time: always the network, never a cached copy.
  if (url.pathname.startsWith('/review/') || url.pathname === '/review') return;
  // Image Studio (~/Projects/image-studio), mounted at /images/ by `tailscale serve`: not the hub's
  // to answer or cache (it would otherwise be cached as the hub's offline copy of /).
  if (url.pathname.startsWith('/images/') || url.pathname === '/images') return;
  if (url.pathname.startsWith('/voice/')) return;
  // Range requests (audio) go straight to the network; a cached 200 can't answer them.
  if (req.headers.get('range')) return;
  if (req.mode === 'navigate') { e.respondWith(networkFirst(req, '/')); return; }
  e.respondWith(networkFirst(req));
});

/* ---------- Web Push ---------- */
const sameOriginPath = u => {
  try { const x = new URL(u || '/', location.origin); return x.origin === location.origin ? x.pathname + x.search + x.hash : '/'; }
  catch (e) { return '/'; }
};

async function tellPages(msg) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  wins.forEach(w => w.postMessage(msg));
}

self.addEventListener('push', e => {
  let n = {};
  try { n = e.data ? e.data.json() : {}; } catch (err) { n = { body: e.data ? e.data.text() : '' }; }
  const title = typeof n.title === 'string' && n.title ? n.title : 'New update';
  const body = typeof n.body === 'string' ? n.body : '';
  const opts = { body, icon: '/icons/icon-192.png', data: { url: sameOriginPath(n.url) }, timestamp: Date.now() };
  if (typeof n.tag === 'string' && n.tag) opts.tag = n.tag;
  if (n.silent === true) opts.silent = true;   // Settings › Notifications › Sound off
  e.waitUntil(Promise.all([
    self.registration.showNotification(title, opts),
    tellPages({ type: 'push', title, body, at: Date.now() }).catch(() => {}),
  ]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const path = sameOriginPath(e.notification.data && e.notification.data.url);
  e.waitUntil((async () => {
    await setPending(path);
    // The hub keeps it too (see /api/push/opened in src/app.ts); the page takes it from either.
    try { await fetch('/api/push/opened', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) }); } catch (err) {}
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find(w => new URL(w.url).origin === location.origin);
    if (win) {
      // The app is still open in the background: bring it forward and tell it why.
      try { await win.focus(); } catch (err) {}
      win.postMessage({ type: 'open', url: path });
      return;
    }
    await self.clients.openWindow(path);
  })());
});

/* The browser replaced the subscription (it expired or was rotated): subscribe again with
   the hub's key and tell the hub, so notifications keep arriving without a visit. */
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const { publicKey } = await (await fetch('/api/push/key', { cache: 'no-store' })).json();
    const b64 = publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - publicKey.length % 4) % 4);
    const sub = await self.registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(b64), c => c.charCodeAt(0)),
    });
    const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const old = e.oldSubscription && e.oldSubscription.endpoint;
    await post('/api/push/subscribe', { subscription: sub.toJSON(), replaces: old || undefined });
  })());
});
