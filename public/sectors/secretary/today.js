/* Today: the header (Calendar, Briefs), the two-step notification card, the glance strip (now/next,
   the 8 AM–10 PM timeline, lock-ins, free gaps), the latest brief, the tile slot, then New (with
   Interested? cards), On your radar, Off your radar (collapsed) and Done today. */
import { fill } from '/core/dom.js';
import { loadToday, sections, local, markDone, markNotDone, setLater, LATER_CHOICES } from './data.js';
import { openItem, addTaskSheet } from './item.js';
import { briefCard } from './briefs.js';
import { loadDay, busyBlocks, isFocus } from './calendar.js';
import * as push from '/core/push.js';

let lastData = null;

export function renderToday(el, ctx) {
  const { h, ic, fmt } = ctx;
  let alive = true, data = null, cal = null;
  const offOpen = () => ctx.store.get('sec.offOpen', false);
  const doneOpen = () => ctx.store.get('sec.doneOpen', true);

  const head = h('div', null,
    h('div', { class: 'hdr' },
      h('div', null, h('div', { class: 'hdr-date' }, fmt.long(fmt.today())), h('h1', { class: 'large' }, 'Today')),
      h('div', { class: 'hdr-btns' },
        h('button', { class: 'hdr-btn', type: 'button', on: { click: () => ctx.go('#/secretary/calendar') } }, ic('cal', 20), 'Calendar'),
        h('button', { class: 'hdr-btn', type: 'button', on: { click: () => ctx.go('#/secretary/briefs') } }, ic('doc', 20), 'Briefs', h('span', { class: 'ud', id: 'brief-ud', 'aria-label': 'unread' })))),
    h('button', { class: 'sector-line', type: 'button', on: { click: () => ctx.go('#/secretary/sector') } },
      h('span', { class: 'dot st-idle', id: 'sec-dot' }), h('span', { id: 'sec-line' }, `${ctx.sectorName('secretary')} sector`), ic('right', 14, 2.2)));
  const onb = h('div');
  const glance = h('div');
  const brief = h('div', { class: 'bc-slot' });
  const tiles = h('section', { class: 'sec tiles-s', hidden: true });
  const body = h('div');
  const side = h('aside', { class: 'today-side', 'aria-label': 'Latest brief' });
  el.append(h('div', { class: 'tgrid' }, h('div', null, head, onb, glance, brief, tiles, body), side));

  const stopTiles = ctx.tiles(tiles, 'today');
  onboarding(onb, ctx);
  const stopBrief = briefCard(brief, side, ctx);

  const draw = () => {
    if (!alive || !data) return;
    const s = sections(data);
    fill(body, ...renderSections(s, data, ctx, draw, reload));
    const n = s.New.length + data.suggestions.length + data.questions.length;
    ctx.setBadge('secretary', n || null, true);
  };
  const drawGlance = () => { if (alive && cal) fill(glance, glanceCard(cal, data, ctx)); };
  async function reload() {
    const [d, c] = await Promise.all([loadToday(), loadDay(fmt.today())]);
    if (!alive) return;
    data = d; lastData = d; cal = c;
    draw(); drawGlance();
    sectorLine(ctx);
  }
  if (lastData) { data = lastData; draw(); }
  reload();
  for (const k of ['tasks', 'mail', 'calendar', 'reconnect']) ctx.on(k, reload);
  const tick = setInterval(drawGlance, 60 * 1000);
  return () => { alive = false; clearInterval(tick); stopTiles && stopTiles(); stopBrief && stopBrief(); };
}

