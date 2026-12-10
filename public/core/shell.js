/* The app shell: hash router (#/<sector>/<path...>), the sidebar (700 px and up) and the phone
   tab bar, the Talk button, the update pill, notification links, and the ctx every sector gets.
   The module contract and ctx are documented in core/README.md; keep the two in step. */
import { h, ic, esc, fill, store, raw, marked } from './dom.js';
import { iconHtml } from './icons.js';
import { api, soft, ApiError } from './api.js';
import { on as onEvent } from './events.js';
import * as fmt from './fmt.js';
import { toast, sheet, actionSheet, initToast, closeTop, sheetOpen } from './ui.js';
import { setBusyCheck, ready as versionReady, checkNow } from './updates.js';
import { renderTiles } from './tiles.js';
import { renderBoard } from './board.js';
import { mark } from './marks.js';
import { runSetup } from './setup.js';

/** The sectors, in sidebar and tab order. Each is public/sectors/<id>.js. */
export const SECTOR_IDS = ['secretary', 'study', 'builder', 'drop', 'settings'];
const DEFAULT_HASH = '#/secretary/today';

const $ = id => document.getElementById(id);
const modules = new Map();     // id -> module (loaded)
const cssTried = new Set();
let current = null;            // { id, path, query, cleanup, scoped }
let navCache = new Map();      // id -> nav items
let talkHidden = false;
let renderSeq = 0;
let inAppSteps = 0;            // routes shown since the app opened (Back goes back only inside the app)

/* ---------- settings ---------- */
const DEFAULT_SECTORS = [
  { id: 'secretary', name: 'Secretary', enabled: true },
  { id: 'study', name: 'Study', enabled: true },
  { id: 'builder', name: 'Builder', enabled: true },
];
export const app = {
  settings: { user_name: '', box_name: document.title || 'Box', sectors: DEFAULT_SECTORS, claude_paused: false, plan_daily_cap_min: 240 },
};
async function loadSettings() {
  const s = await soft('/api/settings/app', null).catch(() => null);
  if (s && typeof s === 'object') Object.assign(app.settings, s.settings && typeof s.settings === 'object' ? s.settings : s);
  if (app.settings.time_zone) fmt.setTimeZone(app.settings.time_zone);   // the hub's zone: all times on screen follow it
  if (!Array.isArray(app.settings.sectors) || !app.settings.sectors.length) app.settings.sectors = DEFAULT_SECTORS;
}
const sectorInfo = id => app.settings.sectors.find(s => s.id === id);
const enabled = id => { const s = sectorInfo(id); return !s || s.enabled !== false; };
export const sectorName = id => sectorInfo(id)?.name || ({ secretary: 'Secretary', study: 'Study', builder: 'Builder', drop: 'Drop', settings: 'Settings' })[id] || id;

/* ---------- routes ---------- */
/** '#/secretary/calendar/week?date=2026-12-10' -> { id: 'secretary', path: ['calendar','week'], query } */
export function parseHash(hash = location.hash) {
  let s = String(hash || '').replace(/^#\/?/, '');
  let q = '';
  const qi = s.indexOf('?');
  if (qi >= 0) { q = s.slice(qi + 1); s = s.slice(0, qi); }
  const parts = s.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch (e) { return p; } });
  return { id: parts[0] || '', path: parts.slice(1), query: new URLSearchParams(q) };
}
export function toHash(target) {
  if (!target) return DEFAULT_HASH;
  if (target.startsWith('#')) return target;
  return '#/' + target.replace(/^\/+/, '');
}
export function go(target, opts = {}) {
  const hash = toHash(target);
  if (opts.replace) { history.replaceState(null, '', hash); route(); }
  else if (location.hash === hash) route();
  else location.hash = hash;
}

/** Maps the links the hub puts in notifications (mail, calendar reminders and invite questions)
    to app routes. New notifications should use the hashes directly. */
