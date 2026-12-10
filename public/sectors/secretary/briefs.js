/* Briefs: the card on Today, the list, and one brief (bottom line first, then short subheadings), with
   the spoken version played sentence by sentence through POST /api/voice/speak. Only a Play tap
   starts audio; nothing autoplays. Section order and hidden sections are kept on this device. */
import { fill } from '/core/dom.js';
import * as fmt from '/core/fmt.js';
import { SentencePlayer } from '/core/speech.js';

const KIND = { morning: { n: 'Morning brief', ic: 'sun' }, evening: { n: 'Evening brief', ic: 'moon' } };
const kindOf = b => KIND[b.kind] || { n: 'Brief', ic: 'doc' };
const list = (r, k) => Array.isArray(r) ? r : r && Array.isArray(r[k]) ? r[k] : [];
const rate = () => { try { return window.NucVoice && window.NucVoice.rate || Number(localStorage.getItem('nucvoice.rate')) || 1.1; } catch (e) { return 1.1; } };

/* ---------- one player per brief, shared by the card and the page ---------- */
const players = new Map();   // id -> { p, subs:Set, state, pos, total, cap }
function playerFor(b) {
  let x = players.get(b.id);
  if (x) return x;
  x = { subs: new Set(), state: 'paused', pos: 0, total: 0, cap: '' };
  const emit = () => x.subs.forEach(f => f(x));
  x.p = new SentencePlayer({
    text: b.text || b.bluf || '', title: kindOf(b).n, artist: fmt.long(b.date), rate: rate(),
    onState: st => { x.state = st; emit(); },
    onProgress: (pos, total) => { x.pos = pos; x.total = total; emit(); },
    onSentence: (i, s) => { x.cap = s; emit(); },
  });
  x.total = x.p.total();
  players.set(b.id, x);
  return x;
}
function stopOthers(id) { for (const [k, x] of players) if (k !== id && (x.state === 'playing' || x.state === 'loading')) x.p.pause(); }

/* ---------- read state ---------- */
const readSet = ctx => new Set(ctx.store.get('brief.read', []));
const markRead = (ctx, id) => { const s = readSet(ctx); s.add(id); ctx.store.set('brief.read', [...s].slice(-60)); };

/* ---------- Today's card (and, on wide screens, the whole brief beside the lists) ---------- */
export function briefCard(slot, side, ctx) {
  const { h, ic } = ctx;
  let alive = true, unsub = null;
  async function load() {
    const r = await ctx.soft('/api/briefs/latest', null);
    if (!alive) return;
    const b = r && (r.brief !== undefined ? r.brief : r.id ? r : null);
    unsub && unsub(); unsub = null;
    const ud = document.getElementById('brief-ud');
    if (!b) {
      fill(slot, h('div', { class: 'card bc bc-empty' }, h('div', { class: 'bc-top' }, h('span', { class: 'bc-ico' }, ic('sun', 22)),
        h('div', null, h('div', { class: 'bc-t' }, 'Briefs'), h('div', { class: 'bc-s' }, `The morning brief comes at 6:30 and the evening one at 6 PM, made on the ${ctx.boxName}.`)))));
      fill(side);
      if (ud) ud.classList.remove('on');
      return;
    }
    if (ud) ud.classList.toggle('on', !readSet(ctx).has(b.id));
    const x = playerFor(b), T = kindOf(b);
    const playBtn = h('button', { class: 'play-sm', type: 'button', 'aria-label': 'Play the spoken brief' });
    const sum = h('p', { class: 'bc-sum' }, b.bluf);
    const barFill = h('i');
    const paint = () => {
      const on = x.state === 'playing' || x.state === 'loading';
      fill(playBtn, ic(on ? 'pause' : 'play', 16), h('span', null, x.state === 'loading' ? 'Loading' : on ? 'Pause' : 'Play'));
      barFill.style.width = (x.total ? Math.min(100, x.pos / x.total * 100) : 0) + '%';
      sum.textContent = x.cap && x.pos > 0 ? x.cap : b.bluf;
      if (x.state === 'error') sum.textContent = 'The voice isn’t answering right now. The brief is all on screen.';
    };
    playBtn.addEventListener('click', e => { e.stopPropagation(); stopOthers(b.id); x.p.toggle(); markRead(ctx, b.id); });
    x.subs.add(paint); unsub = () => x.subs.delete(paint);
    paint();
    const card = h('div', { class: 'card bc', role: 'button', tabindex: '0', 'aria-label': 'Open ' + T.n, on: { click: () => ctx.go('#/secretary/briefs/' + b.id) } },
      h('div', { class: 'bc-top' }, h('span', { class: 'bc-ico' }, ic(T.ic, 22)),
        h('div', null, h('div', { class: 'bc-t' }, T.n), h('div', { class: 'bc-s' }, `${fmt.time(b.created_at)} · about ${fmt.mmss(x.total || x.p.total())} to listen`)), playBtn),
      sum, h('div', { class: 'bc-bar' }, barFill),
      h('div', { class: 'bc-foot' }, h('span', null, 'Read the brief'), ic('right', 16, 2.2)));
    fill(slot, card);
    if (getComputedStyle(side).display !== 'none') { const stopSide = briefBody(side, b, ctx, true); const u0 = unsub; unsub = () => { u0 && u0(); stopSide && stopSide(); }; }
  }
  load();
  ctx.on('briefs', load);
  return () => { alive = false; unsub && unsub(); };
}