/** Opens an item's sheet from a link (#/secretary/mail/<id>), once the data is there. */
export async function openItemByKey(ctx, key) {
  const d = lastData || await loadToday();
  const s = sections(d);
  let r = [...s.New, ...s.on, ...s.off, ...s.canWait, ...s.done].find(x => x.key === key);
  if (!r && key.startsWith('m:')) {
    const m = await ctx.soft('/api/mail/items/' + key.slice(2), null);
    if (m) r = { key, kind: 'mail', id: m.id, title: m.from && (m.from.name || m.from.address) || 'Email', meta: m.summary || m.subject || '', pri: m.priority === 'high' ? 'urgent' : m.needsReply ? 'soon' : 'later', acct: m.account, mail: m };
  }
  if (!r && key.startsWith('t:')) {
    const all = await ctx.soft('/api/tasks?status=all&limit=500', { tasks: [] });
    const t = (all.tasks || []).find(x => String(x.id) === key.slice(2));
    if (t && t.id) r = { key, kind: 'task', id: t.id, title: t.title, meta: t.note || '', pri: t.priority === 'urgent' ? 'urgent' : t.priority === 'week' ? 'soon' : 'later', task: t, done: t.status === 'done' };
  }
  if (r) openItem(r, ctx, null, d);
  else ctx.toast('That item isn’t here anymore.');
}

async function sectorLine(ctx) {
  const s = await ctx.soft('/api/sectors', null);
  const me = s && (Array.isArray(s) ? s : s.sectors || []).find(x => x.id === 'secretary');
  const line = document.getElementById('sec-line'), dot = document.getElementById('sec-dot');
  if (!line || !me) return;
  const n = Array.isArray(me.agents) ? me.agents.length : me.agents || null;
  line.textContent = `${ctx.sectorName('secretary')} sector${n ? ` · ${n} agents` : ''}${me.status ? ' · ' + me.status : ''}`;
  if (dot) dot.className = 'dot st-' + (me.state === 'working' ? 'working' : me.state === 'waiting' ? 'waiting' : 'idle');
}

/* ---------- onboarding: Add to Home Screen, then Turn on notifications ---------- */
async function onboarding(el, ctx) {
  const { h, ic } = ctx;
  if (ctx.store.get('onb.dismissed', false)) return;
  const s = push.support();
  if (!s.push && !s.ios) return;          // a browser that can't do it: say nothing here
  let reg = null, key = null;
  try {
    if ('serviceWorker' in navigator) {
      reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 3000))]);
      if (reg && s.push && (await reg.pushManager.getSubscription())) return;   // already on
      key = (await ctx.soft('/api/push/key', null))?.publicKey || null;
    }
  } catch (e) {}
  if (s.permission === 'denied') return;
  const dock = !s.ios && /Macintosh/.test(navigator.userAgent);
  const notNow = h('button', { class: 'txt-btn', type: 'button', on: { click: () => { ctx.store.set('onb.dismissed', true); fill(el); } } }, 'Not now');
  const step1 = !s.standalone && s.ios;
  const turnOn = h('button', { class: 'btn fill', type: 'button' }, 'Turn on notifications');
  turnOn.addEventListener('click', () => {
    if (!reg || !key) { ctx.go('#/settings/device'); return; }
    // From the tap, before any await: iOS ties the permission prompt to it.
    push.turnOn(reg, key, push.deviceLabel()).then(() => {
      fill(el, h('div', { class: 'card onb ok' }, ic('checkc', 24, 1.8, 'g'),
        h('div', { class: 'onb-b' }, h('b', null, 'Notifications are on'), h('span', null, 'Priority email, deadlines coming up, anything waiting on you, and briefs. Change them in Settings.')),
        h('button', { class: 'onb-x', type: 'button', 'aria-label': 'Dismiss', on: { click: () => { ctx.store.set('onb.dismissed', true); fill(el); } } }, ic('x', 16, 2.4))));
    }).catch(() => ctx.go('#/settings/device'));
  });
  fill(el, h('div', { class: 'card onb', 'aria-label': 'Set up notifications' },
    h('div', { class: 'onb-top' }, h('span', { class: 'onb-k' }, `Get notified · step ${step1 ? 1 : 2} of 2`), notNow),
    step1
      ? [h('div', { class: 'onb-r' }, h('span', { class: 'onb-n' }, '1'), h('div', { class: 'onb-b' }, h('b', null, 'Add to Home Screen'),
          h('span', null, 'In Safari, tap Share ', ic('share', 15, 2), ' then Add to Home Screen. Notifications only work in the installed app. Then open it from the Home Screen.')))]
      : [h('div', { class: 'onb-was' }, ic('checkc', 16, 1.8, 'g'), s.standalone ? 'On your Home Screen' : dock ? 'Safari on the Mac can show notifications' : 'This browser can show notifications'),
         h('div', { class: 'onb-r' }, h('span', { class: 'onb-n' }, '2'), h('div', { class: 'onb-b' }, h('b', null, 'Turn on notifications'),
           h('span', null, 'Only priority email, deadlines coming up, things waiting on you, and briefs. Everything else waits in the app.'))), turnOn]));
}