export function notificationHash(search) {
  const q = new URLSearchParams(search || '');
  const open = q.get('open');
  if (open) {
    const m = /^mail\/(\d+)$/.exec(open);
    if (m) return `#/secretary/mail/${m[1]}`;
    const b = /^brief\/(\d+)$/.exec(open);
    if (b) return `#/secretary/briefs/${b[1]}`;
  }
  if (q.get('view') === 'calendar') {
    if (/^\d+$/.test(q.get('event') || '')) return `#/secretary/calendar/event/${q.get('event')}`;
    if (/^\d+$/.test(q.get('ask') || '')) return `#/secretary/calendar/ask/${q.get('ask')}`;
    return '#/secretary/calendar';
  }
  if (q.get('view') === 'brief') return '#/secretary/briefs/latest';
  return null;
}
function openLink(url) {
  let u;
  try { u = new URL(url || '/', location.origin); } catch (e) { return; }
  if (u.origin !== location.origin) return;
  const hash = u.hash && u.hash.startsWith('#/') ? u.hash : notificationHash(u.search);
  if (hash) go(hash);
}

/* ---------- modules ---------- */
async function load(id) {
  if (modules.has(id)) return modules.get(id);
  const m = (await import(`/sectors/${id}.js`)).default;
  if (!m || typeof m.render !== 'function') throw new Error(`sectors/${id}.js has no default export with render()`);
  modules.set(id, m);
  loadCss(id, m);
  return m;
}
function loadCss(id, m) {
  if (cssTried.has(id) || m.css === false) return;
  cssTried.add(id);
  // The optional stylesheet: only linked if it's there, so a sector without one costs a HEAD.
  fetch(`/sectors/${id}.css`, { method: 'HEAD' }).then(r => {
    if (r.ok && (r.headers.get('content-type') || '').includes('css')) document.head.append(h('link', { rel: 'stylesheet', href: `/sectors/${id}.css` }));
  }).catch(() => {});
}

/* ---------- ctx ---------- */
const base = {
  api, soft, ApiError,
  go, toast, sheet, actionSheet,
  esc, h, ic, raw, fill, store, fmt, mark, marked,
  icon: (name, size, width, cls) => ic(name, size, width, cls),
  iconHtml,
  get settings() { return app.settings; },
  get boxName() { return app.settings.box_name || document.title || 'Box'; },
  get userName() { return app.settings.user_name || ''; },
  sectorName,
  talk: (target, opts) => talkTo(target, opts),
  tiles: (el, place, opts) => renderTiles(el, place, scopedFor(el), opts),
  board: (el, sector, opts) => renderBoard(el, sector, scopedFor(el), opts),
  refreshNav: id => refreshNav(id),
  isWide: () => matchMedia('(min-width: 700px)').matches,
  get route() { return current ? { id: current.id, path: current.path.slice(), query: current.query } : parseHash(); },
  back: fallback => { if (inAppSteps > 1) history.back(); else go(fallback || DEFAULT_HASH, { replace: true }); },
  hideTalk: (on = true) => { talkHidden = !!on; paintTalk(); },
};

/** A ctx whose on() subscriptions end with the current screen. */
function makeScoped() {
  const offs = [];
  const c = Object.create(base);
  c.on = (kind, fn) => { const off = onEvent(kind, fn); offs.push(off); return off; };
  c.onCleanup = fn => offs.push(fn);
  c.dispose = () => { while (offs.length) { try { offs.pop()(); } catch (e) {} } };
  return c;
}
let scopedNow = null;
const scopedFor = () => scopedNow || makeScoped();
/** The ctx for code outside a screen (the conversation sheet, sector-independent helpers). */
export const globalCtx = Object.assign(Object.create(base), { on: onEvent, onCleanup: () => {}, dispose: () => {} });

