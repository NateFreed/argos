/* Calendar: day, week and month from GET /api/calendar, every event with where it came from.
   Study blocks (source study-block) and planner placements (plan-block) show as accent "focus"
   blocks; optional events-calendar events and open invites show dashed. Answers go to the hub. */
import { fill } from '/core/dom.js';
import * as fmt from '/core/fmt.js';
import { soft } from '/core/api.js';

const H0 = 7 * 60, H1 = 23 * 60;
const SRC_ICON = { 'feed-classes': 'school', 'feed-events': 'people', 'feed-personal': 'cal', 'feed-other': 'cal', 'imported-deadlines': 'school',
  'email-invite': 'cal', 'found-in-email': 'mail', 'study-block': 'cap', 'plan-block': 'clock', manual: 'cal' };
export const isFocus = e => e.source === 'study-block' || e.source === 'plan-block';
const isMaybe = e => e.status === 'tentative' || e.status === 'suggested' || (e.optional && e.answer !== 'going') || (e.source === 'email-invite' && e.question && !e.answer);
const isDue = e => e.kind === 'deadline';
const list = (r, k) => Array.isArray(r) ? r : r && Array.isArray(r[k]) ? r[k] : [];

/** One day's events (for Today's glance). */
export async function loadDay(date) {
  const r = await soft(`/api/calendar?view=day&date=${date}`, { events: [] });
  return { events: list(r, 'events') };
}

/** Timed, non-deadline events as glance blocks {s, e, t, w, focus, study, ev}. */
export function busyBlocks(events) {
  return events.filter(e => !e.allDay && !isDue(e) && e.status !== 'cancelled' && e.status !== 'suggested' && !(e.optional && e.answer !== 'going'))
    .map(e => ({ s: fmt.minOf(e.start), e: fmt.dateOf(e.end) > fmt.dateOf(e.start) ? 1440 : fmt.minOf(e.end), t: e.title, w: e.location || '',
      focus: isFocus(e), study: e.source === 'study-block', ev: e,
      est: e.source === 'plan-block' && e.details && e.details.place ? 'at ' + placeWord(e.details.place) : '' }))
    .sort((a, b) => a.s - b.s);
}
let placeNames = {};
const placeWord = id => placeNames[id] || id;

export function sourceLine(e, ctx) {
  const box = ctx.boxName;
  switch (e.source) {
    case 'study-block': return ['cap', 'Study block', `Planned on the ${box} by the Study sector`];
    case 'plan-block': return ['clock', e.details && e.details.by === 'owner' ? 'Placed by you' : `Planned on the ${box}`, e.details && e.details.place ? `A free stretch when you’re usually ${placeWord(e.details.place) === 'home' ? 'at home' : 'at ' + placeWord(e.details.place)}` : 'A free stretch in your week'];
    case 'feed-classes': return ['school', 'Class schedule', e.courseName || e.course || ''];
    case 'feed-events': return ['people', 'Events calendar', e.optional ? `Optional${e.series ? ' · ' + e.series.title : ''}` : 'From the events calendar'];
    case 'feed-personal': return ['cal', 'Your calendar', ''];
    case 'feed-other': return ['cal', 'Calendar feed', ''];
    case 'imported-deadlines': return ['school', 'Imported deadlines', e.courseName || e.course || 'Assignment'];
    case 'email-invite': return ['cal', 'Calendar invite', e.answer ? `You said ${e.answer === 'going' ? 'yes' : e.answer === 'maybe' ? 'maybe' : 'no'}` : 'Waiting on your answer'];
    case 'found-in-email': return ['mail', 'Found in an email', e.status === 'suggested' ? 'Interested? card' : ''];
    case 'manual': return ['cal', 'Added by you', ''];
    default: return [SRC_ICON[e.source] || 'cal', e.source || 'Calendar', ''];
  }
}