/* ---------- the glance strip ---------- */
const R0 = 480, R1 = 1320;   // 8 AM to 10 PM
function glanceCard(cal, data, ctx) {
  const { h, ic, fmt } = ctx;
  const now = fmt.minOf(Date.now());
  const p = m => Math.max(0, Math.min(100, (m - R0) / (R1 - R0) * 100));
  const busy = busyBlocks(cal.events);
  // To-dos the planner put on today join the timeline as lock-ins.
  for (const t of (data ? data.tasks : [])) {
    const tk = t.task;
    if (tk && tk.scheduled_start && fmt.dateOf(tk.scheduled_start) === fmt.today()) {
      const s = fmt.minOf(tk.scheduled_start), e = tk.scheduled_end ? fmt.minOf(tk.scheduled_end) : s + (tk.duration_min || 30);
      if (!busy.some(b => b.s === s && b.t === t.title)) busy.push({ s, e, t: t.title, focus: true, task: t });
    }
  }
  busy.sort((a, b) => a.s - b.s);
  const cur = busy.find(e => e.s <= now && now < e.e), nx = busy.find(e => e.s > now);
  let headKids;
  if (cur) headKids = [h('b', null, 'Now'), h('span', null, cur.t), h('span', { class: 'sub' }, 'until ' + fmt.t12(cur.e))];
  else if (nx) headKids = [h('b', null, 'Next'), h('span', null, nx.t), h('span', { class: 'sub' }, fmt.t12(nx.s) + (nx.w && !nx.focus ? ' · ' + nx.w : '')),
    nx.s - now <= 90 ? h('span', { class: 'g-in' }, 'in ' + fmt.dur(nx.s - now)) : null];
  else if (busy.length) headKids = [h('b', null, 'Done for today.'), h('span', { class: 'sub' }, 'Nothing else on the calendar.')];
  else headKids = [h('b', null, 'Nothing on the calendar today.'), h('span', { class: 'sub' }, 'The day is yours.')];
  const tl = h('div', { class: 'tl', 'aria-hidden': 'true' }, busy.filter(e => e.e > R0 && e.s < R1).map(e => {
    const d = h('div', { class: ['tl-ev', e.focus && 'focus', e.study && !e.focus && 'study', e.e <= now && 'past'] });
    d.style.left = p(e.s) + '%'; d.style.width = Math.max(0.6, p(Math.min(e.e, R1)) - p(e.s)) + '%';
    return d;
  }), now >= R0 && now <= R1 ? (() => { const n = h('div', { class: 'tl-now' }); n.style.left = p(now) + '%'; return n; })() : null);
  const ax = h('div', { class: 'tl-ax', 'aria-hidden': 'true' }, [480, 600, 720, 840, 960, 1080, 1200].map(m => {
    const s = h('span', null, m === 480 ? '8 AM' : m === 720 ? 'Noon' : fmt.hm(m).replace(':00', '')); s.style.left = p(m) + '%'; return s;
  }));
  const locks = busy.filter(b => b.focus && b.e > now).slice(0, 3);
  const gaps = [];
  let c = Math.max(now, R0);
  for (const e of busy) { if (e.e <= c) continue; if (e.s - c >= 30) gaps.push([c, e.s]); c = Math.max(c, e.e); }
  if (1380 - c >= 30) gaps.push([c, 1380]);
  return h('div', { class: 'card glance', 'aria-label': 'Today at a glance' },
    h('div', { class: 'g-next' }, headKids),
    h('div', { class: 'tl-btn', role: 'button', tabindex: '0', 'aria-label': 'Open today in Calendar', on: { click: () => ctx.go('#/secretary/calendar/day') } }, tl, ax),
    locks.length ? h('div', { class: 'g-locks' }, locks.map(b => h('button', { class: 'g-lock', type: 'button', on: { click: () => b.task ? openItem(b.task, ctx, null, data) : b.ev ? ctx.go('#/secretary/calendar/event/' + b.ev.id) : null } },
      h('span', { class: 'gl-ic' }, ic(b.study ? 'cap' : 'clock', 16, 2)),
      h('span', { class: 'gl-b' }, h('span', { class: 'gl-t' }, h('b', null, 'Lock in:'), ' ' + b.t.replace(/^Lock in:\s*/i, '')),
        h('span', { class: 'gl-s' }, fmt.rng(b.s, b.e) + (b.est ? ' · ' + b.est : '') + (b.study ? ' · with Study' : ''))),
      ic('right', 16, 2.2, 'm')))) : null,
    h('div', { class: 'gaps' }, h('span', { class: 'gaps-l' }, locks.length ? 'Free after locking in' : 'Free'),
      gaps.length ? gaps.slice(0, 4).map(([a, b]) => h('span', { class: 'gap' }, b >= 1380 ? 'After ' + fmt.t12(a) : fmt.rng(a, b))) : h('span', { class: 'gaps-l' }, 'no more gaps today')));
}