/* ---------- rendering ---------- */
async function route() {
  let r = parseHash();
  if (!r.id) { go(DEFAULT_HASH, { replace: true }); return; }
  if (!SECTOR_IDS.includes(r.id) || (!enabled(r.id) && r.id !== 'settings')) { go(DEFAULT_HASH, { replace: true }); return; }
  const seq = ++renderSeq;
  inAppSteps++;
  if (current) {
    try { current.cleanup && current.cleanup(); } catch (e) { console.error(e); }
    current.scoped.dispose();
  }
  const scoped = makeScoped();
  scopedNow = scoped;
  current = { id: r.id, path: r.path, query: r.query, cleanup: null, scoped };
  talkHidden = false;
  const content = $('content');
  let m;
  try { m = await load(r.id); }
  catch (e) {
    if (seq !== renderSeq) return;
    fill(content, h('div', { class: 'card stub' }, ic('warn', 28), h('b', null, `Couldn’t open ${sectorName(r.id)}`), String(e.message || e)));
    paintChrome(); return;
  }
  if (seq !== renderSeq) return;
  const el = h('div', { class: 'view slide', data: { sector: r.id } });
  // The leads and Builder agents are Claude Code sessions: without it, say so above the page instead of failing.
  if (!features.claude && CLAUDE_SECTORS.includes(r.id)) content.replaceChildren(claudeNotice(sectorName(r.id)), el);
  else content.replaceChildren(el);
  $('scroller').scrollTop = 0;
  try { current.cleanup = m.render(el, r.path, scoped) || null; }
  catch (e) { console.error(e); fill(el, h('div', { class: 'card stub' }, ic('warn', 28), h('b', null, 'Something went wrong'), String(e.message || e))); }
  paintChrome();
}

/* ---------- sidebar + tab bar ---------- */
async function navFor(id) {
  const m = await load(id).catch(() => null);
  if (!m || typeof m.nav !== 'function') return [];
  try { const items = await m.nav(globalCtx); return Array.isArray(items) ? items : []; } catch (e) { console.error(e); return []; }
}
async function refreshNav(id) {
  const ids = id ? [id] : SECTOR_IDS;
  await Promise.all(ids.map(async s => { navCache.set(s, await navFor(s)); }));
  paintChrome();
}

function isOn(itemPath, curId, curPath) {
  const p = itemPath.split('/').filter(Boolean);
  const cur = [curId, ...curPath];
  if (p.length > cur.length) return false;
  return p.every((x, i) => x === cur[i]);
}
/** The nav item that matches the current route best (longest path). */
function bestItem(items, curId, curPath) {
  let best = null;
  for (const it of items) if (it.path && isOn(it.path, curId, curPath) && (!best || it.path.length > best.path.length)) best = it;
  return best;
}

