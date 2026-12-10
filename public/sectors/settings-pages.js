/* Settings pages other than the root and This device: Notifications, Calendar, Where you usually
   are, Layout, Sectors and names, On the box vs. Claude, Schedules, Accounts. Every change saves at
   once (the prototype's pattern) and says so in a toast. */
import { fill } from '/core/dom.js';
import { back } from '/sectors/settings.js';
import { KINDS as TILE_KINDS, kindInfo, lifeLabel, whoAdded, removeTile, undoTiles } from '/core/tiles.js';

const list = (r, k) => Array.isArray(r) ? r : r && Array.isArray(r[k]) ? r[k] : [];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function sw(ctx, on, label, change) {
  const b = ctx.h('button', { class: ['sw-t', !on && 'off'], role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, type: 'button' });
  b.addEventListener('click', async () => {
    const next = b.classList.contains('off');
    b.classList.toggle('off', !next); b.setAttribute('aria-checked', String(next));
    try { await change(next); } catch (e) { b.classList.toggle('off', next); b.setAttribute('aria-checked', String(!next)); ctx.toast(`Couldn’t save: ${e.message}`); }
  });
  return b;
}
const swRow = (ctx, title, sub, on, label, change) => ctx.h('div', { class: 'li' },
  ctx.h('div', { class: 'li-b' }, ctx.h('div', null, title), sub ? ctx.h('div', { class: 'sub' }, sub) : null), sw(ctx, on, label || title, change));
const header = (ctx, title, sub) => ctx.h('div', { class: 'hdr' }, ctx.h('div', null, sub ? ctx.h('div', { class: 'hdr-date' }, sub) : null, ctx.h('h1', { class: 'large' }, title)));
const missingCard = (ctx, what) => ctx.h('div', { class: 'group pad-card' }, ctx.h('div', { class: 'empty' }, `${what} isn’t on the box yet.`));

/* ---------- Notifications ---------- */
async function notifications(el, ctx) {
  const { h } = ctx;
  el.append(back(ctx), header(ctx, 'Notifications'));
  const body = h('div'); el.append(body);
  const r = await ctx.soft('/api/settings/notifications', null);
  if (!r || !r.settings) { body.append(missingCard(ctx, 'Notification settings')); return; }
  const s = r.settings;
  const put = async patch => { await ctx.api('/api/settings/notifications', { method: 'PUT', body: patch }); ctx.toast('Saved'); };
  const t = (v, def) => typeof v === 'string' ? v : def;
  const qStart = h('input', { type: 'time', class: 'dt-in', value: t(s.quietHours.start, '22:00'), 'aria-label': 'Quiet hours start' });
  const qEnd = h('input', { type: 'time', class: 'dt-in', value: t(s.quietHours.end, '07:00'), 'aria-label': 'Quiet hours end' });
  const saveQ = () => qStart.value && qEnd.value && put({ quietHours: { start: qStart.value, end: qEnd.value } }).catch(e => ctx.toast(`Couldn’t save: ${e.message}`));
  qStart.addEventListener('change', saveQ); qEnd.addEventListener('change', saveQ);
  body.append(
    h('section', { class: 'sec' }, h('div', { class: 'group set' },
      swRow(ctx, 'Sound', 'Play a sound with each notification', s.sound !== false, 'Sound', v => put({ sound: v }))),
      h('p', { class: 'foot' }, `On iPhone, also turn off Sounds in Settings › Notifications › ${ctx.boxName}.`)),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'What notifies you'),
      h('div', { class: 'group set' }, (r.kinds || []).map(k => swRow(ctx, k.label, null, s.kinds[k.id], k.label, v => put({ kinds: { [k.id]: v } })))),
      h('p', { class: 'foot' }, 'Everything else waits in the app.')),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'From which sectors'),
      h('div', { class: 'group set' }, (r.sectors || []).map(x => swRow(ctx, ctx.sectorName(x.id) || x.label, null, s.sectors[x.id], x.label, v => put({ sectors: { [x.id]: v } }))))),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Quiet hours'),
      h('div', { class: 'group set' },
        swRow(ctx, 'Quiet hours', r.now && r.now.quiet ? `Quiet now${r.now.held ? ` · ${r.now.held} held until then` : ''}` : 'Held notifications arrive when they end', s.quietHours.enabled, 'Quiet hours', v => put({ quietHours: { enabled: v } })),
        h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'From'), qStart),
        h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'Until'), qEnd)),
      h('div', { class: 'sec-h sec-h-sm' }, 'Even in quiet hours'),
      h('div', { class: 'group set' }, (r.kinds || []).map(k => swRow(ctx, k.label, null, s.urgent[k.id], k.label + ' in quiet hours', v => put({ urgent: { [k.id]: v } })))),
      h('p', { class: 'foot' }, `Times are ${s.quietHours.timeZone || 'the box’s time zone'} (the hub’s Time zone setting).`)));
}