export function renderCalendar(el, ctx, a, b) {
  const { h, ic } = ctx;
  const q = ctx.route.query;
  let view = ['day', 'week', 'month'].includes(a) ? a : ctx.store.get('cal.view', ctx.isWide() ? 'week' : 'day');
  let date = q.get('date') && /^\d{4}-\d{2}-\d{2}$/.test(q.get('date')) ? q.get('date') : fmt.today();
  let showOpt = ctx.store.get('cal.opt', false);
  let alive = true, data = [], deadlinesDone = new Map();
  const body = h('div');
  const todayBtn = h('button', { class: 'txt-btn', type: 'button', on: { click: () => { date = fmt.today(); load(); } } }, 'Today');
  const seg = h('div', { class: 'seg cal-seg', role: 'group', 'aria-label': 'View' }, [['day', 'Day'], ['week', 'Week'], ['month', 'Month']].map(([k, n]) =>
    h('button', { type: 'button', class: view === k ? 'on' : null, data: { v: k }, on: { click: e => { view = k; ctx.store.set('cal.view', k); seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === k)); load(); } } }, n)));
  const optSw = h('button', { class: ['sw-t', !showOpt && 'off'], role: 'switch', 'aria-checked': String(showOpt), 'aria-label': 'Show event options', type: 'button',
    on: { click: () => { showOpt = !showOpt; ctx.store.set('cal.opt', showOpt); optSw.classList.toggle('off', !showOpt); optSw.setAttribute('aria-checked', String(showOpt)); load(); } } });
  const sub = h('div', { class: 'hdr-date' }, fmt.monthName(date));
  el.append(
    h('div', { class: 'hdr' }, h('div', null, sub, h('h1', { class: 'large' }, 'Calendar')), h('div', { class: 'hdr-btns' }, todayBtn)),
    seg,
    h('div', { class: 'cal-src' }, h('span', { class: 'cs-on' }, ic('check', 12, 3), 'Classes'), h('span', { class: 'cs-on' }, ic('check', 12, 3), 'Your calendar'),
      h('span', { class: 'cs-opt' }, 'Show event options', optSw)),
    body,
    h('p', { class: 'cal-foot' },
      h('button', { class: 'txt-btn', type: 'button', on: { click: () => icalSheet(ctx) } }, ic('link', 14, 2), ' Show in Apple Calendar'), h('br'),
      `One calendar, built on the ${ctx.boxName} from every account, your calendar feeds, dates found in emails, Study blocks, planned to-dos and invites you said yes to. Events-calendar options join only when you say Going.`));

  const range = () => {
    if (view === 'day') return { from: date, to: fmt.addDays(date, 1) };
    if (view === 'week') { const m = fmt.addDays(date, -((fmt.weekday(date) + 6) % 7)); return { from: m, to: fmt.addDays(m, 7) }; }
    const first = date.slice(0, 7) + '-01', start = fmt.addDays(first, -((fmt.weekday(first) + 6) % 7));
    return { from: start, to: fmt.addDays(start, 42) };
  };
  async function load() {
    const r = range();
    sub.textContent = fmt.monthName(date);
    const [cal, settings] = await Promise.all([
      soft(`/api/calendar?from=${r.from}&to=${r.to}${showOpt ? '&options=1' : ''}`, { events: [] }),
      soft('/api/settings/app', null),
    ]);
    if (!alive) return;
    if (settings && Array.isArray(settings.places)) placeNames = Object.fromEntries(settings.places.map(p => [p.id, p.name]));
    data = list(cal, 'events');
    draw(r);
  }
  const on = d => data.filter(e => (e.allDay ? e.date <= d && (e.endDate ? e.endDate > d : e.date === d) : fmt.dateOf(e.start) === d) && e.status !== 'cancelled');
  const timed = d => on(d).filter(e => !e.allDay && !isDue(e)).map(e => ({ e, s: fmt.minOf(e.start), en: fmt.dateOf(e.end) > d ? 1440 : Math.max(fmt.minOf(e.end), fmt.minOf(e.start) + 15) })).sort((x, y) => x.s - y.s);
  const dues = d => on(d).filter(e => isDue(e) || e.allDay);

  function draw(r) {
    const nb = dir => h('button', { type: 'button', 'aria-label': dir < 0 ? 'Previous' : 'Next', on: { click: () => {
      date = view === 'day' ? fmt.addDays(date, dir) : view === 'week' ? fmt.addDays(date, 7 * dir) : shiftMonth(date, dir); load();
    } } }, ic(dir < 0 ? 'left' : 'right', 22, 2.2));
    const navb = h('span', { class: 'navb' }, nb(-1), nb(1));
    if (view === 'month') { fill(body, h('div', { class: 'cal-nav' }, h('b', null, fmt.monthName(date)), navb), month(r)); return; }
    if (view === 'day') {
      const m = fmt.addDays(date, -((fmt.weekday(date) + 6) % 7));
      fill(body, 
        h('div', { class: 'cal-nav' }, h('b', null, fmt.long(date) + (date === fmt.today() ? ' · Today' : '')), navb),
        h('div', { class: 'dstrip' }, [0, 1, 2, 3, 4, 5, 6].map(k => { const d = fmt.addDays(m, k); return h('button', { class: ['ds', d === date && 'on', d === fmt.today() && 'today'], type: 'button', on: { click: () => { date = d; load(); } } },
          fmt.wd(d)[0], h('b', null, String(Number(d.slice(8)))), h('i', { class: d >= r.from && d < r.to && on(d).length ? null : 'no' })); })),
        dueList(date), dayGrid(date));
      return;
    }
    fill(body, h('div', { class: 'cal-nav' }, h('b', null, `${fmt.short(r.from)} – ${fmt.short(fmt.addDays(r.from, 6))}`), navb), agenda(r.from), weekGrid(r.from));
  }

  function evBtn(x, d, y, left, full) {
    const e = x.e, mb = isMaybe(e), past = d < fmt.today() || (d === fmt.today() && x.en <= fmt.minOf(Date.now()));
    const top = y(Math.max(x.s, H0)), ht = Math.max(20, y(Math.min(x.en, H1)) - top - 2);
    const b = h('button', { class: ['cev', isFocus(e) ? 'focus' : mb ? (e.optional ? 'opt' : 'maybe') : null, past && 'past'], type: 'button',
      'aria-label': `${e.title}, ${fmt.rng(x.s, x.en)}`, on: { click: () => eventSheet(e, ctx, load) } },
      h('b', null, (isFocus(e) && e.source === 'plan-block' ? '' : '') + e.title + (mb ? '?' : '')),
      full && ht >= 36 ? h('span', { class: 'ev-s' }, fmt.rng(x.s, x.en) + (e.location ? ' · ' + e.location : '')) : null,
      h('span', { class: 'ev-g' }, ic(SRC_ICON[e.source] || 'cal', 13, 2)));
    const w = `((${left[1]}) / ${x._n})`;
    b.style.top = top + 'px'; b.style.height = ht + 'px';
    b.style.left = `calc(${left[0]} + ${w} * ${x._c})`; b.style.width = `calc(${w} - 3px)`;
    return b;
  }
  function lay(L) {
    let cl = [], end = -1;
    const flush = () => { const cols = []; cl.forEach(x => { let c = cols.findIndex(v => v <= x.s); if (c < 0) { c = cols.length; cols.push(0); } cols[c] = x.en; x._c = c; }); cl.forEach(x => x._n = cols.length); cl = []; };
    L.forEach(x => { if (cl.length && x.s >= end) { flush(); end = -1; } cl.push(x); end = Math.max(end, x.en); }); flush();
    return L;
  }
  const hourLabel = m => m === 720 ? 'Noon' : fmt.t12(m).replace(':00', '');
  function dayGrid(d) {
    const ph = 48, y = m => (m - H0) / 60 * ph, now = fmt.minOf(Date.now());
    const g = h('div', { class: 'dgrid' });
    g.style.height = y(H1) + 'px';
    for (let m = H0; m <= H1; m += 60) {
      const l = h('span', { class: 'dg-h' }, hourLabel(m)), ln = h('span', { class: 'dg-l' });
      l.style.top = ln.style.top = y(m) + 'px'; g.append(l, ln);
    }
    for (const x of lay(timed(d))) g.append(evBtn(x, d, y, ['60px', '100% - 60px'], true));
    if (d === fmt.today() && now >= H0 && now <= H1) { const n = h('div', { class: 'now-l' }); n.style.top = y(now) + 'px'; g.append(n); }
    if (!timed(d).length) g.append(h('p', { class: 'cal-empty' }, 'Nothing on the calendar.'));
    return g;
  }
  function dueRow(e, withTime) {
    const done = e.done || false;
    const p = e.date <= fmt.today() ? 'urgent' : fmt.daysBetween(fmt.today(), e.date) <= 6 ? 'soon' : 'later';
    return h('button', { class: 'li', type: 'button', on: { click: () => eventSheet(e, ctx, load) } },
      withTime ? h('span', { class: 'tm' }, e.allDay ? 'Due' : fmt.time(e.start)) : null,
      isDue(e) ? (done ? ic('checkc', 18, 1.8, 'g') : h('span', { class: ['pdot', p] })) : ic('cal', 16, 2, 'm'),
      h('div', { class: 'li-b' }, h('div', null, e.courseName && isDue(e) ? `${e.course}: ${e.title}` : e.title),
        h('div', { class: 'sub' }, [isDue(e) ? (e.allDay ? 'Due' : 'Due ' + fmt.time(e.start)) : 'All day', sourceLine(e, ctx)[1]].join(' · '))),
      ic('right', 16, 2, 'm'));
  }
  function dueList(d) {
    const L = dues(d);
    return L.length ? h('div', { class: 'dues' }, h('div', { class: 'group' }, L.map(e => dueRow(e)))) : null;
  }
  function agenda(from) {
    const out = h('div', { class: 'ag' });
    for (let k = 0; k < 7; k++) {
      const d = fmt.addDays(from, k), E = timed(d), U = dues(d);
      out.append(h('div', { class: ['ag-h', d === fmt.today() && 'today'] }, fmt.long(d) + (d === fmt.today() ? ' · Today' : '')),
        h('div', { class: 'group' },
          !E.length && !U.length ? h('div', { class: 'li li-quiet' }, 'Nothing on the calendar') : null,
          U.map(e => dueRow(e, true)),
          E.map(x => h('button', { class: 'li', type: 'button', on: { click: () => eventSheet(x.e, ctx, load) } },
            h('span', { class: 'tm' }, fmt.t12(x.s)),
            h('div', { class: 'li-b' }, h('div', { class: isFocus(x.e) ? 'ev-focus' : isMaybe(x.e) ? 'ev-maybe' : null }, x.e.title + (isMaybe(x.e) ? '?' : '')),
              h('div', { class: 'sub' }, `until ${fmt.t12(x.en)}${x.e.location ? ' · ' + x.e.location : ''}${isFocus(x.e) ? ' · ' + sourceLine(x.e, ctx)[1] : ''}`)),
            ic(SRC_ICON[x.e.source] || 'cal', 18, 1.8, 'm')))));
    }
    return out;
  }
  function weekGrid(from) {
    const ph = 36, y = m => (m - H0) / 60 * ph, H = y(H1), now = fmt.minOf(Date.now());
    const g = h('div', { class: 'wkg' });
    const hd = [h('div')], du = [h('div')];
    const axis = h('div', { class: 'wkg-x' }); axis.style.height = H + 'px';
    for (let m = H0; m < H1; m += 60) { const l = h('span', { class: 'dg-h dg-h-w' }, hourLabel(m)); l.style.top = y(m) + 'px'; axis.append(l); }
    const cols = [axis];
    for (let k = 0; k < 7; k++) {
      const d = fmt.addDays(from, k);
      hd.push(h('div', { class: ['wkg-h', d === fmt.today() && 'today'], role: 'button', tabindex: '0', on: { click: () => { date = d; view = 'day'; seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === 'day')); load(); } } }, fmt.wd(d), h('b', null, String(Number(d.slice(8))))));
      du.push(h('div', { class: 'wkg-d' }, dues(d).map(e => h('button', { type: 'button', on: { click: () => eventSheet(e, ctx, load) } }, isDue(e) ? h('span', { class: ['pdot', 'sm', e.date <= fmt.today() ? 'urgent' : 'soon'] }) : null, e.title))));
      const c = h('div', { class: 'wkg-c' }); c.style.height = H + 'px';
      for (const x of lay(timed(d))) c.append(evBtn(x, d, y, ['1px', '100%'], false));
      if (d === fmt.today() && now >= H0 && now <= H1) { const n = h('div', { class: 'now-l now-l-w' }); n.style.top = y(now) + 'px'; c.append(n); }
      cols.push(c);
    }
    g.append(...hd, ...du, ...cols);
    return g;
  }
  function month(r) {
    const g = h('div', { class: 'mgrid' }, ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => h('div', { class: 'mh' }, x)));
    const mon = date.slice(0, 7);
    for (let k = 0; k < 42; k++) {
      const d = fmt.addDays(r.from, k);
      if (k >= 35 && d.slice(0, 7) !== mon) break;
      const inM = d.slice(0, 7) === mon;
      const E = on(d).filter(e => e.source !== 'feed-classes' && !isFocus(e));
      const items = [...E.filter(isDue).map(e => h('span', { class: 'mt due' }, e.title)), ...E.filter(e => !isDue(e)).map(e => h('span', { class: 'mt' }, e.title + (isMaybe(e) ? '?' : '')))];
      g.append(h('button', { class: ['mc', d === fmt.today() && 'today', d === date && 'on', !inM && 'out'], type: 'button', 'aria-label': fmt.long(d),
        on: { click: () => { date = d; view = 'day'; seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === 'day')); load(); } } },
        h('b', null, String(Number(d.slice(8)))),
        h('span', { class: 'mdots' }, E.slice(0, 4).map(e => h('i', { class: isDue(e) ? (e.date <= fmt.today() ? 'urgent' : 'soon') : null }))),
        items.slice(0, 3), items.length > 3 ? h('span', { class: 'mt more' }, `+${items.length - 3} more`) : null));
    }
    return h('div', null, g, h('p', { class: 'cal-foot' }, 'Month shows deadlines and events, not classes. Tap a day to open it.'));
  }

  load();
  // Deep links: /calendar/event/<id> and /calendar/ask/<id>.
  if ((a === 'event' || a === 'ask') && b) openEventById(b, ctx, load);
  ctx.on('calendar', load);
  ctx.on('tasks', load);
  return () => { alive = false; };
}

