/* Tiles (design/shared/tiles.md): a fixed catalog that agents fill with data, never UI code.
   renderTiles(el, place, ctx) draws the slot for a place ('today', 'course:<code>',
   'project:<id>', 'sector:<id>') from GET /api/tiles?place=, keeps it live on 'tiles' events,
   shows proposed tiles as an accept card ("Keep this on Today?" Keep / Just today / No) and gives
   each tile a "…" menu (Keep it for good / Just for today / Remove). Every tile's text goes in
   as text. An empty slot draws nothing. */
import { h, ic } from './dom.js';
import { soft, api } from './api.js';
import * as fmt from './fmt.js';
import { toast, actionSheet } from './ui.js';

const norm = k => String(k || '').toLowerCase().replace(/[-_\s]/g, '');
export const KINDS = {
  checklist: { name: 'Checklist', icon: 'list' },
  progress: { name: 'Progress', icon: 'bars' },
  reading: { name: 'Reading tracker', icon: 'book', wide: false },
  readingtracker: { name: 'Reading tracker', icon: 'book' },
  countdown: { name: 'Countdown', icon: 'clock' },
  focus: { name: 'Focus block', icon: 'clock', wide: true },
  focusblock: { name: 'Focus block', icon: 'clock', wide: true },
  timer: { name: 'Timer', icon: 'clock' },
  note: { name: 'Note', icon: 'doc' },
  list: { name: 'List', icon: 'list' },
  quickask: { name: 'Quick ask', icon: 'ask' },
  chart: { name: 'Small chart', icon: 'bars' },
  smallchart: { name: 'Small chart', icon: 'bars' },
};
export const kindInfo = k => KINDS[norm(k)] || { name: String(k || 'Tile'), icon: 'doc' };

const placeWord = place => place === 'today' ? 'Today' : place.startsWith('course:') ? 'this course' : place.startsWith('project:') ? 'this project' : 'this page';
export function lifeLabel(t) {
  if (t.lifetime === 'today') return 'Just today';
  if (t.lifetime === 'until' && t.until_date) return 'Until ' + fmt.dayLabel(t.until_date);
  return 'Permanent';
}
function lifeTag(t) {
  if (t.lifetime === 'today') return h('span', { class: 'tg' }, 'Today only');
  if (t.lifetime === 'until' && t.until_date) return h('span', { class: 'tg' }, 'Until ' + fmt.wd(t.until_date));
  return null;
}
export function whoAdded(t) {
  const by = String(t.added_by || '');
  if (!by || by === 'owner' || by === 'you' || by === 'user') return 'You asked';
  return by.charAt(0).toUpperCase() + by.slice(1);
}
const data = t => { if (t.data && typeof t.data === 'object') return t.data; try { return JSON.parse(t.data || '{}') || {}; } catch (e) { return {}; } };
const num = v => Number.isFinite(Number(v)) ? Number(v) : 0;
const bar = frac => { const i = h('i'); i.style.width = Math.max(0, Math.min(100, frac * 100)) + '%'; return h('div', { class: 'tb-bar' }, i); };
/** 'HH:MM' or ms -> minutes. */
const minutes = v => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v) ? Number(v.split(':')[0]) * 60 + Number(v.split(':')[1]) : v ? fmt.minOf(v) : null;

const timers = new Map();   // tile id -> { left, run, t0 } (kept while the page lives)