/* ---------- the lists ---------- */
function renderSections(s, data, ctx, redraw, reload) {
  const { h, ic, fmt } = ctx;
  const nNew = s.New.length + data.suggestions.length + data.questions.length;
  const out = [];
  const asks = [...data.questions.map(q => ({ q })), ...data.suggestions.map(e => ({ e }))]
    .filter(a => { const k = a.q ? 'q:' + a.q.id : 's:' + a.e.id; const l = local.askLater[k]; return !(l && l > fmt.today()); });
  out.push(h('section', { class: 'sec' },
    h('div', { class: 'sec-h new' }, 'New', h('span', { class: 'n' }, nNew ? `${nNew} to look at` : 'all caught up')),
    s.New.length ? h('div', { class: 'group' }, s.New.map(r => row(r, ctx, data, reload))) : null,
    asks.map(a => interested(a, ctx, reload)),
    !s.New.length && !asks.length ? h('div', { class: 'group' }, h('div', { class: 'empty' }, 'Nothing new. You’re caught up.')) : null));

  const radarWhy = r => r.radar === 'planned' ? (r.meta || 'Planned for today') : r.radar === 'asked' ? 'You asked about it · ' + r.meta : r.meta;
  const onRows = s.on.map(r => row({ ...r, meta: radarWhy(r) }, ctx, data, reload));
  if (s.canWait.length) onRows.push(canWaitRow(s.canWait, ctx, data, reload));
  out.push(h('section', { class: 'sec' },
    h('div', { class: 'sec-h' }, 'On your radar', h('span', { class: 'n' }, String(s.on.length)),
      h('span', { class: 'r' }, h('button', { class: 'link', type: 'button', on: { click: () => addTaskSheet(ctx, reload) } }, ic('plus', 16, 2.2), ' Add'))),
    h('div', { class: 'group' }, onRows.length ? onRows : h('div', { class: 'empty' }, 'Nothing on your radar.')),
    h('p', { class: 'hint' }, 'Only what’s due soon, planned for today, waiting on you, or something you asked about. ', h('span', { class: 'phone-only' }, 'Swipe left for Done or Later.'))));

  if (s.notes.length) out.push(h('section', { class: 'sec' },
    h('div', { class: 'sec-h sec-h-sm' }, 'Notes', h('span', { class: 'n' }, String(s.notes.length))),
    h('div', { class: 'group set' }, s.notes.map(r => h('div', { class: 'li note-li' },
      h('button', { class: 'txt-btn note-t', type: 'button', title: r.meta,
        on: { click: () => { local.markSeen([r.key]); openItem(r, ctx, reload, data); } } }, r.mail.summary || r.meta || r.title),
      h('button', { class: 'txt-btn', type: 'button', 'aria-label': 'Dismiss note', on: { click: async () => { await markDone(r); reload(); } } }, ic('check', 16, 2.2)))))));

  const offOpen = ctx.store.get('sec.offOpen', false);
  const further = s.off.filter(r => r.dueDate).slice(0, 3).map(r => `${r.title} ${fmt.short(r.dueDate)}`);
  out.push(h('section', { class: 'sec' },
    h('button', { class: ['sec-tg', !offOpen && 'closed'], type: 'button', 'aria-expanded': String(offOpen), on: { click: () => { ctx.store.set('sec.offOpen', !offOpen); redraw(); } } },
      ic('down', 18, 2.4), 'Off your radar', h('span', { class: 'n n-cal' }, String(s.off.length))),
    offOpen ? h('div', { class: 'group' }, s.off.length ? s.off.map(r => row(r, ctx, data, reload)) : h('div', { class: 'empty' }, 'Nothing else.')) : null,
    h('p', { class: 'foot' }, 'Hidden until they matter.', further.length ? ` Further out: ${further.join(', ')}.` : '', ' Ask about anything, like ',
      h('button', { class: 'link', type: 'button', on: { click: () => ctx.talk({ thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, ask: `Am I free on the ${fmt.ordinal(Number(fmt.addDays(fmt.today(), 7).slice(8)))}?` }) } },
        `“Am I free on the ${fmt.ordinal(Number(fmt.addDays(fmt.today(), 7).slice(8)))}?”`))));

  const doneOpen = ctx.store.get('sec.doneOpen', true);
  out.push(h('section', { class: 'sec' },
    h('button', { class: ['sec-tg', !doneOpen && 'closed'], type: 'button', 'aria-expanded': String(doneOpen), on: { click: () => { ctx.store.set('sec.doneOpen', !doneOpen); redraw(); } } },
      ic('down', 18, 2.4), 'Done today', h('span', { class: 'n n-cal' }, String(s.done.length))),
    doneOpen ? h('div', { class: 'group' }, s.done.length ? s.done.map(r => row({ ...r, done: true }, ctx, data, reload)) : h('div', { class: 'empty' }, 'Nothing done yet today.')) : null));
  return out;
}