/* ---------- Time zone ---------- */
const zoneNames = () => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } };
const clockIn = (tz, t = Date.now()) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(t); } catch { return ''; } };
const prettyZone = tz => tz.replace(/_/g, ' ').replace('/', ' › ');
async function timeZone(el, ctx) {
  const { h } = ctx;
  el.append(back(ctx), header(ctx, 'Time zone'));
  const body = h('div'); el.append(body);
  let st = await ctx.soft('/api/settings/time-zone', null);
  if (!st) { body.append(missingCard(ctx, 'The time zone setting')); return; }
  const mine = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } })();
  const names = zoneNames();
  const sel = h('select', { class: 'f-in f-in-sm', 'aria-label': 'Time zone' });
  const now = h('div', { class: 'tz-now' });
  const sub = h('div', { class: 'sub' });
  const hist = h('div');
  const draw = () => {
    const opts = [['auto', 'Automatic']];
    const all = names.includes(st.zone) ? names : [st.zone, ...names];
    for (const n of all) opts.push([n, prettyZone(n)]);
    sel.replaceChildren(...opts.map(([v, l]) => h('option', { value: v, selected: v === st.mode }, l)));
    now.textContent = clockIn(st.zone);
    sub.textContent = st.mode === 'auto'
      ? (st.source === 'device' ? `${prettyZone(st.zone)}, from ${st.device || 'your device'}` : `${prettyZone(st.zone)}, until a device says where you are`)
      : `${prettyZone(st.zone)}, fixed`;
    hist.replaceChildren(...(st.recent || []).slice(0, 3).map(r => h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, `${prettyZone(r.from || '?')} → ${prettyZone(r.to)}`), h('div', { class: 'sub' }, `${ctx.fmt.ago(r.at)} · ${r.why}`)))));
    hist.parentNode && (hist.parentNode.hidden = !(st.recent || []).length);
  };
  sel.addEventListener('change', async () => {
    try { st = await ctx.api('/api/settings/app', { method: 'PATCH', body: { time_zone_mode: sel.value } }).then(() => ctx.api('/api/settings/time-zone')); ctx.toast('Saved'); draw(); }
    catch (e) { ctx.toast(`Couldn’t save: ${e.message}`); draw(); }
  });
  const tick = setInterval(() => { if (!now.isConnected) { clearInterval(tick); return; } now.textContent = clockIn(st.zone); }, 15000);
  body.append(
    h('section', { class: 'sec' }, h('div', { class: 'group set' },
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, 'Time zone'), sub), sel),
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'It is now'), now)),
      h('p', { class: 'foot' }, 'Automatic follows the device you used last, so the box keeps your time when you travel: briefs at 6:30 and 6 PM, quiet hours, the calendar and every time on screen. A phone wins over a computer left open. You’re in ', mine ? prettyZone(mine) : 'an unknown zone', ' on this device.')),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Recent changes'), h('div', { class: 'group set' }, hist)));
  draw();
}

