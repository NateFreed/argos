/* Study: Overview, Study plan, course pages, the focus timer, "How long things take you",
   Quiz me and the Study sector page. Ported from the approved prototype (design/study, v5.3) onto
   real data from /api/study/*. Empty states where there is nothing yet; never sample data.
   The module contract is in public/core/README.md. Everything untrusted goes in through h(). */

const API = '/api/study';
const enc = encodeURIComponent;
const KINDS = ['dense', 'textbook', 'articles', 'fiction', 'problems', 'essay', 'flashcards'];

const mono = (h, code) => h('span', { class: 'st-mono' }, String(code || '?').replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase() || '?');
const meter = (h, pct) => h('span', { class: 'st-meter' }, h('i', { style: { width: Math.max(0, Math.min(100, pct || 0)) + '%' } }));

export default {
  id: 'study',
  title: 'Study',
  css: true,
  async nav(ctx) {
    const rows = [{ path: 'study', label: 'Overview', icon: 'book' }, { path: 'study/plan', label: 'Study plan', icon: 'clock' }];
    const r = await ctx.soft(`${API}/courses`, { courses: [] });
    for (const c of (r.courses || []).filter(c => c.active || c.open_tasks)) {
      // group: the courses sit under Study plan in the sidebar, which can fold them away.
      rows.push({ path: `study/course/${enc(c.code)}`, label: c.name || c.code, mono: String(c.code).replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase(), group: 'study/plan' });
    }
    rows.push({ path: 'study/sector', label: 'Study sector', icon: 'people' });
    return rows;
  },
  tab: { path: 'study', label: 'Study', icon: 'book' },
  render(el, path, ctx) {
    const seg = path[0] || '';
    let cleanup = null;
    const wrap = ctx.h('div', { class: 'st' });
    el.append(wrap);
    if (seg === 'plan') cleanup = planScreen(wrap, ctx);
    else if (seg === 'pace') cleanup = paceScreen(wrap, ctx);
    else if (seg === 'focus') cleanup = focusScreen(wrap, ctx, Number(path[1]));
    else if (seg === 'course') cleanup = courseScreen(wrap, ctx, path[1] || '', path[2] || 'up');
    else if (seg === 'sector') cleanup = sectorScreen(wrap, ctx);
    else cleanup = overviewScreen(wrap, ctx);
    return () => { if (cleanup) cleanup(); ctx.hideTalk(false); document.body.classList.remove('st-focusing'); };
  },
  talk: path => {
    const code = path && path[0] === 'course' ? path[1] : null;
    return { thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ...(code ? { ask: `About ${code}: ` } : {}) };
  },
};

/* ---------- shared bits ---------- */

/** Loads, paints and repaints when the hub says Study, tasks or the calendar changed. */
function live(ctx, box, load, paint, kinds = ['study', 'tasks', 'calendar']) {
  let dead = false, seq = 0;
  const run = async first => {
    const my = ++seq;
    try {
      const data = await load();
      if (dead || my !== seq) return;
      box.replaceChildren();
      paint(data);
    } catch (e) {
      if (dead || my !== seq) return;
      if (first || !box.firstChild) box.replaceChildren(ctx.h('div', { class: 'card st-empty' }, e.status === 404 ? 'That isn’t here.' : `Couldn’t load this: ${e.message || e}`));
    }
  };
  run(true);
  const offs = kinds.map(k => ctx.on(k, () => run(false)));
  return () => { dead = true; offs.forEach(o => o && o()); };
}