const PRI = p => p === 'urgent' || p === 'soon' ? p : 'later';
function row(r, ctx, data, reload) {
  const { h, ic, mark } = ctx;
  const done = !!r.done, pri = PRI(r.pri);
  const check = async e => {
    e.stopPropagation();
    const wrap = e.currentTarget.closest('.rw');
    try {
      if (done) { await markNotDone(r); ctx.toast('Marked not done'); }
      else {
        e.currentTarget.classList.add('on');
        const undo = await markDone(r);
        local.markSeen([r.key]);
        ctx.toast(r.kind === 'deadline' ? 'Marked done · its reminders stop' : 'Marked done', { undo: async () => { await undo(); reload(); } });
      }
      wrap && wrap.classList.add('out');
      setTimeout(reload, 280);
    } catch (err) { ctx.toast(err.status === 404 ? 'To-dos aren’t on the box yet' : `Couldn’t change it: ${err.message}`); e.currentTarget && e.currentTarget.classList.remove('on'); }
  };
  const later = e => { e && e.stopPropagation(); laterSheet(r, ctx, reload); };
  const rowEl = h('div', { class: ['row', done && 'isdone'], data: done ? {} : { swipe: '1' } },
    h('span', { class: ['ud', r.fresh && !done && 'on'], 'aria-hidden': 'true' }),
    h('button', { class: ['chk', done ? 'on' : pri], type: 'button', 'aria-label': done ? 'Mark not done' : 'Mark done', on: { click: check } }, h('i', null, ic('check', 14, 3))),
    h('button', { class: 'rm', type: 'button', on: { click: () => { local.markSeen([r.key]); openItem(r, ctx, reload, data); } } },
      h('span', { class: 'rt' }, r.title),
      h('span', { class: 'rmeta' }, r.meta,
        r.acct ? h('span', { class: 'atag' }, accountName(r.acct, data)) : null,
        (r.needs || []).map(n => h('span', { class: 'stag' }, n)),
        mark(r.engine, { glyphOnly: true }))),
    done ? null : h('span', { class: ['due', pri] }, r.dueL || ''),
    done ? null : h('button', { class: 'hover-later', type: 'button', on: { click: later } }, 'Later'));
  const acts = done ? null : h('div', { class: 'acts' },
    h('button', { class: 'a-later', type: 'button', on: { click: later } }, ic('clock', 20), 'Later'),
    h('button', { class: 'a-done', type: 'button', on: { click: check } }, ic('check', 20, 2.2), 'Done'));
  const wrap = h('div', { class: 'rw', data: { key: r.key } }, acts, rowEl);
  if (!done) swipe(rowEl, wrap, () => rowEl.querySelector('.chk').click());
  return wrap;
}
function accountName(a, data) {
  const acc = (data.accounts || []).find(x => x.id === a);
  return a === 'school' ? 'School' : a === 'family' ? 'Family' : a === 'gmail' ? 'Personal' : acc ? acc.label : a;
}