const shiftMonth = (d, n) => { let y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)) - 1 + n; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return `${y}-${String(m + 1).padStart(2, '0')}-01`; };

async function openEventById(id, ctx, reload) {
  const r = await ctx.soft(`/api/calendar/events/${encodeURIComponent(id)}`, null);
  if (r && r.event) eventSheet(r.event, ctx, reload);
  else ctx.toast('That event isn’t on the calendar anymore.');
}

/** The event sheet: when, where, where it came from, and the answers it's waiting on. */
export function eventSheet(e, ctx, reload) {
  const { h, ic } = ctx;
  const [icon, src, srcSub] = sourceLine(e, ctx);
  const mb = isMaybe(e);
  const when = e.allDay ? fmt.long(e.date) + (e.endDate && fmt.addDays(e.date, 1) !== e.endDate ? ' – ' + fmt.long(fmt.addDays(e.endDate, -1)) : '')
    : `${fmt.long(fmt.dateOf(e.start))} · ${fmt.rng(fmt.minOf(e.start), fmt.minOf(e.end))}`;
  const desc = e.details && typeof e.details.description === 'string' ? e.details.description.slice(0, 1200) : '';
  const answer = async (v, label) => {
    try {
      if (e.source === 'found-in-email' && e.status === 'suggested') await ctx.api(`/api/calendar/suggestions/${e.id}/${v === 'going' ? 'accept' : 'dismiss'}`, { method: 'POST', body: {} });
      else await ctx.api(`/api/calendar/events/${e.id}/answer`, { method: 'POST', body: { answer: v } });
      ctx.toast(label, { undo: e.status === 'suggested' ? null : async () => { await ctx.api(`/api/calendar/events/${e.id}/answer`, { method: 'POST', body: { answer: null } }); reload && reload(); } });
      reload && reload();
    } catch (err) { ctx.toast(`Couldn’t answer: ${err.message}`); }
  };
  const asks = !isDue(e) && (e.optional || e.source === 'email-invite' || e.status === 'suggested');
  const kids = [
    mb ? h('div', { class: 'd-chips' }, h('span', { class: 'chip soon' }, e.status === 'suggested' ? 'Interested?' : e.optional ? 'Optional' : 'Waiting on your answer')) : null,
    h('h2', { class: 'd-t' }, (isDue(e) && e.course ? `${e.course}: ` : '') + e.title + (mb ? '?' : '')),
    h('p', { class: 'd-meta' }, when, e.location ? [h('br'), e.location] : null),
    desc ? h('p', { class: 'd-sum' }, desc) : null,
    e.question && e.question.why ? h('p', { class: 'lean' }, ic('eye', 16, 2), h('span', null, e.question.why)) : e.why ? h('p', { class: 'lean' }, ic('eye', 16, 2), h('span', null, e.why)) : null,
    e.signup ? h('p', { class: 'd-sug' }, ic('clock', 18), h('span', null, `Sign up by ${fmt.long(fmt.dateOf(e.signup.by))}`)) : null,
    h('div', { class: 'd-lbl' }, 'Where it came from'),
    h('div', { class: 'group' }, h('div', { class: 'li' }, ic(icon, 20, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, src), srcSub ? h('div', { class: 'sub' }, srcSub) : null)),
      e.provenance ? h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', { class: 'sub' }, e.provenance))) : null,
      (e.alsoFrom || []).map(x => h('div', { class: 'li' }, ic(SRC_ICON[x.source] || 'cal', 20, 1.8, 'm'), h('div', { class: 'li-b' }, h('div', null, 'Also from ' + sourceLine(x, ctx)[1]), x.provenance ? h('div', { class: 'sub' }, x.provenance) : null)))),
    e.url ? h('p', { class: 'd-meta' }, h('a', { class: 'link', href: e.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the original ›')) : null,
  ];
  const s = ctx.sheet({ title: isFocus(e) ? (e.source === 'study-block' ? 'Study block' : 'Planned') : isDue(e) ? 'Deadline' : mb ? 'Maybe' : 'Event', body: h('div', null, kids) });
  const acts = [];
  if (asks) {
    if (e.answer) acts.push(h('div', { class: 'conf' }, h('div', { class: 'conf-h' }, ic(e.answer === 'going' ? 'checkc' : 'nosign', 20),
      h('span', { class: 'grow' }, e.answer === 'going' ? 'Going · on your calendar' : e.answer === 'maybe' ? 'Maybe' : 'Not going'),
      h('button', { class: 'txt-btn', type: 'button', on: { click: () => { s.close(); answer(null, 'Answer cleared'); } } }, 'Undo'))));
    else acts.push(h('div', { class: 'ask-b ask-b2' },
      h('button', { class: 'btn fill', type: 'button', on: { click: () => { s.close(); answer('going', 'Going · added to your calendar'); } } }, e.status === 'suggested' ? 'I’m interested' : 'Yes, going'),
      h('button', { class: 'btn gray', type: 'button', on: { click: () => { s.close(); answer('not_going', 'Noted'); } } }, e.status === 'suggested' ? 'Not this time' : 'No')));
    if (e.series && e.series.id) acts.push(seriesRow(e.series, ctx, reload));
  }
  if (isDue(e)) {
    acts.push(h('div', { class: 'd-acts d-acts-1' }, h('button', { class: ['btn', e.done ? 'gray' : 'fill'], type: 'button', on: { click: async () => {
      try { await ctx.api(`/api/deadlines/${e.id}/${e.done ? 'undone' : 'done'}`, { method: 'POST', body: {} }); s.close(); ctx.toast(e.done ? 'Marked not done' : 'Marked done · its reminders stop'); reload && reload(); }
      catch (err) { ctx.toast(`Couldn’t mark it: ${err.message}`); }
    } } }, e.done ? 'Mark not done' : 'Mark done')),
    h('p', { class: 'foot' }, 'Marking it done stops its reminders, including the 8 PM one the evening before.'));
  }
  if (e.source === 'plan-block' && e.details && e.details.taskId) {
    acts.push(h('div', { class: 'd-acts' },
      h('button', { class: 'btn tint', type: 'button', on: { click: () => { s.close(); ctx.go('#/secretary/task/' + e.details.taskId); } } }, ic('clock', 18, 2), 'Move it or not then')));
  }
  if (e.source === 'study-block') {
    acts.push(h('div', { class: 'd-acts' }, h('button', { class: 'btn tint', type: 'button', on: { click: () => { s.close(); ctx.go('#/study'); } } }, ic('cap', 18, 2), 'Open in Study')));
  }
  s.body.append(...acts);
}

function seriesRow(series, ctx, reload) {
  const { h } = ctx;
  const PREF = [['going', 'Always going'], ['ask', 'Ask me each time'], ['not_interested', 'Not interested']];
  const seg = h('div', { class: 'seg seg-in' }, PREF.map(([k, l]) => h('button', { type: 'button', class: series.pref === k ? 'on' : null, on: { click: async ev => {
    try {
      await ctx.api(`/api/calendar/series/${series.id}/pref`, { method: 'POST', body: { pref: k } });
      seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === ev.currentTarget));
      ctx.toast(k === 'not_interested' ? `Won’t show ${series.title} again` : 'Saved');
      reload && reload();
    } catch (e) { ctx.toast(`Couldn’t save: ${e.message}`); }
  } } }, l)));
  return h('div', null, h('div', { class: 'd-lbl' }, `Every ${series.title}`), seg);
}

/* Apple Calendar: the read-only feed (GET /api/calendar/export). */
async function icalSheet(ctx) {
  const { h, ic } = ctx;
  const r = await ctx.soft('/api/calendar/export', null);
  const url = r && r.webcal;
  ctx.sheet({ title: 'Apple Calendar', body: h('div', null,
    h('p', { class: 'd-meta' }, 'Subscribe once and this calendar shows up next to your others in Apple Calendar, on every device. It’s read-only there: answer questions and move things here.'),
    url ? h('div', { class: 'ical' }, url) : h('p', { class: 'd-meta' }, 'The feed link isn’t available right now.'),
    url ? h('div', { class: 'd-acts' },
      h('a', { class: 'btn fill', href: url }, ic('cal', 18, 2), 'Subscribe'),
      h('button', { class: 'btn gray', type: 'button', on: { click: async () => { try { await navigator.clipboard.writeText(url); ctx.toast('Copied'); } catch (e) { ctx.toast('Couldn’t copy'); } } } }, ic('copy', 18, 2), 'Copy link')) : null,
    r && r.note ? h('p', { class: 'foot' }, r.note) : null) });
}