/* ---------- Calendar ---------- */
const KIND_WORD = { classes: 'Class schedule', events: 'Events calendar', personal: 'Your calendar', other: 'Calendar' };
const KIND_ICON = { classes: 'school', events: 'people', personal: 'cal', other: 'cal' };
/* The configured feeds (names and kinds only; links never leave the box) with how each last went. */
function sourcesSection(ctx, status) {
  const { h, ic } = ctx;
  const conf = (status.configured && status.configured.feeds) || [];
  const problems = (status.configured && status.configured.problems) || [];
  const seen = new Map((status.feeds || []).map(f => [f.name, f]));
  const rows = conf.map(c => {
    const f = seen.get(c.name);
    const sub = !f ? 'Not checked yet' : `${f.events ?? 0} events · ${f.lastOkAt ? 'checked ' + ctx.fmt.ago(f.lastOkAt) : 'not read yet'}${f.lastError ? ' · ' + f.lastError : ''}`;
    return h('div', { class: 'li' }, ic(KIND_ICON[c.kind] || 'cal', 20, 1.8, 'm'),
      h('div', { class: 'li-b' }, h('div', null, c.name), h('div', { class: 'sub' }, `${KIND_WORD[c.kind] || 'Calendar'} · ${sub}`)));
  });
  const dl = status.deadlines || {};
  if (dl.configured) {
    const last = dl.last;
    rows.push(h('div', { class: 'li' }, ic('school', 20, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, 'Imported deadlines'),
      h('div', { class: 'sub' }, last && last.at ? `${last.assignments || 0} due dates from ${last.courses || 0} courses · checked ${ctx.fmt.ago(new Date(last.at).toISOString())}` : 'Not run yet (daily at 5:30 AM)'))));
  }
  return h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Sources'),
    rows.length ? h('div', { class: 'group set' }, rows) : h('div', { class: 'group set' }, h('div', { class: 'li li-quiet' }, 'No calendar feeds set up yet.')),
    ...problems.map(p => h('p', { class: 'foot' }, p)),
    h('p', { class: 'foot' }, 'Feeds are iCal links set on the box in HUB_CALENDAR_FEEDS or ~/.config/argos/feeds.json; deadlines can come from a script set in HUB_DEADLINES_SCRIPT.'));
}
async function calendar(el, ctx) {
  const { h, ic } = ctx;
  el.append(back(ctx), header(ctx, 'Calendar'));
  const body = h('div'); el.append(body);
  const [cs, series, status, feed] = await Promise.all([
    ctx.soft('/api/settings/calendar', null), ctx.soft('/api/calendar/series', { series: [] }),
    ctx.soft('/api/calendar/status', null), ctx.soft('/api/calendar/export', null)]);
  const PREF = { going: 'Going', ask: 'Ask me', not_interested: 'Not interested', unset: 'Ask me' };
  const seriesRow = x => {
    const sel = h('select', { class: 'f-in f-in-sm', 'aria-label': x.title }, [['ask', 'Ask me'], ['going', 'Always going'], ['not_interested', 'Not interested']].map(([v, l]) =>
      h('option', { value: v, selected: (x.pref === 'unset' ? 'ask' : x.pref) === v }, l)));
    sel.addEventListener('change', async () => {
      try { await ctx.api(`/api/calendar/series/${x.id}/pref`, { method: 'POST', body: { pref: sel.value } }); ctx.toast('Saved'); }
      catch (e) { ctx.toast(`Couldn’t save: ${e.message}`); }
    });
    return h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, x.title), h('div', { class: 'sub' }, [x.upcoming ? `${x.upcoming} coming up` : 'None coming up', x.setBy && x.setBy !== 'owner' ? `set by ${x.setBy}` : null].filter(Boolean).join(' · '))), sel);
  };
  const S = list(series, 'series');
  body.append(
    cs ? h('section', { class: 'sec' }, h('div', { class: 'group set' },
      swRow(ctx, 'Evening reminder', 'At 8 PM, for anything due the next day', cs.eveningReminder !== false, 'Evening reminder', async v => { await ctx.api('/api/settings/calendar', { method: 'PUT', body: { eveningReminder: v } }); ctx.toast('Saved'); }))) : null,
    status ? sourcesSection(ctx, status) : null,
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Events calendar series'),
      S.length ? h('div', { class: 'group set' }, S.map(seriesRow)) : h('div', { class: 'group set' }, h('div', { class: 'li li-quiet' }, 'No series yet.')),
      h('p', { class: 'foot' }, 'Optional events join your calendar only when you say Going. Only you set Not interested.')),
    feed && feed.webcal ? h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Apple Calendar'),
      h('div', { class: 'ical' }, feed.webcal),
      h('div', { class: 'd-acts' }, h('a', { class: 'btn fill', href: feed.webcal }, ic('cal', 18, 2), 'Subscribe'),
        h('button', { class: 'btn gray', type: 'button', on: { click: async () => { try { await navigator.clipboard.writeText(feed.webcal); ctx.toast('Copied'); } catch (e) { ctx.toast('Couldn’t copy'); } } } }, ic('copy', 18, 2), 'Copy link')),
      h('p', { class: 'foot' }, feed.note || '')) : null);
}