function body(t, ctx) {
  const d = data(t);
  switch (norm(t.kind)) {
    case 'checklist': {
      const items = (Array.isArray(d.items) ? d.items : []).slice(0, 8).map(x => Array.isArray(x) ? { text: x[0], done: !!x[1] } : typeof x === 'object' && x ? { text: x.text ?? x.label, done: !!x.done } : { text: x, done: false });
      const local = ctx.store.get('tile.ck.' + t.id, {});
      return h('div', { class: 'tb-cl' }, items.map((x, i) => {
        const on = local[i] ?? x.done;
        return h('button', { class: ['tb-ck', on && 'on'], type: 'button', 'aria-pressed': String(on), on: { click: e => {
          const now = !(local[i] ?? x.done); local[i] = now; ctx.store.set('tile.ck.' + t.id, local);
          const b = e.currentTarget; b.classList.toggle('on', now); b.setAttribute('aria-pressed', String(now)); b.firstChild.replaceChildren(now ? ic('check', 12, 3) : '');
        } } }, h('span', { class: 'tb-box' }, on ? ic('check', 12, 3) : null), String(x.text ?? ''));
      }));
    }
    case 'progress': {
      const done = num(d.done), total = num(d.total) || 1;
      return [h('div', { class: 'tb-big' }, `${done} of ${num(d.total)}`), bar(done / total), d.unit ? h('div', { class: 'tb-sub' }, String(d.unit)) : null];
    }
    case 'reading': case 'readingtracker': {
      const done = num(d.done), total = num(d.total) || 1;
      return [h('div', { class: 'tb-big' }, String(d.today || d.book || d.title || '')), bar(done / total),
        h('div', { class: 'tb-row' }, h('span', null, `${done} of ${num(d.total)} ${d.unit || 'pages'}${d.est ? ' · ' + d.est : ''}`))];
    }
    case 'countdown': {
      const at = d.at || d.date || d.when;
      const when = at ? (/^\d{4}-\d{2}-\d{2}$/.test(at) ? (() => { const n = fmt.daysBetween(fmt.today(), at); return n <= 0 ? 'Today' : n === 1 ? 'Tomorrow' : `in ${n} days`; })() : fmt.until(at)) : String(d.text || '');
      return [h('div', { class: 'tb-big' }, when), d.label || d.sub ? h('div', { class: 'tb-sub' }, String(d.label || d.sub)) : null];
    }
    case 'focus': case 'focusblock': {
      const s = minutes(d.start), e = minutes(d.end);
      return [h('div', { class: 'gl-t' }, 'Lock in: ', h('b', null, String(d.task || t.title || '')), s != null && e != null ? ' · ' + fmt.rng(s, e) : ''),
        d.est ? h('div', { class: 'tb-sub' }, String(d.est)) : null,
        h('div', { class: 'tb-row' }, h('span'), h('button', { class: 'mini-btn', type: 'button', on: { click: () => ctx.go(d.open || '#/study/plan') } }, 'Start'))];
    }
    case 'timer': {
      const st = timers.get(t.id) || { left: num(d.seconds) || num(d.minutes) * 60 || 25 * 60, run: false, t0: 0 };
      timers.set(t.id, st);
      const left = () => Math.max(0, st.left - (st.run ? (Date.now() - st.t0) / 1000 : 0));
      const big = h('div', { class: 'tb-big', data: { tt: t.id } }, fmt.mmss(left()));
      const btn = h('button', { class: 'mini-btn', type: 'button' }, st.run ? 'Stop' : 'Start');
      let tick = null;
      const run = () => { clearInterval(tick); if (st.run) tick = setInterval(() => { if (!big.isConnected) { clearInterval(tick); return; } big.textContent = fmt.mmss(left()); if (left() <= 0) { st.run = false; st.left = 0; btn.textContent = 'Start'; clearInterval(tick); } }, 1000); };
      btn.addEventListener('click', () => { if (st.run) { st.left = left(); st.run = false; } else { st.t0 = Date.now(); st.run = true; } btn.textContent = st.run ? 'Stop' : 'Start'; run(); });
      run();
      return [big, h('div', { class: 'tb-row' }, h('span', null, String(d.label || d.sub || '')), btn)];
    }
    case 'note': return h('div', { class: 'tb-sub tb-note' }, String(d.text || ''));
    case 'list': {
      const rows = (Array.isArray(d.rows) ? d.rows : Array.isArray(d.items) ? d.items : []).slice(0, 6).map(r => Array.isArray(r) ? r : [r.label, r.value]);
      return h('div', { class: 'tb-cl' }, rows.map(([l, v]) => h('div', { class: 'tb-row' }, h('span', null, String(l ?? '')), h('b', null, String(v ?? '')))));
    }
    case 'quickask': {
      const q = String(d.question || d.text || '');
      return [h('div', { class: 'tb-sub tb-note' }, q), h('div', { class: 'tb-row' }, h('span'), h('button', { class: 'mini-btn', type: 'button', on: { click: () => ctx.talk({ thread: d.thread || 'secretary', name: d.name || 'Secretary', ask: q }) } }, d.label || 'Ask'))];
    }
    case 'chart': case 'smallchart': {
      const vals = (Array.isArray(d.bars) ? d.bars : Array.isArray(d.values) ? d.values : []).slice(0, 14).map(num);
      const labs = Array.isArray(d.labels) ? d.labels : Array.isArray(d.lab) ? d.lab : [];
      const m = Math.max(...vals, 1);
      return [h('div', { class: 'tb-chart' }, vals.map((v, i) => { const bi = h('i'); bi.style.height = Math.max(4, v / m * 100) + '%'; if (!v) bi.style.opacity = '.35'; return h('span', null, bi, h('b', null, String(labs[i] ?? ''))); })),
        d.caption || d.sub ? h('div', { class: 'tb-sub' }, String(d.caption || d.sub)) : null];
    }
    default: return h('div', { class: 'tb-sub' }, 'This tile kind isn’t in the catalog yet.');
  }
}