/* Phone: swipe left for Later and Done; a long swipe completes. */
function swipe(rowEl, wrap, complete) {
  let x0 = null, y0 = 0, dx = 0, open = false, moved = false;
  rowEl.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = 0; moved = false; rowEl.classList.add('drag'); }, { passive: true });
  rowEl.addEventListener('touchmove', e => {
    if (x0 === null) return;
    const t = e.touches[0]; const ddx = t.clientX - x0, ddy = t.clientY - y0;
    if (!moved && Math.abs(ddy) > Math.abs(ddx)) { x0 = null; rowEl.classList.remove('drag'); return; }
    moved = true; dx = Math.min(0, ddx + (open ? -152 : 0));
    wrap.classList.add('sw'); rowEl.style.transform = `translateX(${dx}px)`;
  }, { passive: true });
  rowEl.addEventListener('touchend', () => {
    if (x0 === null) return; x0 = null; rowEl.classList.remove('drag');
    if (!moved) return;
    if (dx < -wrap.offsetWidth * 0.6) { rowEl.style.transform = ''; complete(); return; }
    open = dx < -60; rowEl.style.transform = open ? 'translateX(-152px)' : '';
    if (!open) setTimeout(() => wrap.classList.remove('sw'), 250);
  });
}

export function laterSheet(r, ctx, reload) {
  ctx.actionSheet(`Later: ${r.title}`, LATER_CHOICES().map(c => ({ label: c.label, run: async () => {
    try {
      const undo = await setLater(r, c.date);
      local.markSeen([r.key]);
      ctx.toast(`Moved to ${c.label.toLowerCase()}`, { undo: async () => { await undo(); reload(); } });
      reload();
    } catch (e) { ctx.toast(e.status === 404 ? 'To-dos aren’t on the box yet' : `Couldn’t move it: ${e.message}`); }
  } })));
}

function canWaitRow(list, ctx, data, reload) {
  const { h, ic } = ctx;
  const open = () => {
    const body = h('div', null, h('p', { class: 'd-meta' }, 'Nothing here needs you right now. Tap one to read it.'),
      h('div', { class: 'group set' }, list.map(r => h('button', { class: 'li', type: 'button', on: { click: () => { s.close(); openItem(r, ctx, reload, data); } } },
        ic('mail', 18, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, r.mail.subject || r.title), h('div', { class: 'sub' }, `${r.mail.from && (r.mail.from.name || r.mail.from.address) || ''} · ${ctx.fmt.ago(r.created)}`)),
        h('span', { class: 'atag' }, accountName(r.acct, data))))));
    const s = ctx.sheet({ title: 'Can wait', body });
  };
  return h('div', { class: 'rw' }, h('div', { class: 'row' }, h('span', { class: 'ud' }),
    h('span', { class: 'chk later' }, ic('mail', 20, 1.8)),
    h('button', { class: 'rm', type: 'button', on: { click: open } }, h('span', { class: 'rt' }, `${list.length} email${list.length === 1 ? '' : 's'} that can wait`),
      h('span', { class: 'rmeta' }, list.slice(0, 3).map(r => r.mail.from && (r.mail.from.name || r.mail.from.address)).filter(Boolean).join(', '), ctx.mark('nuc', { glyphOnly: true }))),
    h('span', { class: 'due later' })));
}