const folded = store.get('fold', {});
function paintChrome() {
  const cur = current || { id: '', path: [] };
  const side = $('side-nav');
  const kids = [h('div', { class: 'side-app' }, base.boxName)];
  const all = SECTOR_IDS.flatMap(id => (navCache.get(id) || []).map(it => ({ ...it, _s: id })));
  const best = bestItem(all, cur.id, cur.path);
  // A nav item may name another item's path as its group: the group's row gets a chevron that folds
  // its items away (remembered, like the sector headers). Folded, the group's row lights up for them.
  const groups = new Set(all.map(it => it.group).filter(Boolean));
  const groupOpen = path => folded['item:' + path] !== true;
  const item = it => {
    const hiddenBest = best && best.group === it.path && !groupOpen(it.path);
    const on = best === it || hiddenBest;
    const glyph = it.mono ? h('span', { class: 'mono-sq' }, it.mono) : it.dot ? h('span', { class: `dot st-${it.dot}` }) : it.icon ? (String(it.icon).startsWith('<svg') ? raw(it.icon) : ic(it.icon, 22)) : null;
    const row = h('button', { class: ['side-item', it.sub && 'sub', it.mono && 'crs', on && 'on', groups.has(it.path) && 'has-fold'], type: 'button', 'aria-current': best === it ? 'page' : null, on: { click: () => go(it.path) } },
      glyph, h('span', { class: 'side-l' }, it.label),
      it.badge ? h('span', { class: ['side-n', it.badgeNew !== false && 'new'] }, String(it.badge)) : null);
    // it.more: a ⋯ button on the row that goes to that link (a page that opens its own menu).
    if (it.more && !groups.has(it.path)) return h('div', { class: ['side-row', on && 'on'] }, row.classList.add('has-more') || row,
      h('button', { class: 'side-fold side-more', type: 'button', 'aria-label': it.moreLabel || `More for ${it.label}`, on: { click: e => { e.stopPropagation(); go(it.more); } } }, ic('more', 18, 2)));
    if (!groups.has(it.path)) return row;
    const open = groupOpen(it.path);
    const n = all.filter(x => x.group === it.path).length;
    return h('div', { class: ['side-row', on && 'on'] }, row,
      h('button', { class: 'side-fold', type: 'button', 'aria-expanded': String(open), 'aria-label': `${open ? 'Hide' : 'Show'} the ${n} item${n === 1 ? '' : 's'} under ${it.label}`,
        on: { click: e => { e.stopPropagation(); folded['item:' + it.path] = open; store.set('fold', folded); paintChrome(); } } }, ic('down', 14, 2.4)));
  };
  const shortWin = innerHeight < 640;
  for (const id of SECTOR_IDS) {
    if (!enabled(id) && id !== 'settings') continue;
    const m = modules.get(id);
    const items = (navCache.get(id) || []).map(it => ({ ...it, _s: id }));
    // match by identity against `all`
    const mapped = items.map(it => all.find(a => a._s === id && a.path === it.path && a.label === it.label) || it);
    if (!m) continue;
    if (m.section === false) {
      if (id === 'settings') kids.push(h('div', { class: 'side-sp' }));
      else kids.push(h('div', { class: 'side-gap' }));
      mapped.forEach(it => kids.push(item(it)));
      continue;
    }
    const open = folded[id] != null ? !folded[id] : !(shortWin && cur.id !== id);
    kids.push(h('button', { class: 'side-h fold', type: 'button', 'aria-expanded': String(open), on: { click: () => { folded[id] = open; store.set('fold', folded); paintChrome(); } } },
      m.title || sectorName(id), ic('down', 14, 2.4)));
    if (open) mapped.forEach(it => { if (!it.group || groupOpen(it.group)) kids.push(item(it)); });
  }
  fill(side, kids);

  // Tab bar (phone): one tab per sector that has one.
  const tabs = SECTOR_IDS.filter(id => (enabled(id) || id === 'settings') && modules.get(id)?.tab).map(id => ({ id, ...modules.get(id).tab }));
  fill($('tabbar'), tabs.map(t => {
    const on = cur.id === t.id;
    return h('button', { class: ['tab', on && 'on'], type: 'button', 'aria-current': on ? 'page' : null, on: { click: () => go(on && cur.path.length ? t.path : t.path) } },
      String(t.icon || '').startsWith('<svg') ? raw(t.icon) : ic(t.icon || 'list', 24), t.label,
      t.badge ? h('span', { class: ['badge', t.badgeNew && 'new'] }, String(t.badge)) : null);
  }));
  $('tabbar').style.setProperty('grid-template-columns', `repeat(${Math.max(tabs.length, 1)},minmax(0,1fr))`);
  paintTalk();
}

/** A module can set a badge on its own tab (e.g. new items). */
export function setTabBadge(id, badge, isNew = true) {
  const m = modules.get(id);
  if (!m || !m.tab) return;
  m.tab.badge = badge || null; m.tab.badgeNew = isNew;
  paintChrome();
}
base.setBadge = setTabBadge;

/* ---------- Talk ---------- */
const DEFAULT_TARGET = { thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, sector: 'secretary' };
let lastTarget = store.get('talk.last', DEFAULT_TARGET);
function currentTarget() {
  const m = current && modules.get(current.id);
  let t = null;
  try { t = m && typeof m.talk === 'function' ? m.talk(current.path, base) : null; } catch (e) { t = null; }
  return t && t.thread ? t : lastTarget || DEFAULT_TARGET;
}
function paintTalk() {
  const t = currentTarget();
  $('talk-label').textContent = 'Talk to ' + t.name;
  $('fab').setAttribute('aria-label', 'Talk to ' + t.name);
  $('fab').hidden = talkHidden;
}
let convoMod = null;
function talkTo(target, opts = {}) {
  const t = target && target.thread ? target : currentTarget();
  lastTarget = { thread: t.thread, name: t.name, chip: t.chip, lead: t.lead, hue: t.hue, sector: t.sector };
  store.set('talk.last', lastTarget);
  // Synchronous once loaded (it's preloaded at start), so voice starts inside the tap as iOS needs.
  if (convoMod) { convoMod.open(t, { ...opts, ctx: globalCtx }); return; }
  import('./convo.js').then(m => { convoMod = m; m.open(t, { ...opts, ctx: globalCtx }); });
}
export const openTalk = talkTo;