/* ---------- one brief ---------- */
function secPrefs(ctx, kind) { return ctx.store.get('brief.secs.' + kind, { order: null, hid: [] }); }

export function briefBody(el, b, ctx, inPanel = false) {
  const { h, ic } = ctx;
  const T = kindOf(b), x = playerFor(b);
  let editing = false;
  const secs = (b.sections || []).filter(s => s && s.id !== 'bottom_line');
  const bottom = (b.sections || []).find(s => s && s.id === 'bottom_line') || { label: '', text: b.bluf, work_min: 0, free_min: 0, urgent: [] };
  const fillEl = h('i', { class: 'p-fill' });
  const time = h('span', { class: 'p-time' });
  const cap = h('p', { class: 'p-cap' });
  const playBtn = h('button', { class: 'p-btn', type: 'button', 'aria-label': 'Play or pause the spoken brief' });
  const def = 'Tap play to hear it. It never starts on its own.';
  const paint = () => {
    const on = x.state === 'playing' || x.state === 'loading';
    fill(playBtn, ic(on ? 'pause' : 'play', 22));
    fillEl.style.width = (x.total ? Math.min(100, x.pos / x.total * 100) : 0) + '%';
    time.textContent = `${fmt.mmss(x.pos || 0)} / ${fmt.mmss(x.total || x.p.total())}`;
    cap.textContent = x.state === 'error' ? 'The voice isn’t answering right now. Everything is on screen below.' : x.cap && (x.pos > 0 || on) ? x.cap : def;
  };
  playBtn.addEventListener('click', () => { stopOthers(b.id); x.p.toggle(); markRead(ctx, b.id); });
  const track = h('span', { class: 'p-track', role: 'slider', 'aria-label': 'Position', on: { click: e => {
    const r = e.currentTarget.getBoundingClientRect(); const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    x.p.to(f * (x.total || x.p.total()));
  } } }, h('span', null, fillEl));
  const player = h('div', { class: 'card player' }, track, h('div', { class: 'p-times' }, time),
    h('div', { class: 'p-ctl' },
      h('button', { class: 'p-sk', type: 'button', 'aria-label': 'Back 15 seconds', on: { click: () => x.p.skip(-15) } }, ic('back15', 30, 1.8)),
      playBtn,
      h('button', { class: 'p-sk', type: 'button', 'aria-label': 'Forward 15 seconds', on: { click: () => x.p.skip(15) } }, ic('fwd15', 30, 1.8))),
    cap);
  x.subs.add(paint); paint();

  const editBtn = h('button', { class: 'txt-btn', type: 'button', on: { click: () => { editing = !editing; editBtn.textContent = editing ? 'Done' : 'Edit'; editBtn.classList.toggle('b', editing); drawBody(); } } }, 'Edit');
  const content = h('div');
  const tone = /tight|heavy/i.test(bottom.label || '') ? 'urgent' : /normal/i.test(bottom.label || '') ? 'soon' : 'later';
  /* One text block: the lead, then short subheadings with plain lines under them. */
  const evening = b.kind === 'evening';
  const lead = [
    bottom.label ? h('div', { class: 'bt-top' }, h('span', { class: ['bl-lab', 'bt-lab', 'tone-' + tone] }, bottom.label),
      bottom.work_min || bottom.free_min ? h('span', { class: 'bl-n' }, `${fmt.dur(bottom.work_min || 0)} of work · ${fmt.dur(bottom.free_min || 0)} free`) : null) : null,
    h('p', { class: 'bt-lead' }, bottom.text || b.bluf),
    (bottom.urgent || []).map(it => h(it.link ? 'button' : 'p', { class: ['bt-u'], type: it.link ? 'button' : null, on: it.link ? { click: () => ctx.go(it.link) } : null },
      ic('warn', 16, 1.8), h('span', null, it.text + (it.detail ? ' · ' + it.detail : '')))),
  ];

  function ordered() {
    const p = secPrefs(ctx, b.kind), ids = secs.map(s => s.id);
    const o = (p.order || ids).filter(k => ids.includes(k)); ids.forEach(k => { if (!o.includes(k)) o.push(k); });
    return { o, hid: p.hid || [] };
  }
  function drawBody() {
    const { o, hid } = ordered();
    const byId = Object.fromEntries(secs.map(s => [s.id, s]));
    if (editing) {
      const save = (order, hidden) => { ctx.store.set('brief.secs.' + b.kind, { order, hid: hidden }); drawBody(); };
      fill(content, h('div', { class: 'edl' },
        h('div', { class: 'group' }, h('div', { class: 'ed-row ed-pin' }, h('span', { class: 'eye' }, ic('eye', 20)), h('span', { class: 'ed-t' }, 'Bottom line · always first'))),
        h('div', { class: 'group ed-g' }, o.map((k, i) => h('div', { class: ['ed-row', hid.includes(k) && 'off'] },
          h('button', { class: 'eye', type: 'button', 'aria-label': (hid.includes(k) ? 'Show ' : 'Hide ') + byId[k].title, on: { click: () => save(o, hid.includes(k) ? hid.filter(x => x !== k) : [...hid, k]) } }, ic(hid.includes(k) ? 'eyeoff' : 'eye', 20)),
          h('span', { class: 'ed-t' }, byId[k].title),
          h('button', { class: 'eye', type: 'button', 'aria-label': 'Move up', disabled: i === 0, on: { click: () => { const n = o.slice(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; save(n, hid); } } }, ic('up', 18, 2))))),
        h('p', { class: 'foot' }, `Tap the eye to hide a section, the arrow to move it up. Applies to every ${T.n.toLowerCase()}. `,
          h('button', { class: 'link', type: 'button', on: { click: () => { ctx.store.set('brief.secs.' + b.kind, { order: null, hid: [] }); drawBody(); } } }, 'Reset'))));
      return;
    }
    fill(content, h('div', { class: 'card btext' }, lead, o.filter(k => !hid.includes(k)).map(k => section(byId[k], ctx, evening))),
      hid.length ? h('p', { class: 'foot pad-foot' }, `${hid.length} hidden section${hid.length > 1 ? 's' : ''} · `, h('button', { class: 'link', type: 'button', on: { click: () => editBtn.click() } }, 'Edit')) : null,
      h('p', { class: 'foot pad-foot' }, ctx.mark(b.engine === 'claude' ? 'claude' : 'nuc', { verb: b.engine === 'claude' ? 'wrote it' : 'Made' })));
  }
  drawBody();
  fill(el, 
    h('div', { class: ['bd-h', inPanel && 'bd-h-panel'] }, h('span', { class: 'bd-ico' }, ic(T.ic, 26)),
      h('div', null, h('div', { class: 'bd-t' }, T.n), h('div', { class: 'bd-d' }, `${fmt.long(b.date)} · ${fmt.time(b.created_at)}`)), editBtn),
    player, content);
  markRead(ctx, b.id);
  return () => x.subs.delete(paint);
}

function section(s, ctx, evening) {
  const { h } = ctx;
  const items = s.items || [];
  if (!items.length && !(evening && s.id === 'needs_you')) return null;   // empty parts stay out of the way
  return h('section', { class: 'bt-s' }, h('h3', { class: 'bt-h' }, s.title),
    items.length ? items.map(it => h(it.link ? 'button' : 'p', { class: ['bt-i', it.link && 'lk', it.urgent && 'u'], type: it.link ? 'button' : null, on: it.link ? { click: () => ctx.go(it.link) } : null },
      h('b', null, it.text),
      it.detail || it.est || it.progress ? h('span', { class: 'bt-d' }, ' · ' + [it.detail, it.est, it.progress ? `${it.progress.done} of ${it.progress.total}${it.progress.unit ? ' ' + it.progress.unit : ''}` : null].filter(Boolean).join(' · ')) : null))
      : h('p', { class: 'bt-i bt-none' }, 'Nothing is waiting on you.'),
    s.note ? h('p', { class: 'bt-note' }, s.note) : null);
}

/* ---------- the list ---------- */
export function renderBriefs(el, ctx) {
  const { h, ic } = ctx;
  let alive = true, stopDetail = null, sel = null;
  const left = h('div', { class: 'bsplit-l' });
  const right = h('div', { class: 'bsplit-d' });
  el.append(h('div', { class: 'bsplit' }, left, right));
  const split = () => right.isConnected && getComputedStyle(right).display !== 'none';   // the CSS decides (container width)
  async function load() {
    const r = await ctx.soft('/api/briefs?limit=60', { briefs: [] });
    if (!alive) return;
    const L = list(r, 'briefs');
    const groups = [];
    for (const b of L) {
      const g = b.date === fmt.today() ? 'Today' : b.date === fmt.addDays(fmt.today(), -1) ? 'Yesterday' : fmt.daysBetween(b.date, fmt.today()) < 7 ? 'This week' : fmt.monthName(b.date);
      if (!groups.length || groups[groups.length - 1][0] !== g) groups.push([g, []]);
      groups[groups.length - 1][1].push(b);
    }
    const read = readSet(ctx);
    if (!sel && L[0]) sel = L[0].id;
    fill(left, 
      h('div', { class: 'hdr' }, h('div', null, h('div', { class: 'hdr-date' }, 'Newest first'), h('h1', { class: 'large' }, 'Briefs')),
        h('div', { class: 'hdr-btns' }, h('button', { class: 'txt-btn', type: 'button', on: { click: () => runNow(ctx) } }, 'Make one now'))),
      L.length ? groups.map(([g, bs]) => [h('div', { class: 'bl-g' }, g), h('div', { class: 'group bl-list' }, bs.map(b => {
        const T = kindOf(b);
        return h('button', { class: ['bl-row', split() && sel === b.id && 'sel'], type: 'button', on: { click: ev => {
          if (split()) { sel = b.id; showDetail(b); const me = ev.currentTarget; left.querySelectorAll('.bl-row').forEach(x => x.classList.toggle('sel', x === me)); }
          else ctx.go('#/secretary/briefs/' + b.id);
        } } },
          h('span', { class: 'bl-ico' }, h('span', { class: ['ud', !read.has(b.id) && b === L[0] && 'on'] }), ic(T.ic, 20)),
          h('span', { class: 'bl-b' }, h('span', { class: 'bl-t' }, T.n, h('span', null, fmt.time(b.created_at))), h('span', { class: 'bl-s' }, b.bluf)));
      }))]) : h('div', { class: 'group pad-card' }, h('div', { class: 'empty' }, `No briefs yet. The morning brief comes at 6:30 and the evening one at 6 PM.`)));
    if (split()) { const b = L.find(x => x.id === sel); if (b) showDetail(b); }
  }
  function showDetail(b) { stopDetail && stopDetail(); stopDetail = briefBody(right, b, ctx, true); }
  load();
  ctx.on('briefs', load);
  return () => { alive = false; stopDetail && stopDetail(); };
}

async function runNow(ctx) {
  const kind = fmt.minOf(Date.now()) < 15 * 60 ? 'morning' : 'evening';
  try {
    const r = await ctx.api('/api/briefs/run', { method: 'POST', body: { kind } });
    ctx.toast(r && r.running ? `Making the ${kind} brief on the ${ctx.boxName}…` : 'Brief ready');
  } catch (e) { ctx.toast(`Couldn’t make one: ${e.message}`); }
}

export function renderBrief(el, ctx, id) {
  const { h, ic } = ctx;
  let alive = true, stop = null;
  const nav = h('div', { class: 'navbar' }, h('button', { class: 'back', type: 'button', on: { click: () => ctx.back('#/secretary/briefs') } }, ic('left', 22, 2.2), 'Briefs'));
  const body = h('div');
  el.append(nav, body);
  (async () => {
    const r = id === 'latest' ? await ctx.soft('/api/briefs/latest', null) : await ctx.soft('/api/briefs/' + encodeURIComponent(id), null);
    if (!alive) return;
    const b = r && (r.brief !== undefined ? r.brief : r.id ? r : null);
    if (!b) { fill(body, h('div', { class: 'group pad-card' }, h('div', { class: 'empty' }, 'That brief isn’t here.'))); return; }
    stop = briefBody(body, b, ctx);
  })();
  return () => { alive = false; stop && stop(); };
}