/* ---------- Where you usually are (typical week + place names) ---------- */
async function places(el, ctx) {
  const { h, ic, fmt } = ctx;
  el.append(back(ctx), header(ctx, 'Where you usually are'));
  const body = h('div'); el.append(body);
  let s = await ctx.soft('/api/settings/app', null);
  if (!s || !Array.isArray(s.places)) { body.append(missingCard(ctx, 'This setting')); return; }
  let P = s.places.map(p => ({ ...p })), W = (s.typical_week || []).map(r => ({ ...r, days: r.days.slice() }));
  const save = async (patch, msg = 'Saved') => {
    try { s = await ctx.api('/api/settings/app', { method: 'PATCH', body: patch }); P = s.places.map(p => ({ ...p })); W = s.typical_week.map(r => ({ ...r, days: r.days.slice() })); ctx.toast(msg); draw(); }
    catch (e) { ctx.toast(e.message === 'bad_rule_time' ? 'The end has to be after the start' : `Couldn’t save: ${e.message}`); draw(); }
  };
  const nameOf = id => (P.find(p => p.id === id) || {}).name || id;
  const daysLabel = d => d.length === 7 ? 'Every day' : d.join() === '1,2,3,4,5' ? 'Weekdays' : d.join() === '0,6' ? 'Weekends' : d.map(x => DAYS[x]).join(', ');
  const preview = h('div');
  async function drawPreview() {
    const r = await ctx.soft(`/api/whereabouts?from=${fmt.today()}&to=${fmt.addDays(fmt.today(), 1)}`, null);
    const segs = r && Array.isArray(r.segments) ? r.segments : [];
    fill(preview, segs.length ? h('div', { class: 'group set' }, segs.filter(x => x.end > Date.now()).slice(0, 8).map(x => h('div', { class: 'li' },
      h('div', { class: 'li-b' }, h('div', null, x.place === 'unknown' ? 'Not sure' : nameOf(x.place)),
        h('div', { class: 'sub' }, [`${fmt.dayLabel(fmt.dateOf(Math.max(x.start, Date.now())))} ${fmt.time(Math.max(x.start, Date.now()))}–${fmt.time(x.end)}`, x.why].filter(Boolean).join(' · ')))))) : null);
  }
  function ruleRow(r, i) {
    const dayBtns = h('div', { class: 'need-row day-row' }, [1, 2, 3, 4, 5, 6, 0].map(d => h('button', { type: 'button', class: ['need', r.days.includes(d) && 'on'], 'aria-pressed': String(r.days.includes(d)), on: { click: () => {
      const days = r.days.includes(d) ? r.days.filter(x => x !== d) : [...r.days, d];
      if (!days.length) { ctx.toast('Pick at least one day'); return; }
      W[i] = { ...r, days }; save({ typical_week: W });
    } } }, DAYS[d][0] + (d === 4 || d === 2 ? DAYS[d][1] : ''))));
    const st = h('input', { type: 'time', class: 'dt-in', value: r.start, 'aria-label': 'From' });
    const en = h('input', { type: 'time', class: 'dt-in', value: r.end, 'aria-label': 'Until' });
    const pl = h('select', { class: 'f-in f-in-sm', 'aria-label': 'Place' }, P.map(p => h('option', { value: p.id, selected: p.id === r.place }, p.name)));
    const ch = () => { W[i] = { ...r, start: st.value, end: en.value, place: pl.value }; save({ typical_week: W }); };
    st.addEventListener('change', ch); en.addEventListener('change', ch); pl.addEventListener('change', ch);
    return h('div', { class: 'card rule' },
      h('div', { class: 'rule-top' }, h('b', null, `${daysLabel(r.days)}, ${fmt.t12(toMin(r.start))}–${fmt.t12(toMin(r.end))}`),
        h('button', { class: 'txt-btn danger', type: 'button', on: { click: () => { const before = W.slice(); W.splice(i, 1); save({ typical_week: W }, 'Removed').then(() => ctx.toast('Removed', { undo: () => save({ typical_week: before }, 'Put back') })); } } }, 'Remove')),
      dayBtns,
      h('div', { class: 'rule-r' }, st, h('span', null, 'to'), en, h('span', null, 'at'), pl));
  }
  function draw() {
    fill(body, 
      h('p', { class: 'd-meta pad-x' }, 'The planner uses this to put flexible to-dos where you’ll be: a haircut when you’re out, reading when you’re home. The calendar wins when it says otherwise.'),
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Your typical week'),
        W.length ? W.map(ruleRow) : h('div', { class: 'group set' }, h('div', { class: 'li li-quiet' }, 'Nothing yet. Add when you’re usually somewhere, like weekdays 9 to 3 on campus.')),
        h('div', { class: 'd-acts d-acts-1' }, h('button', { class: 'btn tint', type: 'button', on: { click: () => {
          W.push({ days: [1, 2, 3, 4, 5], start: '09:00', end: '15:00', place: (P.find(p => p.id === 'campus') || P[0]).id }); save({ typical_week: W }, 'Added');
        } } }, ic('plus', 18, 2), 'Add a time'))),
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Places'),
        h('div', { class: 'group set' }, P.map((p, i) => {
          const inp = h('input', { class: 'f-in', value: p.name, maxlength: 40, 'aria-label': 'Place name' });
          inp.addEventListener('change', () => { const n = inp.value.trim(); if (!n) { inp.value = p.name; return; } P[i] = { ...p, name: n }; save({ places: P }); });
          const used = W.some(r => r.place === p.id);
          return h('div', { class: 'li' }, ic('pin', 18, 1.8, 'm'), inp,
            P.length > 1 && !used ? h('button', { class: 'txt-btn danger', type: 'button', on: { click: () => save({ places: P.filter(x => x.id !== p.id) }, 'Removed') } }, 'Remove') : null);
        }),
        h('button', { class: 'li', type: 'button', on: { click: () => {
          const name = 'New place'; let id = 'place', n = 2; while (P.some(p => p.id === id)) id = 'place' + n++;
          save({ places: [...P, { id, name }] }, 'Added. Tap its name to rename it');
        } } }, ic('plus', 18, 2, 'm'), h('div', { class: 'li-b' }, 'Add a place'))),
        h('p', { class: 'foot' }, 'A place used in your week can’t be removed until no time uses it.')),
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Today and tomorrow, as the planner sees it'), preview));
    drawPreview();
  }
  draw();
}
const toMin = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/* ---------- Layout: every tile, with Remove and Undo ---------- */
async function layout(el, ctx) {
  const { h, ic } = ctx;
  el.append(back(ctx), header(ctx, 'Layout'));
  const body = h('div'); el.append(body);
  async function draw() {
    const r = await ctx.soft('/api/tiles', null);
    const tiles = list(r, 'tiles').filter(t => !t.removed_at);
    const byPlace = {};
    for (const t of tiles) (byPlace[t.place] = byPlace[t.place] || []).push(t);
    const placeName = p => p === 'today' ? 'Today' : p.startsWith('sector:') ? `${ctx.sectorName(p.slice(7))} sector` : p.startsWith('course:') ? p.slice(7) : p.startsWith('project:') ? 'Project ' + p.slice(8) : p;
    fill(body, 
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Tiles', h('span', { class: 'r' }, h('button', { class: 'link', type: 'button', on: { click: undoTiles(draw) } }, ic('undo', 14, 2), ' Undo last change'))),
        Object.keys(byPlace).length ? Object.entries(byPlace).map(([p, L]) => [h('div', { class: 'd-lbl' }, placeName(p)), h('div', { class: 'group set' }, L.map(t => h('div', { class: 'li' },
          ic(kindInfo(t.kind).icon, 20, 1.8, 'm'),
          h('div', { class: 'li-b' }, h('div', null, t.title), h('div', { class: 'sub' }, [kindInfo(t.kind).name, lifeLabel(t), whoAdded(t), t.proposed ? 'waiting on you' : null].filter(Boolean).join(' · '))),
          h('button', { class: 'txt-btn danger', type: 'button', on: { click: () => removeTile(t, draw) } }, 'Remove'))))])
          : h('div', { class: 'group set' }, h('div', { class: 'li li-quiet' }, 'No tiles. Ask any agent for one, like “put a countdown to finals on Today”.'))),
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Fixed sections on Today'),
        h('div', { class: 'group set' }, ['Now and next, with focus blocks', 'Latest brief', 'Tiles', 'New', 'On your radar', 'Off your radar', 'Done today'].map(x => h('div', { class: 'li' }, h('div', { class: 'li-b' }, x)))),
        h('p', { class: 'foot' }, 'These stay where they are.')),
      h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'What agents can add'),
        h('div', { class: 'group set' }, Object.entries(TILE_KINDS).filter(([k]) => ['checklist', 'progress', 'reading', 'countdown', 'focus', 'timer', 'note', 'list', 'quickask', 'chart'].includes(k)).map(([k, x]) => h('div', { class: 'li' }, ic(x.icon, 20, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, x.name), x.sub ? h('div', { class: 'sub' }, x.sub) : null)))),
        h('p', { class: 'foot' }, 'Agents add tiles when you ask, from this fixed set, and only fill in the data. Anything they suggest on their own, or want to keep for good, asks you first.')));
  }
  draw();
  ctx.on('tiles', draw);
}