/* ---------- what this box has set up (GET /api/features) ---------- */
/** { voice, llm, mail, claude, builder }; until the hub answers, everything counts as there. Parts that
    aren't set up are hidden with a class on <html>: no-voice (the mic and live-voice buttons), no-claude. */
export const features = { voice: true, llm: true, mail: true, claude: true, builder: true };
const CLAUDE_SECTORS = ['secretary', 'study', 'builder'];
export const claudeNotice = name => h('div', { class: 'claude-off', role: 'note' },
  `Claude Code isn’t set up on this box, so ${name} can’t answer yet. Install it, sign in once with “claude”, then restart the hub.`);
async function loadFeatures() {
  try {
    const r = await fetch('/api/features', { cache: 'no-store' });
    if (r.ok) Object.assign(features, await r.json());
  } catch (e) {}
  window.HubFeatures = features;
  const root = document.documentElement;
  root.classList.toggle('no-voice', !features.voice);
  root.classList.toggle('no-claude', !features.claude);
}

/* ---------- start ---------- */
export async function start() {
  initToast();
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTop(); });
  // The Talk button (the floating one on the phone, and the sidebar row) opens the conversation with its three ways in:
  // type, the mic (dictation into the box) or the wave (live voice). Nothing starts listening on its own.
  for (const b of [$('fab'), $('side-talk')]) b.addEventListener('click', () => talkTo(null));

  // Updates never interrupt a conversation or an open sheet.
  setBusyCheck(() => (convoMod && convoMod.isOpen()) || sheetOpen());

  // Notification taps: a cold start comes in with ?open=…/?view=… (old links) or a hash.
  const fromNote = notificationHash(location.search);
  if (location.search) history.replaceState(null, '', location.pathname + (fromNote || location.hash || DEFAULT_HASH));
  navigator.serviceWorker?.addEventListener('message', e => {
    const m = e.data || {};
    if (m.type === 'open') {   // handled: clear both copies
      openLink(m.url);
      fetch('/sw-pending-open', { cache: 'no-store' }).catch(() => {});
      fetch('/api/push/opened/take', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    }
  });
  // A notification tap whose message was lost (iOS freezes background pages): ask the worker.
  const pendingOpen = async () => {
    let path = null;
    if (navigator.serviceWorker?.controller) {
      try { const r = await fetch('/sw-pending-open', { cache: 'no-store' }); const j = await r.json(); path = j && j.path; } catch (e) {}
    }
    // The hub's copy: also works when this page isn't controlled by the worker (e.g. right after an update).
    try { const r = await fetch('/api/push/opened/take', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: '{}' }); const j = await r.json(); path = path || (j && j.path); } catch (e) {}
    if (path) openLink(path);
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pendingOpen(); });

  await Promise.all([loadSettings(), loadFeatures()]);
  // First run: ask who the hub is for before showing anything else (public/core/setup.js).
  if (app.settings.setup_done === false) Object.assign(app.settings, await runSetup(app.settings, features));
  window.addEventListener('hashchange', route);
  // Load every enabled sector's module for the sidebar and tab bar, then route.
  await Promise.all(SECTOR_IDS.map(id => load(id).catch(e => console.error(`sector ${id}`, e))));
  SECTOR_IDS.forEach(id => navCache.set(id, []));
  paintChrome();
  await route();
  pendingOpen();
  refreshNav();
  import('./convo.js').then(m => { convoMod = convoMod || m; }).catch(() => {});
  onEvent('settings', async () => { const tz = fmt.timeZone(); await loadSettings(); refreshNav(); if (fmt.timeZone() !== tz) route(); });   // a new zone: redraw so every time matches
  onEvent('sectors', () => refreshNav());

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(e => console.warn('service worker', e));
  }
  versionReady.then(() => {});
  window.addEventListener('focus', () => checkNow());
}