const hmm = min => { const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`; };
const est = b => b && b.est_low ? (b.est_low === b.est_high ? `about ${b.est_low} min` : `${b.est_low}–${b.est_high} min`) : `${b.minutes} min`;
const clock = (ctx, iso) => ctx.fmt.time(iso);
const tOf = (ctx, b) => `${clock(ctx, b.start)}–${clock(ctx, b.end)}`;
const dateOfIso = iso => String(iso).slice(0, 10);

function head(ctx, title, sub, right) {
  const { h } = ctx;
  return h('div', { class: 'hdr' }, h('div', null, sub ? h('div', { class: 'hdr-date' }, sub) : null, h('h1', { class: 'large' }, title)), right || null);
}
function back(ctx, label, hash) {
  const { h, ic } = ctx;
  return h('div', { class: 'st-back' }, h('button', { class: 'back', type: 'button', on: { click: () => ctx.back(hash) } }, ic('left', 20, 2), h('span', null, label)));
}
function sec(ctx, title, kids, right) {
  const { h } = ctx;
  return [h('div', { class: 'sec-h st-sech' }, h('b', null, title), right ? h('span', { class: 'r' }, right) : null), h('div', { class: 'st-sec' }, kids)];
}
function empty(ctx, text) { return ctx.h('div', { class: 'card st-empty' }, text); }
function tag(ctx, text, cls = '') { return ctx.h('span', { class: ['st-tag', cls] }, text); }
function listOf(ctx, rows) { return ctx.h('div', { class: 'st-list' }, rows); }
function chev(ctx) { return ctx.ic('right', 16, 2, 'st-chev'); }

function readinessText(r) { return r === null || r === undefined ? 'No quiz answers yet' : `about ${r}% ready`; }

function warnCards(ctx, warnings, unplaced) {
  const { h, ic } = ctx;
  const out = [];
  for (const w of warnings || []) out.push(h('div', { class: 'card st-warn' }, ic('warn', 20), h('div', null, h('b', null, w.kind === 'overflow' ? 'A deadline won’t fit' : 'A heavy week is coming'), h('p', null, w.message))));
  for (const u of unplaced || []) out.push(h('div', { class: 'card st-warn soft' }, ic('ask', 20), h('div', null, h('b', null, u.title), h('p', null, u.message + (u.asked ? ' I asked you about it.' : '')))));
  return out;
}

/* ---------- Overview ---------- */

function overviewScreen(wrap, ctx) {
  const { h, ic } = ctx;
  const box = h('div');
  wrap.append(head(ctx, 'Study', ctx.fmt.long(ctx.fmt.today()), h('div', { class: 'st-hbtns' },
    h('button', { class: 'st-nbtn', type: 'button', 'aria-label': 'Study plan', on: { click: () => ctx.go('#/study/plan') } }, ic('cal', 22)),
    h('button', { class: 'st-nbtn', type: 'button', 'aria-label': 'Study sector', on: { click: () => ctx.go('#/study/sector') } }, ic('people', 22)))), box);
  return live(ctx, box, () => ctx.api(`${API}/overview`), o => {
    const blocks = o.blocks_today || [];
    const g = h('div', { class: 'st-home' });
    const A = h('div'), B = h('div');
    g.append(A, B);
    // Today
    const body = [];
    if (o.running) body.push(h('button', { class: 'st-fbr', type: 'button', on: { click: () => ctx.go(`#/study/focus/${o.running.id}`) } }, ic('clock', 20), h('div', { class: 'st-fbt' }, h('b', null, `Running: ${o.running.title}`), h('p', null, 'Tap to open the timer')), tag(ctx, 'Open', 'acc')));
    if (!blocks.length && !o.running) body.push(empty(ctx, 'No focus blocks today. Add a task with units of work and a due date (say, 40 pages by Friday) and I’ll plan it.'));
    else {
      const tot = blocks.reduce((a, b) => a + b.minutes, 0);
      const card = h('div', { class: 'card st-block' }, h('div', { class: 'st-bh' }, ic('clock', 18), h('span', null, 'Focus blocks today'), h('span', { class: 'st-tm' }, hmm(tot))));
      for (const b of blocks) {
        card.append(h('div', { class: 'st-fbr' }, mono(h, b.course), h('div', { class: 'st-fbt' }, h('b', null, `Lock in: ${b.title}`), h('p', null, `${tOf(ctx, b)} · usually ${est(b)}${b.status === 'done' ? ' · done' : ''}`)),
          b.status === 'done' ? ic('checkc', 22) : h('button', { class: 'btn tint st-sm', type: 'button', on: { click: () => ctx.go(`#/study/focus/${b.id}`) } }, b.status === 'running' ? 'Open' : 'Start')));
      }
      card.append(h('div', { class: 'st-bm' }, ic('cal', 14), 'On your calendar'));
      if ((o.free_today || []).length) card.append(h('div', { class: 'st-bm' }, ic('sun', 14), 'Free ' + o.free_today.map(f => `${clock(ctx, f.start)}–${clock(ctx, f.end)}`).join(', ')));
      body.push(card);
    }
    A.append(...sec(ctx, 'Today', body));
    const warn = warnCards(ctx, o.warnings, o.unplaced);
    if (warn.length) A.append(...sec(ctx, 'Heads up', warn));
    // Recommended today, and why
    const rec = (o.recommended || []).filter(r => r.why);
    if (rec.length) {
      A.append(...sec(ctx, 'Recommended today, and why', [listOf(ctx, rec.map(r => h('button', { class: 'st-row', type: 'button', on: { click: () => ctx.go(`#/study/focus/${r.block_id}`) } },
        mono(h, r.course), h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, r.title), h('span', { class: 'st-s' }, r.why),
          h('span', { class: 'st-ml' }, tag(ctx, `${clock(ctx, r.start)} · ${est(r)}`), ctx.mark('nuc', { verb: 'Balanced' }))), chev(ctx)))),
        h('p', { class: 'foot' }, 'These lines also go in the morning brief.')]));
    }
    // Start something
    const courses = (o.courses || []).filter(c => c.active || c.open_tasks);
    const withNotes = courses.find(c => c.has_notes) || courses[0];
    A.append(...sec(ctx, 'Start something', h('div', { class: 'st-qa' }, [
      ['cards', 'Quiz me', withNotes ? withNotes.code : 'Pick a course first', () => withNotes ? quizSheet(ctx, withNotes.code) : ctx.toast('Open a course first')],
      ['bulb', 'Explain', 'Short answer + a picture', () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ask: 'Explain: ' })],
      ['bubbles', 'Discuss', 'Think it through', () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ask: 'Let’s discuss: ' })],
      ['pencil', 'Review my draft', 'Drop it, then ask', () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ask: 'Review my draft: ' })],
    ].map(([i, t, s, fn]) => h('button', { type: 'button', on: { click: fn } }, ic(i === 'cards' ? 'list' : i === 'bulb' ? 'spark' : i === 'bubbles' ? 'people' : 'pencil', 22), h('b', null, t), h('small', null, s))))));
    // Coming up
    const up = o.coming_up || [];
    const feat = up.find(d => d.is_test);
    const upBody = [];
    if (feat) upBody.push(h('button', { class: 'card st-feat', type: 'button', on: { click: () => ctx.go(`#/study/course/${enc(feat.course)}/prog`) } },
      h('div', { class: 'st-fh' }, h('b', null, feat.title), h('span', { class: 'st-prov' }, `${ctx.fmt.dayLabel(feat.date)} · ${inDays(feat.days_left)}`)),
      h('div', { class: ['st-big', feat.readiness === null && 'none'] }, feat.readiness === null ? 'No quiz answers yet' : `about ${feat.readiness}%`, feat.readiness === null ? null : h('small', null, 'ready')),
      feat.readiness === null ? null : meter(h, feat.readiness),
      h('p', { class: 'st-fine' }, feat.readiness === null ? 'Quiz me on this course to see where you stand.' : 'From your quiz answers, weighted to the course topics.')));
    const rest = up.filter(d => d !== feat).slice(0, 6);
    if (rest.length) upBody.push(listOf(ctx, rest.map(d => h('button', { class: 'st-row', type: 'button', on: { click: () => ctx.go(`#/study/course/${enc(d.course || '')}`) } },
      h('span', { class: 'st-dcol' }, h('small', null, ctx.fmt.wd(d.date)), h('b', null, d.date.slice(8).replace(/^0/, ''))),
      h('span', { class: 'st-tx' }, h('span', { class: 'st-tline' }, h('i', { class: ['st-pd', pri(d.days_left)] }), h('span', { class: 'st-t' }, d.title)),
        h('span', { class: 'st-s' }, `${d.course || ''} · ${inDays(d.days_left)}`), d.provenance ? h('span', { class: 'st-ml' }, h('span', { class: 'st-prov' }, d.provenance)) : null), chev(ctx)))));
    if (!upBody.length) upBody.push(empty(ctx, 'Nothing due in the next two weeks.'));
    B.append(...sec(ctx, 'Coming up', upBody));
    // Courses
    B.append(...sec(ctx, 'Courses', courses.length ? listOf(ctx, courses.map(c => h('button', { class: 'st-row', type: 'button', on: { click: () => ctx.go(`#/study/course/${enc(c.code)}`) } },
      mono(h, c.code), h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, c.name || c.code), h('span', { class: 'st-s' }, courseLine(c))),
      c.readiness !== null ? h('span', { class: 'st-ring', style: { '--p': c.readiness } }) : null, chev(ctx)))) : empty(ctx, 'No courses yet. They appear here once a class feed or imported deadlines name them.')));
    // More
    B.append(...sec(ctx, 'More', listOf(ctx, [
      ['cal', 'Study plan', 'Focus blocks and errands · on your calendar', '#/study/plan'],
      ['clock', 'How long things take you', 'Learned from your focus blocks', '#/study/pace'],
      ['people', 'Study sector', 'The Tutor, the board and the thread', '#/study/sector'],
    ].map(([i, t, s, hash]) => h('button', { class: 'st-row ic', type: 'button', on: { click: () => ctx.go(hash) } }, ic(i, 22), h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, t), h('span', { class: 'st-s' }, s)), chev(ctx))))));
    box.append(g);
  });
}