/* ---------- Sectors and names, Claude ---------- */
async function app(el, ctx) {
  const { h } = ctx;
  el.append(back(ctx), header(ctx, 'Sectors and names'));
  const body = h('div'); el.append(body);
  let s = await ctx.soft('/api/settings/app', null);
  if (!s) { body.append(missingCard(ctx, 'App settings')); return; }
  const save = async (patch, msg = 'Saved') => {
    s = await ctx.api('/api/settings/app', { method: 'PATCH', body: patch });
    Object.assign(ctx.settings, s); ctx.refreshNav && ctx.refreshNav(); ctx.toast(msg);
  };
  const name = h('input', { class: 'f-in', value: s.user_name || '', maxlength: 40, 'aria-label': 'Your name' });
  name.addEventListener('change', () => name.value.trim() && save({ user_name: name.value.trim() }).catch(e => ctx.toast(`Couldn’t save: ${e.message}`)));
  const about = h('textarea', { class: 'f-in setup-ta', maxlength: 2000, rows: 3, 'aria-label': 'About you', placeholder: 'A few lines that help the agents and mail sorting (optional)' });
  about.value = s.user_about || '';
  about.addEventListener('change', () => save({ user_about: about.value.trim() }).catch(e => ctx.toast(`Couldn’t save: ${e.message}`)));
  const num = (v, lo, hi, label, key, unit) => {
    const i = h('input', { type: 'number', class: 'f-in f-in-num', value: String(v), min: lo, max: hi, inputmode: 'numeric', 'aria-label': label });
    i.addEventListener('change', () => { const n = Math.round(Number(i.value)); if (!Number.isFinite(n) || n < lo || n > hi) { i.value = String(s[key]); return; } save({ [key]: n }).catch(e => ctx.toast(`Couldn’t save: ${e.message}`)); });
    return h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, label), unit ? h('div', { class: 'sub' }, unit) : null), i);
  };
  body.append(
    h('section', { class: 'sec' }, h('div', { class: 'group set' },
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'Your name'), name),
      h('div', { class: 'li li-col' }, h('div', { class: 'li-b' }, 'About you'), about),
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, 'The box'), h('div', { class: 'sub' }, 'Set on the box itself (HUB_BOX_NAME)')), h('span', { class: 'sub' }, s.box_name)))),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Sectors'),
      h('div', { class: 'group set' }, (s.sectors || []).map(x => {
        const n = h('input', { class: 'f-in', value: x.name, maxlength: 30, 'aria-label': `Name for ${x.id}` });
        n.addEventListener('change', () => n.value.trim() && save({ sectors: [{ id: x.id, name: n.value.trim() }] }).catch(e => ctx.toast(`Couldn’t save: ${e.message}`)));
        return h('div', { class: 'li' }, n, sw(ctx, x.enabled, `${x.name} on`, v => save({ sectors: [{ id: x.id, enabled: v }] }, v ? 'Turned on' : 'Turned off')));
      })),
      h('p', { class: 'foot' }, 'A sector that’s off leaves the sidebar and tab bar; nothing in it is deleted.')),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h sec-h-sm' }, 'Claude'),
      h('div', { class: 'group set' },
        swRow(ctx, 'Pause Claude', 'Everything stays on the box until you turn it back on', s.claude_paused, 'Pause Claude', v => save({ claude_paused: v }, v ? 'Claude paused' : 'Claude back on')),
        num(s.plan_daily_cap_min, 0, 1440, 'Planned work a day', 'plan_daily_cap_min', 'Minutes the planner may fill')),
      h('p', { class: 'foot' }, 'Claude runs on your subscription. When paused, agents say so instead of asking it. When your plan limit is used up, they wait for it to reset and carry on.')));
}