export function tileEl(t, ctx, { preview = false, onChange } = {}) {
  const k = kindInfo(t.kind);
  const more = preview ? null : h('button', { class: 'ti-m', type: 'button', 'aria-label': `Options for ${t.title || k.name}`, on: { click: () => tileMenu(t, ctx, onChange) } }, ic('more', 18, 2));
  return h('div', { class: ['tile', k.wide && 'wide'] },
    h('div', { class: 'ti-h' }, h('span', { class: 'ti-t' }, String(t.title || k.name)), more),
    body(t, ctx),
    preview ? null : h('div', { class: 'ti-f' }, lifeTag(t), h('span', null, `${whoAdded(t)} · ${t.created_at ? fmt.ago(t.created_at) : ''}`)));
}

function tileMenu(t, ctx, onChange) {
  const keep = lifetime => api(`/api/tiles/${t.id}/keep`, { method: 'POST', body: { lifetime } })
    .then(() => { toast(lifetime === 'permanent' ? 'Kept for good' : 'Just for today', { undo: undoTiles(onChange) }); onChange && onChange(); })
    .catch(e => toast(`Couldn’t change it: ${e.message}`));
  actionSheet(String(t.title || 'Tile'), [
    { label: 'Keep it for good', run: () => keep('permanent') },
    { label: 'Just for today', run: () => keep('today') },
    { label: 'Remove', danger: true, run: () => removeTile(t, onChange) },
  ]);
}
export const undoTiles = onChange => () => api('/api/tiles/undo', { method: 'POST', body: {} }).then(() => { toast('Undone'); onChange && onChange(); });
export function removeTile(t, onChange) {
  return api(`/api/tiles/${t.id}/remove`, { method: 'POST', body: {} })
    .then(() => { toast('Removed', { undo: undoTiles(onChange) }); onChange && onChange(); })
    .catch(e => toast(`Couldn’t remove it: ${e.message}`));
}

const listOf = r => Array.isArray(r) ? r : r && Array.isArray(r.tiles) ? r.tiles : [];

/** Draws the tile slot for a place into el and keeps it live. opts.heading: show the "Tiles · Layout" header. */
export function renderTiles(el, place, ctx, opts = {}) {
  let alive = true;
  const draw = async () => {
    const tiles = listOf(await soft('/api/tiles?place=' + encodeURIComponent(place), [])).filter(t => !t.removed_at);
    if (!alive) return;
    const proposed = tiles.filter(t => t.proposed);
    const shown = tiles.filter(t => !t.proposed);
    if (!tiles.length) { el.replaceChildren(); el.hidden = true; return; }
    el.hidden = false;
    const kids = [];
    if (opts.heading !== false) kids.push(h('div', { class: 'sec-h sec-h-sm' }, 'Tiles', h('span', { class: 'r' }, h('button', { class: 'link', type: 'button', on: { click: () => ctx.go('#/settings/layout') } }, 'Layout'))));
    for (const t of proposed) {
      const answer = lifetime => (lifetime ? api(`/api/tiles/${t.id}/keep`, { method: 'POST', body: { lifetime } }) : api(`/api/tiles/${t.id}/remove`, { method: 'POST', body: {} }))
        .then(() => { toast(lifetime === 'permanent' ? `Kept on ${placeWord(place)}` : lifetime ? 'Just for today' : 'Not added', { undo: undoTiles(draw) }); draw(); })
        .catch(e => toast(`Couldn’t answer: ${e.message}`));
      kids.push(h('div', { class: 'card tq' },
        h('div', { class: 'tq-k' }, ic('spark', 14, 2), `Keep this on ${placeWord(place)}?`, h('span', null, whoAdded(t))),
        data(t).why ? h('p', { class: 'tq-w' }, String(data(t).why)) : null,
        tileEl(t, ctx, { preview: true }),
        h('div', { class: 'ask-b' },
          h('button', { class: 'btn fill', type: 'button', on: { click: () => answer('permanent') } }, 'Keep'),
          h('button', { class: 'btn tint', type: 'button', on: { click: () => answer('today') } }, 'Just today'),
          h('button', { class: 'btn gray', type: 'button', on: { click: () => answer(null) } }, 'No'))));
    }
    if (shown.length) kids.push(h('div', { class: 'tiles' }, shown.map(t => tileEl(t, ctx, { onChange: draw }))));
    el.replaceChildren(...kids);
  };
  draw();
  const off = ctx.on('tiles', draw);
  return () => { alive = false; off && off(); };
}