/* ---------- Interested? cards: invite questions and dates found in email ---------- */
function interested(a, ctx, reload) {
  const { h, ic, fmt } = ctx;
  const ev = a.q ? a.q.event : a.e;
  const key = a.q ? 'q:' + a.q.id : 's:' + a.e.id;
  const title = a.q ? (a.q.title || `Going to ${ev.title}?`) : ev.title;
  const when = ev.allDay ? fmt.long(ev.date) : `${fmt.long(ev.date)} · ${fmt.rng(fmt.minOf(ev.start), fmt.minOf(ev.end))}`;
  const due = a.q && a.q.dueBy ? `Answer by ${fmt.dayLabel(fmt.dateOf(a.q.dueBy))}` : ev.signup ? `Sign up by ${fmt.dayLabel(fmt.dateOf(ev.signup.by))}` : null;
  const card = h('div', { class: 'ask' });
  const answer = async v => {
    try {
      if (v === 'later') {
        const date = fmt.addDays(fmt.today(), 1);
        local.setAskLater(key, date);
        fill(card, ic('clock', 20), h('p', null, h('b', null, ev.title + ':'), ' I’ll ask again tomorrow.'),
          h('button', { class: 'txt-btn', type: 'button', on: { click: () => { local.setAskLater(key, null); reload(); } } }, 'Undo'));
        card.className = 'ask slim'; return;
      }
      if (a.q) await ctx.api(`/api/calendar/events/${ev.id}/answer`, { method: 'POST', body: { answer: v === 'yes' ? 'going' : 'not_going' } });
      else await ctx.api(`/api/calendar/suggestions/${ev.id}/${v === 'yes' ? 'accept' : 'dismiss'}`, { method: 'POST', body: {} });
      if (v === 'yes') {
        fill(card, head(), h('div', { class: 'conf' }, h('div', { class: 'conf-h' }, ic('checkc', 20), h('span', { class: 'grow' }, 'Added to your calendar')),
          h('div', { class: 'conf-r' }, ic('cal', 16), h('span', null, `Calendar: ${ev.title} · ${when}`))));
      } else {
        card.className = 'ask slim';
        fill(card, ic('nosign', 20), h('p', null, h('b', null, ev.title + ':'), ' noted, won’t ask again.'));
      }
      ctx.toast(v === 'yes' ? 'Added to your calendar' : 'Noted');
      setTimeout(reload, 1500);
    } catch (e) { ctx.toast(`Couldn’t answer: ${e.message}`); }
  };
  const head = () => h('div', null,
    h('div', { class: 'ask-k' }, ic('ask', 16, 2), a.q ? 'Going?' : 'Interested?', ctx.mark(ev.source === 'email-invite' || !a.q ? 'nuc' : null),
      due ? h('span', { class: ['chip', /Today|Tomorrow/.test(due) ? 'soon' : 'later'] }, due) : null),
    h('div', { class: 'ask-t' }, title),
    h('div', { class: 'ask-m' }, when, ev.location ? h('br') : null, ev.location || ''));
  card.append(head(),
    a.q && (a.q.why || a.q.body) || ev.provenance ? h('div', { class: 'ask-n' }, (a.q && (a.q.why || a.q.body)) || ev.provenance) : null,
    h('div', { class: 'ask-b' },
      h('button', { class: 'btn fill', type: 'button', on: { click: () => answer('yes') } }, 'Yes'),
      h('button', { class: 'btn gray', type: 'button', on: { click: () => answer('no') } }, 'No'),
      h('button', { class: 'btn tint', type: 'button', on: { click: () => answer('later') } }, 'Ask me later')));
  return card;
}