/* ---------- On the box vs. Claude ---------- */
async function engines(el, ctx) {
  const { h, ic } = ctx;
  el.append(back(ctx), header(ctx, 'On the box vs. Claude'));
  const body = h('div'); el.append(body);
  let days = 7;
  const seg = h('div', { class: 'seg' }, [[1, 'Today'], [7, '7 days'], [30, '30 days']].map(([d, l]) => h('button', { type: 'button', class: d === days ? 'on' : null, on: { click: e => { days = d; seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === e.currentTarget)); draw(); } } }, l)));
  el.insertBefore(seg, body);
  async function draw() {
    const r = await ctx.soft(`/api/stats/engines?days=${days}`, null);
    if (!r) { fill(body, missingCard(ctx, 'This')); return; }
    const tot = r.total || { nuc: 0, claude: 0 }, all = (tot.nuc || 0) + (tot.claude || 0);
    const bar = h('div', { class: 'bl-meter' }, h('i', { class: 'tone-bg-later' })); bar.firstChild.style.width = (all ? Math.round(tot.nuc / all * 100) : 0) + '%';
    fill(body, 
      h('div', { class: 'card pad-card' }, h('div', { class: 'bl-top' }, h('span', { class: 'bl-lab' }, all ? `${Math.round(tot.nuc / all * 100)}% on the ${ctx.boxName}` : 'Nothing yet'),
        h('span', { class: 'bl-n' }, `${tot.nuc || 0} on the ${ctx.boxName} · ${tot.claude || 0} with Claude`)), bar),
      h('section', { class: 'sec' }, h('div', { class: 'group set' }, Object.entries(r.sectors || {}).map(([k, v]) => h('div', { class: 'li' },
        h('div', { class: 'li-b' }, h('div', null, ctx.sectorName(k) || k)), h('span', { class: 'sub' }, `${v.nuc || 0} `, ctx.mark('nuc', { glyphOnly: true }), ` · ${v.claude || 0} `, ctx.mark('claude', { glyphOnly: true }))))),
        h('p', { class: 'foot' }, `Local models on the ${ctx.boxName} do the sorting, summaries, extraction and briefs; Claude only decides what they can’t.`)));
  }
  draw();
}