const pri = n => n <= 1 ? 'urgent' : n <= 7 ? 'soon' : 'later';
const inDays = n => n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
function courseLine(c) {
  if (c.next_deadline) return `${c.next_deadline.title} · ${inDays(c.next_deadline.days_left)}`;
  if (c.open_tasks) return `${c.open_tasks} open task${c.open_tasks === 1 ? '' : 's'}`;
  return c.state || c.term || '';
}

/* ---------- Study plan ---------- */

function planScreen(wrap, ctx) {
  const { h, ic } = ctx;
  const box = h('div');
  wrap.append(back(ctx, 'Study', '#/study'), box);
  return live(ctx, box, () => ctx.api(`${API}/plan?days=14`), p => {
    const days = p.days || [];
    box.append(h('div', { class: 'st-intro' }, h('h1', { class: 'st-title' }, 'Study plan'),
      h('p', { class: 'st-fine' }, 'Work in boxes: focus blocks worked back from your deadlines, sized by ',
        h('button', { class: 'st-link', type: 'button', on: { click: () => ctx.go('#/study/pace') } }, 'how long things take you'),
        ', and spread so no day is too heavy. They go on your calendar.'),
      h('div', { class: 'st-pbtns' },
        h('button', { class: 'btn tint', type: 'button', on: { click: async e => { e.currentTarget.disabled = true; try { await ctx.api(`${API}/plan/run`, { method: 'POST', body: {} }); ctx.toast('Replanned on the ' + ctx.boxName); } catch (er) { ctx.toast(`Couldn’t replan: ${er.message}`); } } } }, ic('reload', 18), 'Replan now'),
        h('button', { class: 'btn gray', type: 'button', on: { click: () => ctx.go('#/study/pace') } }, ic('clock', 18), 'Pace'))));
    const dl = (p.deadlines || []).reduce((m, d) => ((m[d.date] = m[d.date] || []).push(d), m), {});
    const strip = h('div', { class: 'st-strip' }, days.map(d => h('div', { class: ['st-d', d.date === p.today && 'today'] },
      h('span', { class: 'w' }, ctx.fmt.wd(d.date)[0]), h('span', { class: 'n' }, d.date.slice(8).replace(/^0/, '')),
      h('span', { class: 'dots' }, [...d.blocks.map(b => h('i', { class: ['sd', b.status === 'done' && 'done'] })), ...(dl[d.date] || []).slice(0, 2).map(() => ic('flag', 12, 2, 'st-flag'))]))));
    box.append(h('div', { class: 'st-sec' }, strip, h('div', { class: 'st-legend' }, h('span', null, h('i', { class: 'sd' }), 'Focus block'), h('span', null, ic('flag', 12, 2), 'Deadline'))));
    const warn = warnCards(ctx, p.state && p.state.warnings, p.state && p.state.unplaced);
    if (warn.length) box.append(h('div', { class: 'st-sec st-stack' }, warn));
    const errands = p.errands || [];
    const anything = days.some(d => d.blocks.length || (dl[d.date] || []).length) || errands.length;
    if (!anything) box.append(h('div', { class: 'st-sec' }, empty(ctx, 'Nothing planned yet. Tasks with units of work and a due date become focus blocks; tasks with a window (“sometime in the next two weeks”) get a slot where you’ll be home or out, as they need.')));
    for (const d of days) {
      const dls = dl[d.date] || [], er = errands.filter(e => e.date === d.date);
      if (!d.blocks.length && !dls.length && !er.length) continue;
      box.append(h('div', { class: ['st-pday', d.date === p.today && 'today'] }, `${d.date === p.today ? 'Today · ' : ''}${ctx.fmt.wd(d.date)} ${ctx.fmt.short(d.date)}`,
        d.minutes ? h('span', { class: 'st-pload' }, `${hmm(d.minutes)} focus · ${({ light: 'Light', normal: 'Normal', heavy: 'Heavy' })[d.load] || ''}`) : null));
      const rows = [];
      for (const b of d.blocks) rows.push(h('button', { class: ['st-prow', b.status === 'done' && 'done'], type: 'button', on: { click: () => ctx.go(`#/study/focus/${b.id}`) } },
        h('span', { class: 'st-ptime' }, clock(ctx, b.start), h('small', null, `${b.minutes} min`)),
        h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, `Lock in: ${b.title}`), h('span', { class: 'st-s' }, [b.course, b.units ? `${b.units} ${b.unit || 'unit'}${b.units === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')),
          h('span', { class: 'st-ml' }, b.status === 'done' ? tag(ctx, 'Done', 'ok') : tag(ctx, `usually ${est(b)}`), h('span', { class: 'mk' }, ic('cal', 12), 'On your calendar')))));
      for (const e of er) rows.push(h('div', { class: 'st-prow' }, h('span', { class: 'st-ptime' }, clock(ctx, e.start), h('small', null, 'errand')),
        h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, e.title || 'Task'), h('span', { class: 'st-s' }, [e.place ? `Where you’ll be: ${e.place}` : null, e.why].filter(Boolean).join(' · ')), h('span', { class: 'st-ml' }, h('span', { class: 'mk' }, ic('cal', 12), 'On your calendar')))));
      for (const x of dls) rows.push(h('div', { class: 'st-prow due' }, h('span', { class: 'st-ptime' }, ic('flag', 14, 2), 'Due'),
        h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, `${x.course || ''}${x.course ? ' · ' : ''}${x.title}`))));
      box.append(h('div', { class: 'st-sec' }, listOf(ctx, rows)));
    }
    if (p.state) box.append(h('p', { class: 'foot st-foot' }, ctx.mark('nuc', { verb: 'Planned' }), ` Daily cap ${hmm(p.state.cap_min)} (set in Settings).`));
  });
}

/* ---------- Focus ---------- */

function focusScreen(wrap, ctx, id) {
  const { h, ic } = ctx;
  ctx.hideTalk(true);
  document.body.classList.add('st-focusing');
  const box = h('div');
  wrap.append(back(ctx, 'Back', '#/study/plan'), box);
  const key = `study.focus.${id}`;
  let tick = null;
  const st = ctx.store.get(key, null) || {}; // {t0, paused, pausedAt}
  const state = { stage: 'idle', adjust: false, minutes: 0, result: null, block: null };
  const elapsed = () => {
    if (!st || !st.t0) return 0;
    const end = st.pausedAt || Date.now();
    return Math.max(0, end - st.t0 - (st.paused || 0));
  };
  const save = () => ctx.store.set(key, st);
  const paint = () => {
    const b = state.block;
    if (!b) return;
    box.replaceChildren();
    const planned = b.minutes;
    const k = h('div', { class: 'st-fk' }, mono(h, b.course), h('span', null, `Lock in · ${b.course || 'Study'} · ${tOf(ctx, b)}`));
    const parts = [k, h('h1', { class: 'st-ftitle' }, b.title)];
    if (state.stage === 'saved') {
      const r = state.result;
      parts.push(h('div', { class: 'card st-fend' }, h('div', { class: 'st-frow' }, h('span', { class: 'st-ok' }, ic('check', 18, 2.4)), h('b', null, r.learned ? `Saved: ${Math.round(r.minutes)} min` : 'Stopped early, nothing learned')),
        r.learned && r.pace ? h('p', null, `${r.pace.key}: now ${r.pace.label}, based on ${r.pace.n} session${r.pace.n === 1 ? '' : 's'}.`) : h('p', null, 'Blocks under 5 minutes don’t change your pace.'),
        h('p', null, r.last_block_today ? 'That was your last block today. The rest of the evening is yours.' : 'Free until your next block. Go recharge.'),
        r.task_complete ? h('div', { class: 'st-acts' }, h('button', { class: 'btn fill', type: 'button', on: { click: async () => { try { await ctx.api(`/api/tasks/${b.task_id}/done`, { method: 'POST', body: {} }); ctx.toast('Marked done'); } catch (e) { ctx.toast(`Couldn’t: ${e.message}`); } } } }, 'Mark the task done')) : null,
        h('div', { class: 'st-acts' }, h('button', { class: 'btn tint', type: 'button', on: { click: () => ctx.go('#/study/pace') } }, 'How long things take you'), h('button', { class: 'btn gray', type: 'button', on: { click: () => ctx.go('#/study') } }, 'Done')),
        ctx.mark('nuc', { verb: 'Pace learned' })));
    } else if (state.stage === 'end') {
      const m = state.minutes;
      parts.push(h('div', { class: 'card st-fend' }, h('b', null, m < 5 ? `Stopped after ${m} min` : `That took ${m} min, right?`),
        h('p', { class: 'st-fine' }, `Planned ${planned} min · usually ${est(b)}`),
        m < 5 ? h('p', { class: 'st-fine' }, 'Under 5 minutes doesn’t change your pace.') : null,
        state.adjust ? h('div', null, h('div', { class: 'st-stp' }, h('button', { type: 'button', 'aria-label': '5 minutes less', on: { click: () => { state.minutes = Math.max(5, state.minutes - 5); paint(); } } }, '−'), h('b', null, `${m} min`),
          h('button', { type: 'button', 'aria-label': '5 minutes more', on: { click: () => { state.minutes += 5; paint(); } } }, '+')),
          h('div', { class: 'st-acts' }, h('button', { class: 'btn fill', type: 'button', on: { click: () => finish() } }, 'Save')))
          : h('div', { class: 'st-acts' }, h('button', { class: 'btn fill', type: 'button', on: { click: () => finish() } }, m < 5 ? 'Stop' : 'Yes'), m < 5 ? null : h('button', { class: 'btn tint', type: 'button', on: { click: () => { state.adjust = true; paint(); } } }, 'Adjust'))));
    } else if (b.status === 'done') {
      parts.push(h('div', { class: 'card st-fend' }, h('div', { class: 'st-frow' }, h('span', { class: 'st-ok' }, ic('check', 18, 2.4)), h('b', null, `Done: ${Math.round(b.actual_min || 0)} min`)), h('div', { class: 'st-acts' }, h('button', { class: 'btn gray', type: 'button', on: { click: () => ctx.go('#/study/plan') } }, 'Back to the plan'))));
    } else if (st && st.t0) {
      const el = elapsed();
      parts.push(h('div', { class: 'st-fring', id: 'st-fring', style: { '--p': Math.min(100, el / 60000 / planned * 100) } }, h('div', null, h('b', { id: 'st-ftime' }, ctx.fmt.mmss(el / 1000)), h('small', null, `of ${planned} min`))),
        h('div', { class: 'st-fbtns' }, h('button', { class: 'btn tint', type: 'button', on: { click: () => { if (st.pausedAt) { st.paused = (st.paused || 0) + Date.now() - st.pausedAt; st.pausedAt = 0; } else st.pausedAt = Date.now(); save(); paint(); } } }, st.pausedAt ? 'Resume' : 'Pause'),
          h('button', { class: 'btn fill', type: 'button', on: { click: () => { state.minutes = Math.max(1, Math.round(elapsed() / 60000)); state.stage = 'end'; clearInterval(tick); paint(); } } }, 'Done')));
    } else {
      parts.push(h('div', { class: 'st-fring' }, h('div', null, h('b', null, `${planned}:00`), h('small', null, `planned · usually ${est(b)}`))),
        h('div', { class: 'st-fbtns' }, h('button', { class: 'btn fill', type: 'button', on: { click: start } }, 'Start')));
    }
    if (state.stage !== 'saved' && state.stage !== 'end' && b.status !== 'done') parts.push(
      h('button', { class: 'st-ftu', type: 'button', on: { click: () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ask: `About "${b.title}": ` }) } }, h('span', { class: 'av sm mono' }, 'TU'), 'Ask the Tutor'),
      h('p', { class: 'st-fine' }, `Just this one thing until ${clock(ctx, b.end)}.`));
    box.append(h('div', { class: 'st-fcs' }, parts));
    clearInterval(tick);
    if (st && st.t0 && !st.pausedAt && state.stage === 'idle' && b.status !== 'done') tick = setInterval(() => {
      const t = document.getElementById('st-ftime'), r = document.getElementById('st-fring');
      if (!t || !r) return;
      const el = elapsed();
      t.textContent = ctx.fmt.mmss(el / 1000);
      r.style.setProperty('--p', Math.min(100, el / 60000 / planned * 100));
    }, 1000);
  };
  const start = async () => {
    try {
      const r = await ctx.api(`${API}/blocks/${id}/start`, { method: 'POST', body: {} });
      state.block = r.block;
      Object.assign(st, { t0: Date.now(), paused: 0, pausedAt: 0 });
      save();
      paint();
    } catch (e) {
      if (e.status === 409 && e.data && e.data.running) { ctx.toast('Another block is running. Opening it.'); ctx.go(`#/study/focus/${e.data.running}`); }
      else ctx.toast(`Couldn’t start: ${e.message || e}`);
    }
  };
  const finish = async () => {
    try {
      const body = state.minutes >= 5 ? { minutes: state.minutes } : {};
      const r = await ctx.api(`${API}/blocks/${id}/stop`, { method: 'POST', body });
      ctx.store.set(key, null); Object.keys(st).forEach(k => delete st[k]);
      state.result = r; state.stage = 'saved';
      paint();
    } catch (e) { ctx.toast(`Couldn’t save: ${e.message || e}`); }
  };
  ctx.api(`${API}/blocks/${id}`).then(r => {
    state.block = r.block;
    if (r.block.status === 'running' && !st.t0) { Object.assign(st, { t0: r.block.started_at || Date.now(), paused: 0, pausedAt: 0 }); save(); } // started on another device
    paint();
  }).catch(e => box.append(empty(ctx, e.status === 404 ? 'That focus block isn’t on the plan any more.' : `Couldn’t load it: ${e.message}`)));
  return () => clearInterval(tick);
}

/* ---------- How long things take you ---------- */

function paceScreen(wrap, ctx) {
  const { h } = ctx;
  const box = h('div');
  wrap.append(back(ctx, 'Back', '#/study'), box);
  let editing = null;
  const paintFn = data => {
    box.replaceChildren();
    const sessions = data.kinds.reduce((a, k) => a + k.rows.reduce((b, r) => b + r.n, 0), 0);
    box.append(h('div', { class: 'st-intro' }, h('h1', { class: 'st-title' }, 'How long things take you'),
      h('p', { class: 'st-fine' }, `Learned from ${sessions} timed session${sessions === 1 ? '' : 's'}: the timer, and the question at the end of each block. Kept per kind of material, per course, and per book where it knows it. Estimates show a range until it’s sure. Tap a rate to change it.`)));
    for (const k of data.kinds) {
      const rows = k.rows.length ? k.rows.map(r => {
        const id = `${r.course}|${r.kind}|${r.key}`;
        const step = r.rate < 1 ? 0.01 : 0.1;
        const row = h('button', { class: 'st-row', type: 'button', on: { click: () => { editing = editing === id ? null : id; paintFn(data); } } },
          mono(h, r.course), h('span', { class: 'st-tx' }, h('span', { class: 't st-t' }, r.key), h('span', { class: 'st-s' }, r.user_set ? 'You set this · learning resumes after your next block' : `${r.label} · based on ${r.n} session${r.n === 1 ? '' : 's'}`)),
          h('span', { class: 'st-prt' }, h('b', null, String(r.rate)), h('small', null, `min/${k.unit}`)));
        const out = [row];
        if (editing === id) out.push(h('div', { class: 'st-pedit' }, h('div', { class: 'st-stp' },
          h('button', { type: 'button', 'aria-label': 'Less', on: { click: () => setRate(r, Math.max(step, +(r.rate - step).toFixed(2))) } }, '−'), h('b', null, String(r.rate)),
          h('button', { type: 'button', 'aria-label': 'More', on: { click: () => setRate(r, +(r.rate + step).toFixed(2)) } }, '+')),
          r.user_set ? h('button', { class: 'btn gray', type: 'button', on: { click: async () => { await ctx.api(`${API}/pace/reset`, { method: 'POST', body: { course: r.course, kind: r.kind, key: r.key } }); } } }, 'Use what it learned') : null,
          h('button', { class: 'btn tint', type: 'button', on: { click: () => { editing = null; paintFn(data); } } }, 'Done')));
        return out;
      }) : [h('div', { class: 'st-row' }, h('span', { class: 'st-tx' }, h('span', { class: 'st-s' }, 'Nothing timed yet. Plans use the default.')))];
      box.append(...sec(ctx, k.label, listOf(ctx, rows), `Default ${k.default_rate} min a ${k.unit}`));
    }
    box.append(h('p', { class: 'foot st-foot' }, ctx.mark('nuc', { verb: 'Learned' }), ' The planner sizes focus blocks from these, and plans near the slow end until it’s sure.'));
  };
  const setRate = async (r, rate) => { try { await ctx.api(`${API}/pace`, { method: 'PUT', body: { course: r.course, kind: r.kind, key: r.key, rate } }); } catch (e) { ctx.toast(`Couldn’t save: ${e.message}`); } };
  return live(ctx, box, () => ctx.api(`${API}/pace`), paintFn, ['study']);
}

/* ---------- A course ---------- */

function courseScreen(wrap, ctx, rawCode, seg) {
  const { h, ic } = ctx;
  const code = decodeURIComponent(rawCode);
  const box = h('div');
  wrap.append(back(ctx, 'Study', '#/study'), box);
  const SEGS = [['up', 'Upcoming'], ['page', 'Course page'], ['mat', 'Materials'], ['prog', 'Progress']];
  let cur = SEGS.some(s => s[0] === seg) ? seg : 'up';
  let tilesEl = null;
  const stop = live(ctx, box, () => ctx.api(`${API}/courses/${enc(code)}`), c => {
    const note = c.note || {};
    const proto = h('div', { class: 'st-ch' }, mono(h, c.code), h('div', null, h('h1', null, c.name || c.code), h('p', null, [c.code, note.professor && !/^Not (in the files|written)/.test(note.professor) ? note.professor.split('\n')[0] : null].filter(Boolean).join(' · '))));
    box.append(proto);
    tilesEl = h('div', { class: 'st-tiles' });
    box.append(tilesEl);
    ctx.tiles(tilesEl, `course:${c.code}`);
    box.append(h('div', { class: 'st-seg', role: 'tablist' }, SEGS.map(([k, t]) => h('button', { type: 'button', class: k === cur && 'on', role: 'tab', 'aria-selected': k === cur ? 'true' : 'false', on: { click: () => { cur = k; history.replaceState(null, '', `#/study/course/${enc(c.code)}/${k}`); paintInner(); } } }, t))));
    const inner = h('div', { class: 'st-cin' });
    box.append(inner);
    const paintInner = () => {
      box.querySelectorAll('.st-seg button').forEach((b, i) => { const on = SEGS[i][0] === cur; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
      inner.replaceChildren(...courseTab(ctx, c, cur));
    };
    paintInner();
  });
  return () => stop();
}

function courseTab(ctx, c, seg) {
  const { h, ic } = ctx;
  const note = c.note || {};
  if (seg === 'up') {
    const rd = c.readiness_detail || {};
    const out = [];
    const dl = c.deadline_list || [];
    if (!dl.length) out.push(empty(ctx, 'Nothing due in this course in the next four months. It will show up here once it’s on the calendar.'));
    else out.push(listOf(ctx, dl.map(d => h('div', { class: 'st-row top' }, h('span', { class: 'st-dcol' }, h('small', null, ctx.fmt.wd(d.date)), h('b', null, d.date.slice(8).replace(/^0/, ''))),
      h('span', { class: 'st-tx' }, h('span', { class: 'st-tline' }, h('i', { class: ['st-pd', pri(d.days_left)] }), h('span', { class: 'st-t' }, d.title)), h('span', { class: 'st-s' }, `${ctx.fmt.short(d.date)} · ${inDays(d.days_left)}`),
        d.provenance ? h('span', { class: 'st-ml' }, h('span', { class: 'st-prov' }, d.provenance)) : null,
        d.is_test ? h('span', { class: 'st-rd' }, meter(h, rd.pct || 0), h('span', null, readinessText(rd.pct))) : null)))));
    if (c.deadline_footer) out.push(h('p', { class: 'foot' }, ic('cal', 12), ' ', c.deadline_footer, ' ', ctx.mark('nuc', { verb: 'Collected' })));
    if ((c.tasks || []).length) out.push(...sec(ctx, 'Your tasks for this course', listOf(ctx, c.tasks.map(t => h('div', { class: 'st-row' }, h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, t.title), h('span', { class: 'st-s' }, [t.due_date ? `Due ${ctx.fmt.short(t.due_date)}` : null, t.units_total ? `${t.units_done || 0} of ${t.units_total} ${t.unit || 'units'}` : null].filter(Boolean).join(' · '))))))));
    return out;
  }
  if (seg === 'page') {
    if (!note.exists) return [empty(ctx, 'No course page yet. Start one and the ' + ctx.boxName + ' fills in what the calendar knows (class times, deadlines); you or the Tutor add the rest.'),
      h('div', { class: 'd-acts' }, h('button', { class: 'btn fill', type: 'button', on: { click: async ev => {
        ev.currentTarget.disabled = true;
        try { await ctx.api(`${API}/courses/${enc(c.code)}/draft`, { method: 'POST', body: {} }); ctx.toast('Course page started'); }
        catch (e) { ctx.toast(`Couldn’t: ${e.message}`); }
      } } }, ic('doc', 18, 2), 'Start the course page'))];
    const part = (title, text) => [h('div', { class: 'sec-h st-sech' }, h('b', null, title)), text ? h('div', { class: 'card st-prose' }, ...text.split(/\n{2,}/).map(p => h('p', null, p))) : h('div', { class: 'card st-empty' }, 'Nothing yet.')];
    const listPart = (title, items, none) => [h('div', { class: 'sec-h st-sech' }, h('b', null, title)), items.length ? h('div', { class: 'card st-prose' }, h('ul', null, items.map(i => h('li', null, i)))) : h('div', { class: 'card st-empty' }, none)];
    return [note.draft ? h('div', { class: 'card st-draft' }, ic('doc', 18), h('span', null, `A first draft, started by the ${ctx.boxName} from the calendar. Fill it in in the notebook file (courses/${String(c.code).replace(/\s+/g, '-')}.md) or ask the Tutor to.`)) : null,
      ...part('Syllabus summary', note.summary), ...part('Grading', note.grading), ...part('Professor', note.professor),
      ...listPart('What’s been covered', note.covered || [], 'Nothing recorded yet.'), ...listPart('Weak spots', [...new Set([...(note.weak || []), ...((c.readiness_detail && c.readiness_detail.weak) || [])])], 'None yet. Quiz me finds them.')];
  }
  if (seg === 'mat') {
    if (!note.materials || /^_?None listed yet/.test(note.materials)) return [empty(ctx, note.exists ? `No materials listed yet. Add them under “Materials” in the course page (courses/${String(c.code).replace(/\s+/g, '-')}.md).` : 'No materials yet. Start the course page and list them under “Materials”.')];
    return [h('div', { class: 'card st-prose' }, ...note.materials.split(/\n{2,}/).map(p => h('p', null, p))),
      h('p', { class: 'foot' }, ic('eye', 12), ' The Study sector reads your notebook and school folder. It changes nothing unless you ask, and never submits anything.')];
  }
  // progress
  const r = c.readiness_detail || {};
  const out = [];
  const tests = c.tests || [];
  out.push(h('div', { class: 'card st-feat' }, h('div', { class: 'st-fh' }, h('b', null, tests[0] ? tests[0].title : 'Readiness'), tests[0] ? h('span', { class: 'st-prov' }, ctx.fmt.dayLabel(tests[0].date)) : null),
    h('div', { class: ['st-big', (r.pct === null || r.pct === undefined) && 'none'] }, r.pct === null || r.pct === undefined ? 'No quiz answers yet' : `about ${r.pct}%`, r.pct === null || r.pct === undefined ? null : h('small', null, 'ready')),
    r.pct === null || r.pct === undefined ? null : meter(h, r.pct), h('p', { class: 'st-fine' }, r.note || '')));
  const topics = (r.topics || []);
  if (topics.length) out.push(...sec(ctx, 'By topic', listOf(ctx, topics.map(t => h('div', { class: ['st-topic', t.score !== null && t.score < 0.6 && 'weak'] }, h('span', { class: 'n' }, t.topic), meter(h, t.score === null ? 0 : Math.round(t.score * 100)), h('span', { class: 'v' }, t.score === null ? '—' : `${Math.round(t.score * 100)}%`))))));
  out.push(h('div', { class: 'st-acts wide' }, h('button', { class: 'btn fill', type: 'button', on: { click: () => quizSheet(ctx, c.code) } }, ic('list', 18), 'Quiz me'),
    h('button', { class: 'btn tint', type: 'button', on: { click: () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study', ask: `Quiz me on ${c.code} out loud` }) } }, ic('mic', 18), 'Out loud')));
  const rs = c.quiz || [];
  if (rs.length) out.push(...sec(ctx, 'Recent answers', listOf(ctx, rs.map(x => h('div', { class: 'st-row top' }, h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, x.question), h('span', { class: 'st-s' }, `${({ got: 'Got it', almost: 'Almost', not_yet: 'Not yet' })[x.grade]}${x.topic ? ' · ' + x.topic : ''}`), x.feedback ? h('span', { class: 'st-s' }, x.feedback) : null), ctx.mark(x.engine === 'claude' ? 'claude' : 'nuc', { glyphOnly: true }))))));
  return out;
}

/* ---------- Quiz me (through a sheet; the Tutor can do it out loud from the Talk button) ---------- */

function quizSheet(ctx, code) {
  const { h } = ctx;
  const body = h('div', { class: 'st-quiz' });
  let q = null, graded = false, busy = false;
  const ta = h('textarea', { rows: 4, placeholder: 'Your answer', 'aria-label': 'Your answer', maxlength: 1500 });
  const out = h('div', { class: 'st-qout' });
  const sh = ctx.sheet({ title: `Quiz me · ${code}`, body, closeLabel: 'Done', actions: [] });
  const paint = (msg) => {
    body.replaceChildren();
    if (msg) body.append(h('p', { class: 'st-fine' }, msg));
    if (!q) { body.append(h('p', { class: 'st-fine' }, 'Questions come from this course’s page in your notebook. The NUC writes and grades them.'), h('button', { class: 'btn fill', type: 'button', disabled: busy, on: { click: next } }, busy ? 'Thinking…' : 'Ask me one')); return; }
    body.append(h('div', { class: 'st-qq' }, q.question), q.topic ? h('p', { class: 'st-fine' }, `Topic: ${q.topic}`) : null);
    if (!graded) body.append(ta, h('div', { class: 'st-acts' }, h('button', { class: 'btn fill', type: 'button', disabled: busy, on: { click: answer } }, busy ? 'Grading…' : 'Check my answer'), h('button', { class: 'btn gray', type: 'button', on: { click: () => { q = null; paint(); } } }, 'Skip')));
    else body.append(out, h('div', { class: 'st-acts' }, h('button', { class: 'btn fill', type: 'button', on: { click: next } }, 'Next question')));
  };
  const next = async () => {
    busy = true; graded = false; ta.value = ''; paint();
    try { q = await ctx.api(`${API}/quiz/next`, { method: 'POST', body: { course: code } }); busy = false; paint(); }
    catch (e) { busy = false; q = null; paint(e.error === 'no_notes' || e.status === 409 ? 'There are no notes for this course yet. Once the course page has some, I can quiz you.' : e.status === 503 ? 'The local model isn’t available right now.' : `Couldn’t get a question: ${e.message || e}`); }
  };
  const answer = async () => {
    busy = true; paint();
    try {
      const r = await ctx.api(`${API}/quiz/${q.id}/answer`, { method: 'POST', body: { answer: ta.value } });
      busy = false; graded = true;
      out.replaceChildren(h('div', { class: ['st-grade', r.grade] }, ({ got: 'Got it', almost: 'Almost', not_yet: 'Not yet' })[r.grade] || r.grade), h('p', null, r.feedback || ''),
        r.readiness && r.readiness.pct !== null ? h('p', { class: 'st-fine' }, `${readinessText(r.readiness.pct)} for ${code}`) : null, ctx.mark('nuc', { verb: 'Graded' }));
      paint();
    } catch (e) { busy = false; paint(`Couldn’t grade that: ${e.message || e}`); }
  };
  paint();
  return sh;
}

/* ---------- The Study sector ---------- */

function sectorScreen(wrap, ctx) {
  const { h, ic } = ctx;
  const box = h('div');
  wrap.append(back(ctx, 'Study', '#/study'), box);
  const stop = live(ctx, box, async () => {
    const [stats, msgs, plan] = await Promise.all([
      ctx.soft('/api/stats/engines?days=1', null), ctx.soft('/api/threads/study/messages?limit=6', []), ctx.soft(`${API}/`, null)]);
    return { stats, msgs: Array.isArray(msgs) ? msgs : (msgs && msgs.messages) || [], plan };
  }, ({ stats, msgs, plan }) => {
    box.append(h('div', { class: 'st-intro' }, h('h1', { class: 'st-title' }, 'Study sector'), h('p', { class: 'st-fine' }, 'The Tutor, the board between sectors, and the thread.')));
    box.append(...sec(ctx, 'Mission', h('div', { class: 'card st-pad' }, h('p', { class: 'st-mission' }, 'Help you learn, and be your school helper. Teach by default; make docs, slides and edits when you ask.'),
      h('div', { class: 'st-access' },
        h('div', null, ic('eye', 18), h('span', null, 'Reads: your notebook, your school folder, the deadline list. Writes only what you ask for.')),
        h('div', null, ic('x', 18), h('span', null, 'Can’t: read email, touch code, or submit or send anything.')),
        h('div', null, ic('cal', 18), h('span', null, 'Plans study blocks and errands on the app’s calendar.'))))));
    const mine = (stats && stats.sectors && stats.sectors.study) || {};
    const nuc = mine.nuc || 0, cl = mine.claude || 0;
    box.append(...sec(ctx, 'How it runs', h('div', { class: 'card st-lc' },
      h('div', { class: 'st-lcb' }, ctx.mark('nuc', { verb: 'Handled' }), meter(h, nuc + cl ? nuc / (nuc + cl) * 100 : 0), h('b', null, String(nuc))),
      h('div', { class: 'st-lcb' }, ctx.mark('claude', {}), h('span', { class: 'st-meter cl' }, h('i', { style: { width: (nuc + cl ? cl / (nuc + cl) * 100 : 0) + '%' } })), h('b', null, String(cl))),
      h('p', { class: 'st-fine' }, 'On the box: the plan, pace, course page drafts, Quiz me. To Claude: judgment calls, explaining, discussion, drafts, docs and slides.'))));
    box.append(...sec(ctx, 'Team', h('div', { class: 'st-list' }, h('button', { class: 'st-row', type: 'button', on: { click: () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study' }) } },
      h('span', { class: 'av mono' }, 'TU'), h('span', { class: 'st-tx' }, h('span', { class: 'st-t' }, 'Tutor'), h('span', { class: 'st-s' }, msgs.length ? lastText(msgs) : 'Study lead. Say hello.')), chev(ctx)))));
    const thread = h('div', { class: 'st-list' });
    if (msgs.length) for (const m of msgs.slice(-6)) thread.append(h('div', { class: 'st-row top' }, h('span', { class: 'st-tx' }, h('span', { class: 'st-s' }, `${m.role === 'owner' ? ctx.userName || 'You' : m.author || 'Tutor'} · ${ctx.fmt.ago(m.created_at)}`), h('span', { class: 'st-t plain' }, String(m.text || '')))));
    else thread.append(h('div', { class: 'st-row' }, h('span', { class: 'st-s' }, 'No messages with the Tutor yet.')));
    box.append(...sec(ctx, 'Thread', [thread, h('div', { class: 'st-acts wide' }, h('button', { class: 'btn tint', type: 'button', on: { click: () => ctx.talk({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study' }) } }, 'Open the conversation'))]));
    const bd = h('div'); box.append(...sec(ctx, 'Board', bd, 'Between sectors')); ctx.board(bd, 'study');
    const tl = h('div'); box.append(...sec(ctx, 'Tiles', tl)); ctx.tiles(tl, 'sector:study');
    box.append(h('p', { class: 'st-fine st-end' }, 'The name, mission and instructions come from Settings.'));
  }, ['study', 'threads', 'board', 'sectors']);
  return stop;
}
const lastText = msgs => { const m = msgs[msgs.length - 1]; return String((m && m.text) || '').slice(0, 90); };