/* ---------- Schedules ---------- */
async function schedules(el, ctx) {
  const { h } = ctx;
  el.append(back(ctx), header(ctx, 'Schedules'));
  const r = await ctx.soft('/api/jobs', null);
  const J = list(r, 'jobs');
  el.append(J.length ? h('section', { class: 'sec' }, h('div', { class: 'group set' }, J.map(j => h('div', { class: 'li' },
    h('div', { class: 'li-b' }, h('div', null, j.description || j.name),
      h('div', { class: 'sub' }, [j.cron ? 'Cron ' + j.cron : j.every ? `Every ${ctx.fmt.dur(Math.round(j.every / 60000))}` : null,
        j.nextRunAt ? 'next ' + ctx.fmt.until(j.nextRunAt) : null,
        j.lastRun ? (j.lastRun.ok ? 'last ran ' + ctx.fmt.ago(j.lastRun.endedAt || j.lastRun.startedAt) : 'last run failed') : null,
        j.running ? 'running now' : null].filter(Boolean).join(' · '))),
    j.engine && j.engine !== 'none' ? ctx.mark(j.engine === 'claude' ? 'claude' : 'nuc', { glyphOnly: true }) : null)))) : missingCard(ctx, 'The schedule list'));
}

/* ---------- Accounts ---------- */
async function accounts(el, ctx) {
  const { h, ic } = ctx;
  el.append(back(ctx), header(ctx, 'Accounts'));
  const r = await ctx.soft('/api/mail/accounts', null);
  const A = list(r, 'accounts');
  const off = r && r.enabled === false;
  el.append(
    off ? h('p', { class: 'd-meta pad-x' }, 'Mail is off. Add an account with bun scripts/mail-add-account.ts (Gmail or IMAP), set HUB_MAIL=on in hub.env and restart (see docs/mail.md).')
      : r && r.error ? h('p', { class: 'd-meta pad-x' }, `Mail isn’t running: ${r.error}`)
      : r && r.connected === false ? h('p', { class: 'd-meta pad-x' }, 'The mail watcher isn’t answering right now.') : null,
    off ? null : A.length ? h('section', { class: 'sec' }, h('div', { class: 'group set' }, A.map(a => h('div', { class: 'li' }, ic('mail', 20, 1.8, 'm'),
      h('div', { class: 'li-b' }, h('div', null, a.label), h('div', { class: 'sub' }, [a.address, a.state === 'watching' ? 'watching' : a.state, a.lastError].filter(Boolean).join(' · '))))))) : missingCard(ctx, 'The account list'),
    h('p', { class: 'foot' }, 'Read and sorted on the box. Drafts are saved to the account’s Drafts folder; nothing is ever sent from here. Discord is never read.'));
}

export const pages = { notifications, time: timeZone, calendar, places, layout, app, engines, schedules, accounts };
