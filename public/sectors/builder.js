/* Builder: projects that work like Claude Projects, run on the box. The project page is the
   approved prototype (design/builder/index.html, v7.3): the coordinator's chat on the left, a panel on
   the right with Threads · Context · open artifacts, and on a phone the chat full screen with the panel
   pushed in on top. Data: /api/builder/*, the threads API, Drop, the tile slots. Module contract:
   public/core/README.md. Untrusted text (agent output, file names, project names) only goes in
   through h() as text; artifacts run in a sandboxed frame with no origin and no network. */

import { attachments, canAttach, sendFiles } from '/core/attach.js';
import { imageThumb, sendingCard } from '/core/convo.js';
import { toBottom } from '/core/scroll.js';
import { messageArea, dictateButton } from '/core/composer.js';
import { md } from '/core/md.js';
import { MODE, modeChip, modeOf, modePicker } from '/core/modes.js';

const ST = { working: 'Working', waiting: 'Waiting on you', idle: 'Idle', done: 'Done', paused: 'Paused', stopped: 'Closed' };
const MODEL = { fable: 'Fable 5.2', opus: 'Opus 5.5', sonnet: 'Sonnet 5.5', haiku: 'Haiku 5.5' };
const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const modelLabel = a => (MODEL[a.model] || a.model || '') + (a.effort ? ' ' + EFFORT[a.effort] : '');
/* The model, plus the mode when it isn't the default: for headers and thread rows. */
const sessLabel = a => modelLabel(a) + (modeOf(a) !== 'bypassPermissions' ? ' · ' + MODE[modeOf(a)] : '');
// What each kind of artifact is called, and its icon.
const KIND = { html: ['Page', 'app'], svg: ['SVG', 'diagram'], markdown: ['Document', 'doc'], mermaid: ['Mermaid diagram', 'diagram'], react: ['React component', 'code'], code: ['Code', 'code'], image: ['Image', 'photo'], pdf: ['PDF', 'doc'] };
const kindName = k => (KIND[k] || ['File'])[0];
const MAX_ART_TABS = 3;
const cache = { projects: [], byId: {} };         // the last list, for nav() and talk()
const mem = {};                                   // per project, for this app session: panel, open artifact tabs, versions shown
const initials = a => String(a.coordinator && (!a.name || a.name === 'Coordinator') ? 'CO' : (a.name || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?').toUpperCase();
const sumStatus = p => p.agents.some(a => a.status === 'waiting') ? 'waiting' : p.agents.some(a => a.status === 'working') ? 'working' : 'idle';
const kb = n => n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
/* Claude usage, compact: this thread's context fill, and the plan's 5-hour and weekly limits (as the last
   run reported them, so they can be a little behind). limits = {five_hour:{used 0..1, resetsAt epoch s}, seven_day}. */
const tok = n => n >= 1e6 ? +(n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
function usageBar({ h }, label, frac, tip) {
  const pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
  return h('span', { class: ['bld-use-i', pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : ''], title: tip },
    h('em', null, label), h('i', null, h('u', { style: `width:${pct}%` })), h('b', null, pct + '%'));
}
function usageLine(ctx, a, limits) {
  const { h, fmt } = ctx;
  const items = [], c = a.context;
  if (c && c.window) items.push(usageBar(ctx, 'Ctx', c.tokens / c.window, `Context: ${tok(c.tokens)} of ${tok(c.window)} tokens`));
  else if (c) items.push(h('span', { class: 'bld-use-i', title: 'Context size' }, h('em', null, 'Ctx'), h('b', null, tok(c.tokens))));
  const now = Date.now() / 1000;
  for (const [k, label, long] of [['five_hour', '5h', '5-hour limit'], ['seven_day', 'Wk', 'Weekly limit']]) {
    const l = limits && limits[k];
    if (!l) continue;
    const gone = l.resetsAt && l.resetsAt < now;     // the window has rolled over since the figure was taken
    const when = l.resetsAt ? (gone ? 'has reset' : 'resets ' + new Date(l.resetsAt * 1000).toLocaleString([], { timeZone: fmt.timeZone(), weekday: 'short', hour: 'numeric', minute: '2-digit' })) : '';
    items.push(usageBar(ctx, label, gone ? 0 : l.used, `${long}: ${Math.round(l.used * 100)}% used${when ? ', ' + when : ''}`));
  }
  return items.length ? h('span', { class: 'bld-use' }, items) : null;
}
const nameOf = a => !a ? '' : a.coordinator ? (a.name || 'Coordinator') : a.name;
// Icons the owner may give a thread: must match AGENT_ICONS in src/builder/store.ts (a test checks they exist in core/icons.js).
const AGENT_ICONS = ['folder', 'doc', 'book', 'cube', 'cpu', 'gear', 'spark', 'bars', 'mail', 'cal', 'list', 'camera', 'photo', 'bell', 'pin', 'flag', 'link', 'people', 'cap', 'school', 'search', 'wave', 'mic', 'speaker', 'phone', 'clock', 'sun', 'moon', 'eye', 'pencil'];
const EMOJI_SUGGEST = ['🚀', '🛠️', '🧪', '🎨', '📦', '🐛', '🔍', '📝', '🌱', '⚡', '🧠', '🏠'];
const oneEmoji = t => { const g = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(t.trim())]; return g.length === 1 && /\p{Extended_Pictographic}/u.test(t) ? t.trim() : null; };

function remember(projects) {
  cache.projects = projects;
  cache.byId = Object.fromEntries(projects.map(p => [p.id, p]));
}

/* Glyphs the shared set doesn't have. Trusted, static markup only (as core/icons.js). */
const G = {
  panel: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14.5 4v16"/>',
  side: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9.5 4v16"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  dl: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>',
  app: '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M3 9h18"/>',
  diagram: '<rect x="3" y="4" width="7" height="5" rx="1.5"/><rect x="14" y="15" width="7" height="5" rx="1.5"/><path d="M6.5 9v4.5a2 2 0 0 0 2 2H14"/>',
  code: '<path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4M13.5 5.5l-3 13"/>',
  threads: '<path d="M4 6.5h16M4 12h11M4 17.5h13"/>',
};
const tpl = document.createElement('template');
function gl(name, size = 20, width = 1.8) {
  tpl.innerHTML = `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${G[name] || ''}</svg>`;
  return tpl.content.firstElementChild.cloneNode(true);
}
const kindIcon = (ctx, k, size = 20) => { const n = (KIND[k] || [0, 'doc'])[1]; return G[n] ? gl(n, size) : ctx.ic(n, size, 1.8); };

/* ------------------------------------------------------------------ small pieces */
/** What fills a chip: the thread's icon (a glyph or an emoji), else its initials. */
function iconFace(ctx, a, px = 15) {
  if (a.icon && AGENT_ICONS.includes(a.icon)) return ctx.ic(a.icon, px, 2);
  if (a.icon) return ctx.h('span', { class: 'bld-emo' }, a.icon);
  return initials(a);
}
function chipEl(ctx, a, size = '', dot = true) {
  const { h } = ctx;
  const el = h('span', { class: ['av', size] }, iconFace(ctx, a));
  el.style.background = `var(--agent-${a.hue || 1})`;
  if (dot) el.append(h('i', { class: `sd st-${a.status || 'idle'}` }));
  return el;
}
const stLabel = a => ST[a.status] || a.status;

/** A thread's status as a dot: a spinner while it works, orange when it waits on the owner. */
function stDot(ctx, a) {
  const { h } = ctx;
  if (a.status === 'working') return h('i', { class: 'spin bld-sp' });
  return h('i', { class: `bld-dot st-${a.status || 'idle'}` });
}

function talkTarget(p, a) {
  const co = !a || a.coordinator;
  const name = `${p.name} › ${co ? nameOf(a) || 'Coordinator' : a.name}`;
  const team = p.agents.filter(x => x.status !== 'stopped').map(x => `${x.name} (${stLabel(x)})${x.task ? ': ' + x.task : ''}`).join('; ');
  return {
    thread: co ? `builder:${p.id}` : `builder:${p.id}:${a.id}`, name, chip: a && a.icon && !AGENT_ICONS.includes(a.icon) ? a.icon : initials(a || { coordinator: true }), hue: (a && a.hue) || 1, lead: false, sector: 'builder',
    persona: `You speak for ${co ? 'the coordinator' + (a && a.name && a.name !== 'Coordinator' ? ' (' + a.name + ')' : '') : a.name} of the owner's project "${p.name}" in the Builder sector. The real agent is Claude, running on the box; you answer quickly and can pass real work on by saying what you would hand over.`,
    context: () => `Project ${p.name}. Threads: ${team}.${p.description ? ' ' + p.description : ''}`,
  };
}

/* Markdown (agents' replies and Markdown artifacts): core/md.js. */

/* ------------------------------------------------------------------ the model and effort picker */
function modelPicker(ctx, cur, pick) {
  const { h, ic } = ctx;
  const row = (label, on, run, sub) => h('button', { type: 'button', class: ['bld-mrow', on && 'on'], role: 'menuitemradio', 'aria-checked': String(!!on), on: { click: run } },
    h('span', null, label, sub ? h('small', null, sub) : null), on ? ic('check', 16, 2.4) : null);
  return h('div', { class: 'bld-mpick', role: 'menu' },
    h('div', { class: 'bld-mh' }, 'Model'),
    Object.entries(MODEL).map(([k, label]) => row(label, cur.model === k, () => pick({ model: k, effort: cur.effort ?? null }))),
    h('div', { class: 'bld-mh' }, 'Effort'),
    h('div', { class: 'bld-effs' }, [[null, 'Default'], ...Object.entries(EFFORT)].map(([k, label]) =>
      h('button', { type: 'button', class: ['bld-eff', (cur.effort ?? null) === k && 'on'], on: { click: () => pick({ model: cur.model, effort: k }) } }, label))),
    h('div', { class: 'bld-mfine' }, 'From this thread’s next turn. The others keep their own.'));
}

/* ------------------------------------------------------------------ the message bar */
/* One composer for the coordinator, a thread and a new thread, like the Claude app's: the growing
   text box and the dictation mic from core/composer.js, + (or paste, or drop) for files through
   core/attach.js, the wave for live voice, the model and effort, Send. Enter sends with a keyboard;
   on a phone Return is a new line and Send sends. */
function composer(ctx, o) {
  const { h, ic } = ctx;
  const ta = messageArea({ placeholder: o.placeholder, label: o.placeholder, onEnter: () => submit(), onInput: () => upd(), draftKey: o.draftKey });
  const dict = dictateButton({ area: ta, toast: ctx.toast });
  const sendB = h('button', { type: 'submit', class: 'bld-send', 'aria-label': 'Send', disabled: true }, ic('up', 30, 1.8));
  const spin = h('span', { class: 'bld-cspin', hidden: true, title: 'Working' }, h('i', { class: 'spin' }));
  const plus = h('button', { type: 'button', class: 'bld-cb', 'aria-label': 'Add photos or files', hidden: true, on: { click: () => att.pick() } }, ic('plus', 22, 2));
  canAttach().then(ok => { plus.hidden = !ok; });
  const live = o.live ? h('button', { type: 'button', class: 'bld-cb voice-only', 'aria-label': 'Talk hands-free', on: { click: () => { dict.cancel(); o.live(); } } }, ic('wave', 21, 2)) : null;
  const modelB = o.model ? h('button', { type: 'button', class: 'bld-model', 'aria-haspopup': 'menu', on: { click: e => { e.stopPropagation(); togglePop('model'); } } }) : null;
  const modeB = o.model ? modeChip(() => togglePop('mode')) : null;
  const pop = h('div', { class: 'bld-pop', hidden: true });
  const box = h('div', { class: 'bld-box' }, ta, h('div', { class: 'bld-crow' }, plus, h('span', { class: 'bld-grow' }), modeB, modelB, spin, dict, live, sendB));
  const form = h('form', { class: 'bld-cmp', on: { submit: e => { e.preventDefault(); submit(); } } }, box, pop);
  const att = attachments({ field: ta, form, toast: ctx.toast, onChange: upd });
  box.prepend(att.tray);
  function upd() { sendB.disabled = !ta.value.trim() && !(att && att.count); }
  async function submit() {
    const text = ta.value.trim();
    const files = att.take();
    if (!text && !files.length) return;
    ta.set(''); ta.resetDictation && ta.resetDictation();
    const ok = await o.onSend(text, files);
    if (ok === false && text && !ta.value) ta.set(text);
  }
  // The model popover, and the permission mode's.
  let offDoc = null, popFor = null;
  function closePop() { pop.hidden = true; popFor = null; if (offDoc) { offDoc(); offDoc = null; } }
  function togglePop(which) {
    if (!pop.hidden && popFor === which) return closePop();
    closePop();
    const cur = o.model();
    if (!cur) return;
    const pick = async v => { closePop(); await o.setModel(v); paintModel(); };
    pop.replaceChildren(which === 'mode' ? modePicker(cur, pick, { note: 'From this thread’s next turn. When a mode asks, an Allow card comes here and to your phone.' }) : modelPicker(ctx, cur, pick));
    pop.hidden = false; popFor = which;
    const away = e => { if (!pop.contains(e.target) && !modelB.contains(e.target) && !modeB.contains(e.target)) closePop(); };
    const esc = e => { if (e.key === 'Escape') closePop(); };
    document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', esc);
    offDoc = () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc); };
  }
  function paintModel() {
    if (!modelB) return;
    const cur = o.model();
    modelB.replaceChildren(h('span', { class: 'bld-mlab' }, cur ? modelLabel(cur) : ''), ic('down', 12, 2.4)); modelB.hidden = !cur;
    modeB.paint(cur);
  }
  paintModel();
  return {
    el: form, ta, paintModel,
    working(on) { spin.hidden = !on; },
    placeholder(t) { ta.placeholder = t; ta.setAttribute('aria-label', t); },
    disable(on, why) { ta.disabled = !!on; if (why) ta.placeholder = why; },
    focus() { ta.focus(); },
    destroy() { closePop(); dict.cancel(); },
  };
}

/* ------------------------------------------------------------------ a conversation (the coordinator, or one thread) */
function chatView(ctx, pid, agentId, P, hooks) {
  const { h, ic, api, fmt } = ctx;
  const co = agentId === 'coordinator';
  const msgs = h('div', { class: 'bld-msgs' });
  const list = h('div', { class: 'bld-list' }, msgs);
  const agentOf = () => P().agents.find(a => a.id === agentId) || null;
  const tid = co ? `builder:${pid}` : `builder:${pid}:${agentId}`;
  const cmp = composer(ctx, {
    placeholder: co ? 'Plan the next step, or hand off a job…' : 'Steer this thread…',
    draftKey: tid,
    live: () => ctx.talk(talkTarget(P(), agentOf()), { voice: true }),
    model: () => agentOf(),
    setModel: v => hooks.setModel(agentId, v),
    onSend: send,
  });
  const el = h('div', { class: 'bld-chat' }, list, cmp.el);
  let data = { messages: [], agent: null }, alive = true, lastRead = 0, sig = '', opened = false, stick = false;
  const open = new Set();          // reports and relays the owner unfolded
  const url = () => `/api/builder/projects/${encodeURIComponent(pid)}/thread?agent=${encodeURIComponent(agentId)}&limit=100`;

  async function load() {
    try { data = await api(url()); } catch (e) { if (!data.messages.length) msgs.replaceChildren(h('div', { class: 'tsep' }, 'Couldn’t load this conversation.')); return; }
    if (!alive) return;
    paint();
    const last = Math.max(0, ...data.messages.map(m => m.id));
    if (last > lastRead) { lastRead = last; ctx.soft(`/api/threads/${encodeURIComponent(tid)}/read`, null, { method: 'POST', body: {} }); }
  }

  async function send(text, files) {
    stick = true;
    if (files.length) {
      // Files first, so the message that wakes the agent finds them already in its thread.
      for (const f of files) msgs.append(sendingCard(f));
      toBottom(list);
      const r = await sendFiles(files, { kind: 'builder', id: tid }, { thread: tid, wake: !text });
      if (!r.ok) ctx.toast(`${r.failed} file${r.failed > 1 ? 's' : ''} didn’t send. Retry from Drop.`);
      if (!text) { load(); return true; }
    }
    msgs.append(h('div', { class: 'bld-me' }, h('div', { class: 'bub' }, text)));
    toBottom(list);
    try { await api(`/api/builder/projects/${encodeURIComponent(pid)}/message`, { method: 'POST', body: { agent: agentId, text, via: 'typed' } }); }
    catch (e) { ctx.toast(`Couldn’t send: ${e.error || e.message}`); load(); return false; }
    load();
    return true;
  }
  async function post(path, body, failText) {
    try { await api(path, { method: 'POST', body }); } catch (e) { ctx.toast(`${failText}: ${e.error || e.message}`); }
    load();
  }

  const byId = id => P().agents.find(a => a.id === id) || null;
  const toggle = key => { open.has(key) ? open.delete(key) : open.add(key); paint(true); };

  /* An Allow card: the session's mode asked before an action (or, in plan mode, before building). */
  function permission(m) {
    const meta = m.meta || {}, pm = meta.permission || {}, answered = !!meta.answered, plan = pm.tool === 'ExitPlanMode';
    const act = (label, body, kind) => h('button', { class: ['btn', kind], type: 'button', on: { click: () => post(`/api/builder/permissions/${m.id}`, body, 'Couldn’t send that') } }, label);
    return h('div', { class: ['bld-ask', 'bld-perm', answered && 'done'] },
      h('div', { class: 'bld-ask-k' }, ic('ask', 14, 2), answered ? 'Answered' : 'Waiting on you'),
      h('div', { class: 'bld-ask-q' }, m.text),
      pm.detail ? (plan ? h('div', { class: 'bld-perm-plan' }, md(h, pm.detail)) : h('pre', { class: 'bld-perm-d' }, pm.detail)) : null,
      answered
        ? h('div', { class: 'bld-ok' }, ic('check', 14, 2.4), meta.said || meta.answer ? 'You said: ' + (meta.said || meta.answer) : 'You replied')
        : plan
          ? h('div', { class: 'bld-pbtns bld-perm-b' }, act('Build', { decision: 'once', mode: 'bypassPermissions' }, 'fill'), act('Build, accepting edits only', { decision: 'once', mode: 'acceptEdits' }, 'gray'), act('Keep planning', { decision: 'deny' }, 'gray'))
          : h('div', { class: 'bld-pbtns bld-perm-b' }, act('Allow once', { decision: 'once' }, 'fill'), act(pm.always || 'Allow all in this thread', { decision: 'always' }, 'gray'), act('Don’t allow', { decision: 'deny' }, 'gray')),
      answered ? null : h('div', { class: 'bld-ask-s' }, plan ? 'Build switches this thread to the mode you pick. Or reply below with changes.' : 'Or reply below to say what to do instead.'));
  }
  function question(m) {
    const meta = m.meta || {}, answered = !!meta.answered;
    if (meta.permission) return permission(m);
    return h('div', { class: ['bld-ask', answered && 'done'] },
      h('div', { class: 'bld-ask-k' }, ic('ask', 14, 2), answered ? 'Answered' : 'Waiting on you'),
      h('div', { class: 'bld-ask-q' }, m.text),
      meta.detail ? h('div', { class: 'bld-ask-s' }, meta.detail) : null,
      answered
        ? h('div', { class: 'bld-ok' }, ic('check', 14, 2.4), meta.answer ? 'You said: ' + meta.answer : 'You replied')
        : (meta.options && meta.options.length
          ? h('div', { class: 'bld-opts' }, meta.options.map(o => h('button', { class: 'bld-opt', type: 'button', on: { click: () => post(`/api/builder/questions/${m.id}/answer`, { text: o }, 'Couldn’t send that') } }, o)))
          : h('div', { class: 'bld-ask-s' }, 'Answer below.')));
  }
  function proposal(m) {
    const meta = m.meta || {}, state = meta.state || 'pending';
    const act = (verb, label, kind) => h('button', { class: ['btn', kind], type: 'button', on: { click: () => post(`/api/builder/proposals/${m.id}/${verb}`, {}, 'Couldn’t do that') } }, label);
    const merge = meta.type === 'merge';
    return h('div', { class: 'bld-ask bld-prop' },
      h('div', { class: 'bld-ask-q' }, m.text),
      h('div', { class: 'bld-ask-s' }, merge ? (meta.summary || 'The hub merges it, runs the tests, then restarts only if they pass.') : (meta.helpers || []).map(x => x.name).join(', ')),
      state === 'pending' ? h('div', { class: 'bld-pbtns' }, act('decline', 'Not now', 'gray'), act('approve', merge ? 'Merge and restart' : 'Approve', 'fill'))
        : state === 'merging' ? h('div', { class: 'bld-prog' }, h('i', { class: 'spin' }), 'Merging and running the tests…')
        : state === 'merged' ? h('div', { class: 'bld-ok' }, ic('check', 14, 2.4), meta.detail || 'Merged. The hub is restarting.')
        : state === 'approved' ? h('div', { class: 'bld-ok' }, ic('check', 14, 2.4), 'Approved.')
        : state === 'failed' ? h('div', { class: 'bld-fail' }, ic('warn', 14, 2), meta.detail || 'It didn’t go through.')
        : h('div', { class: 'bld-ask-s' }, 'You said not now.'));
  }
  function todosCard(todos, live) {
    const done = todos.filter(t => t.status === 'completed').length;
    return h('div', { class: ['bld-todo', live && 'live'] },
      h('div', { class: 'bld-todo-h' }, `${done} of ${todos.length} done`),
      todos.map(t => h('div', { class: ['bld-todo-r', t.status] },
        t.status === 'completed' ? h('span', { class: 'bld-tick' }, ic('check', 11, 3)) : t.status === 'in_progress' ? h('i', { class: 'spin bld-tsp' }) : h('span', { class: 'bld-tick' }),
        h('span', null, t.text))));
  }
  function artCard(a) {
    const x = hooks.arts()[a.id];
    const n = x ? x.versions.length : a.v;
    return h('button', { type: 'button', class: 'bld-art', on: { click: () => hooks.openArt(a.id) } },
      h('span', { class: 'bld-art-ic' }, kindIcon(ctx, a.kind, 20)),
      h('span', { class: 'bld-art-t' }, h('b', null, x ? x.title : a.title),
        h('small', null, [kindName(a.kind), a.made_by ? 'by a subagent' : null, a.path].filter(Boolean).join(' · '))),
      n > 1 ? h('span', { class: 'bld-vb' }, 'v' + n) : null, ic('right', 15, 2.2));
  }
  function fileChip(m) {
    const meta = m.meta || {};
    const thumb = imageThumb(meta, m.text);
    if (thumb) return thumb;
    return h('a', { class: 'bld-file', href: meta.url || '#', target: '_blank', rel: 'noopener' },
      h('span', { class: 'bld-fic' }, ic('doc', 18, 1.8)),
      h('span', { class: 'bld-ft' }, h('b', null, meta.name || m.text), h('small', null, [meta.size ? kb(meta.size) : null, 'in the project’s drop folder'].filter(Boolean).join(' · ')),
        m.text && meta.name && m.text !== meta.name ? h('span', { class: 'bld-fnote' }, m.text) : null));   // the note sent with it (the agent gets it too)
  }

  function paint(force) {
    const ag = data.agent;
    const s = JSON.stringify([data.messages.map(m => [m.id, m.meta]), ag && [ag.status, ag.activity, ag.todos, ag.name], Object.keys(hooks.arts()).length, P().agents.map(a => [a.id, a.status, a.name])]);
    cmp.working(!!ag && ag.status === 'working');
    if (ag && !co) cmp.disable(ag.status === 'stopped', ag.status === 'stopped' ? 'This thread is closed. Reopen it from Threads.' : 'Steer this thread…');
    if (!force && s === sig) return;
    sig = s;
    const near = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    const kids = [];
    let lastAt = 0;
    for (const m of data.messages) {
      const meta = m.meta || {};
      if (meta.deliver) continue;                                   // notes for the agent, not for the owner
      if (m.created_at - lastAt > 30 * 60_000) kids.push(h('div', { class: 'tsep' }, fmt.dayLabel(fmt.dateOf(m.created_at)) + ' ' + fmt.time(m.created_at)));
      lastAt = m.created_at;
      if (meta.opened) {                                            // "╰ thread" under the message that opened it
        const a = byId(meta.opened) || { id: meta.opened, name: m.text.replace(/^(You )?[Oo]pened /, ''), status: 'stopped' };
        kids.push(h('button', { type: 'button', class: 'bld-mk', on: { click: () => hooks.openThread(a.id) } },
          h('span', { class: 'bld-mk-l' }, '╰'), stDot(ctx, a), h('span', { class: 'bld-mk-t' }, a.name),
          meta.by === 'owner' ? h('small', null, 'You opened this thread') : a.status === 'waiting' ? h('small', { class: 'wait' }, 'Waiting on you') : null,
          h('span', { class: 'bld-mk-x' }, ic('more', 16, 2))));
        continue;
      }
      if (meta.compacted) { kids.push(h('div', { class: 'bld-cmpd' }, h('span', null, `Compacted ${fmt.dayLabel(fmt.dateOf(m.created_at))} · older messages summarized`))); continue; }
      if (meta.artifact_update) {
        const u = meta.artifact_update;
        kids.push(h('button', { type: 'button', class: 'bld-upd', on: { click: () => hooks.openArt(u.id, u.v) } },
          kindIcon(ctx, u.kind, 15), h('span', null, `Updated ${(hooks.arts()[u.id] || u).title} to v${u.v}`), u.note ? h('small', null, u.note) : null, ic('right', 13, 2.2)));
        continue;
      }
      if (m.role === 'system' || m.kind === 'status') { kids.push(h('div', { class: 'tsep bld-sys' }, m.text)); continue; }
      if (m.role === 'owner') {
        kids.push(h('div', { class: 'bld-me' }, m.kind === 'file' ? fileChip(m)
          : h('div', { class: 'bub' }, m.via === 'voice' ? h('span', { class: 'vv' }, ic('mic', 14, 2)) : null, m.text)));
        continue;
      }
      if (meta.relay) {
        const from = meta.relay.from === 'coordinator' ? 'the coordinator' : nameOf(byId(meta.relay.from)) || meta.relay.from;
        if (co) {                                                   // a thread reporting back: "╭ thread", tap for the report
          const k = 'r' + m.id, a = byId(meta.relay.from);
          kids.push(h('div', { class: 'bld-rep' },
            h('button', { type: 'button', class: 'bld-mk from', 'aria-expanded': String(open.has(k)), on: { click: () => toggle(k) } },
              h('span', { class: 'bld-mk-l' }, '╭'), h('span', { class: 'bld-mk-t' }, from), h('small', null, 'reported'), ic(open.has(k) ? 'down' : 'right', 13, 2.4)),
            open.has(k) ? h('div', { class: 'bld-rep-b' }, md(h, m.text), a ? h('button', { type: 'button', class: 'bld-link2', on: { click: () => hooks.openThread(a.id) } }, 'Open the thread ›') : null) : null));
        } else {
          kids.push(h('div', { class: 'bld-relay' }, h('div', { class: 'bld-from' }, `From ${from}`), h('div', { class: 'bld-rel-b' }, md(h, m.text))));
        }
        continue;
      }
      if (m.kind === 'question') { kids.push(question(m)); continue; }
      if (m.kind === 'proposal') { kids.push(proposal(m)); continue; }
      if (m.kind === 'file') { kids.push(meta.artifact ? artCard(meta.artifact) : h('div', { class: 'bld-cl' }, fileChip(m))); continue; }
      kids.push(h('div', { class: 'bld-cl' }, md(h, m.text), meta.todos && meta.todos.length ? todosCard(meta.todos) : null));
    }
    if (ag && ag.status === 'working') {
      kids.push(h('div', { class: 'bld-work' }, h('i', { class: 'spin' }), h('span', null, ag.activity && ag.activity !== 'Starting' ? ag.activity : 'Working…')));
      if (ag.todos && ag.todos.length) kids.push(todosCard(ag.todos, true));
    }
    if (!kids.length) kids.push(h('div', { class: 'bld-empty' }, co ? 'Tell the coordinator what you want to make. It plans with you, hands the work to threads and tells you what they report, so it’s always free to talk.' : `Tell ${ag ? ag.name : 'this thread'} what to do.`));
    msgs.replaceChildren(...kids);
    if (!opened || near || stick) { toBottom(list); stick = false; opened = true; }
  }

  load();
  const offT = ctx.on('threads', d => { if (!d || !d.id || String(d.id) === tid) load(); });
  const offB = ctx.on('builder', () => load());
  return {
    el, cmp,
    reload: load,
    repaint: () => paint(true),
    paintModel: () => cmp.paintModel(),
    shown() { toBottom(list); },
    destroy() { alive = false; cmp.destroy(); offT(); offB(); },
  };
}

/* ------------------------------------------------------------------ the project page */
function projectPage(el, ctx, id, routeAgent) {
  const { h, ic, api, fmt } = ctx;
  ctx.hideTalk(true);
  const q = ctx.route.query;
  const S = mem[id] || (mem[id] = { panel: null, arts: [], ver: {}, showClosed: false });
  let proj = cache.byId[id] || null, arts = {}, alive = true;
  let view = routeAgent && routeAgent !== 'coordinator' ? 'thread' : q.get('tab') === 'context' ? 'context' : q.get('art') ? 'art' : 'threads';
  let wantMenu = q.get('menu') === '1';   // the sidebar's ⋯ lands here with the project's menu open
  let thId = view === 'thread' ? routeAgent : null;
  let artId = q.get('art') ? Number(q.get('art')) : null;
  if (artId && !S.arts.includes(artId)) S.arts.push(artId);
  const phoneMq = matchMedia('(max-width: 699px)');
  let phone = phoneMq.matches;
  // Phone: the panel's screens push on top of the chat; ‹ pops back.
  let stack = phone && view !== 'threads' ? [view] : [];
  const chats = new Map();         // agent id -> chatView (kept while the page is open)
  let co = null, ctxCleanup = null, layout = null;
  const root = h('div', { class: 'bld-proj' });
  el.append(root);
  const P = () => proj;
  const agent = aid => proj && proj.agents.find(a => a.id === aid);

  const hooks = {
    arts: () => arts,
    openThread: aid => openThread(aid),
    openArt: (aid, v) => openArt(aid, v),
    setModel: async (aid, v) => {
      try { await api(`/api/builder/projects/${encodeURIComponent(id)}/agents/${encodeURIComponent(aid)}`, { method: 'PATCH', body: v }); const a = agent(aid); if (a) Object.assign(a, v); }
      catch (e) { ctx.toast(`Couldn’t change it: ${e.error || e.message}`); }
      reload();
    },
  };
  const chatFor = aid => { if (!chats.has(aid)) chats.set(aid, chatView(ctx, id, aid, P, hooks)); return chats.get(aid); };

  async function reload() {
    try { proj = await api(`/api/builder/projects/${encodeURIComponent(id)}`); } catch (e) {
      if (!alive) return;
      if (!proj) root.replaceChildren(h('div', { class: 'card stub' }, ic('warn', 28), h('b', null, 'That project isn’t here'), h('button', { class: 'btn gray', type: 'button', on: { click: () => ctx.go('#/builder') } }, 'Back to Projects')));
      return;
    }
    if (!alive) return;
    cache.byId[id] = proj;
    paint();
    if (wantMenu) { wantMenu = false; history.replaceState(history.state, '', `#/builder/${encodeURIComponent(id)}`); projectMenu(); }
  }
  async function loadArts() {
    const r = await ctx.soft(`/api/builder/projects/${encodeURIComponent(id)}/artifacts`, { artifacts: [] });
    if (!alive) return;
    const before = JSON.stringify(Object.values(arts).map(x => [x.id, x.versions.length, x.title]));
    arts = Object.fromEntries((r.artifacts || []).map(x => [x.id, x]));
    if (JSON.stringify(Object.values(arts).map(x => [x.id, x.versions.length, x.title])) === before) return;
    for (const c of chats.values()) c.repaint();
    if (co) co.repaint();
    if (proj) { paintStrip(); if (!phone && view === 'art') paintPanel(); if (phone && stack[stack.length - 1] === 'art') paintPush(); }
  }

  /* ---- route: the open thread, Context or artifact stay in the URL, so a notification lands on them */
  function setRoute() {
    const hash = `#/builder/${encodeURIComponent(id)}` + (view === 'thread' && thId ? '/' + encodeURIComponent(thId) : '') +
      (view === 'context' ? '?tab=context' : view === 'art' && artId ? `?art=${artId}` : '');
    if (location.hash !== hash) history.replaceState(history.state, '', hash);
  }

  /* ---- navigation inside the page */
  function show(v, extra = {}) {
    if (extra.thread !== undefined) thId = extra.thread;
    if (extra.art !== undefined) artId = extra.art;
    view = v;
    if (phone) { if (v !== 'threads' || extra.push) stack.push(v); paintPush(true); }
    else { if (S.panel === 'shut') S.panel = 'open'; paintFrame(); }
    setRoute();
  }
  function openThread(aid) {
    if (!aid || aid === 'coordinator') return;
    if (phone && stack[stack.length - 1] === 'thread' && thId === aid) return;
    show('thread', { thread: aid });
  }
  function openArt(aid, v) {
    // An older version stays put; the newest one (or none named) follows new versions as they come.
    if (v && !(arts[aid] && v >= arts[aid].versions.length)) S.ver[aid] = v; else delete S.ver[aid];
    if (!phone) { S.arts = [...S.arts.filter(x => x !== aid), aid].slice(-MAX_ART_TABS); }
    show('art', { art: aid });
  }
  function closeArt(aid) {
    S.arts = S.arts.filter(x => x !== aid);
    if (view === 'art' && artId === aid) { view = thId ? 'thread' : 'threads'; artId = null; }
    paintStrip(); paintPanel(); setRoute();
  }
  function back() {
    stack.pop();
    view = stack[stack.length - 1] || 'threads';
    paintPush(); setRoute();
  }

  /* ---- the project menu (⋯ / the name) */
  function projectMenu() {
    const coAgent = agent('coordinator');
    ctx.actionSheet(proj.name, [
      { label: 'Rename project', run: () => renameProject() },
      { label: coAgent && coAgent.name !== 'Coordinator' ? `Rename ${coAgent.name}` : 'Rename coordinator', run: () => rename(coAgent) },
      { label: 'Coordinator icon', run: () => pickIcon(coAgent) },
      { label: 'Project context', run: () => show('context') },
      { label: 'New thread', run: () => show('new', { push: true }) },
      coAgent && coAgent.status === 'paused' ? { label: 'Resume the whole team', run: () => setStatus('coordinator', 'idle') } : { label: 'Pause the whole team', run: () => setStatus('coordinator', 'paused') },
      ...(proj.kind === 'self-app' ? [{ label: 'This app’s own project can’t be archived', disabled: true, run: () => {} }] : [{ label: 'Archive project', danger: true, run: () => ctx.actionSheet(`Archive ${proj.name}?`, [{ label: 'Archive', danger: true, run: archive }]) }]),
    ]);
  }
  async function archive() {
    try { await api(`/api/builder/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: 'archived' } }); ctx.refreshNav('builder'); ctx.go('#/builder'); }
    catch (e) { ctx.toast(`Couldn’t archive: ${e.error || e.message}`); }
  }
  async function setStatus(aid, status) {
    try { await api(`/api/builder/projects/${encodeURIComponent(id)}/agents/${encodeURIComponent(aid)}`, { method: 'PATCH', body: { status } }); }
    catch (e) { ctx.toast(e.error === 'team_full' ? 'This project already has the most open threads. Close one first.' : `Couldn’t change it: ${e.error || e.message}`); }
    reload();
  }
  function threadMenu(a) {
    ctx.actionSheet(a.name, [
      { label: 'Open', run: () => openThread(a.id) },
      { label: 'Rename', run: () => rename(a) },
      { label: 'Icon', run: () => pickIcon(a) },
      { label: 'Model and effort', run: () => pickModel(a) },
      { label: `Permissions: ${MODE[modeOf(a)]}`, run: () => pickModel(a, 'mode') },
      ...(a.status === 'stopped' ? [{ label: 'Reopen', run: () => setStatus(a.id, 'idle') }]
        : [a.status === 'paused' ? { label: 'Resume', run: () => setStatus(a.id, 'idle') } : { label: 'Pause', run: () => setStatus(a.id, 'paused') },
          { label: 'Close thread', danger: true, run: () => setStatus(a.id, 'stopped') }]),
    ]);
  }
  const agentUrl = a => `/api/builder/projects/${encodeURIComponent(id)}/agents/${encodeURIComponent(a.id)}`;
  function renameProject() {
    const input = h('input', { class: 'bld-in', value: proj.name, maxlength: 60, 'aria-label': 'Project name' });
    ctx.sheet({ title: 'Rename project', body: h('div', { class: 'bld-form' }, input), actions: [{ label: 'Save', kind: 'fill', keep: true, run: async close => {
      const name = input.value.trim(); if (!name) return false;
      try { await api(`/api/builder/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }); close(); ctx.refreshNav('builder'); reload(); }
      catch (e) { ctx.toast(`Couldn’t rename it: ${e.error || e.message}`); }
    } }] });
    setTimeout(() => input.select(), 50);
  }
  function rename(a) {
    const co = a.coordinator, what = co ? 'coordinator' : 'thread';
    const input = h('input', { class: 'bld-in', value: a.name, maxlength: 60, 'aria-label': `${co ? 'Coordinator' : 'Thread'} name`, placeholder: co ? 'Coordinator' : '' });
    const actions = [{ label: 'Save', kind: 'fill', keep: true, run: async close => {
      const name = input.value.trim(); if (!name && !co) return false;
      try { await api(agentUrl(a), { method: 'PATCH', body: { name } }); close(); ctx.refreshNav('builder'); reload(); }
      catch (e) { ctx.toast(`Couldn’t rename it: ${e.error || e.message}`); }
    } }];
    ctx.sheet({ title: `Rename ${what}`, body: h('div', { class: 'bld-form' }, input, co ? h('div', { class: 'bld-fine', style: { padding: '0 2px' } }, 'Leave it empty to go back to “Coordinator”. Agents still reach it as “coordinator”.') : null), actions });
    setTimeout(() => input.select(), 50);
  }
  function pickIcon(a) {
    let s = null;
    const set = async v => {
      try { await api(agentUrl(a), { method: 'PATCH', body: { icon: v } }); a.icon = v; s && s.close && s.close(); reload(); }
      catch (e) { ctx.toast(`Couldn’t set the icon: ${e.error || e.message}`); }
    };
    const cell = (kids, v, label) => h('button', { type: 'button', class: ['bld-ipick', a.icon === v && 'on'], 'aria-label': label, on: { click: () => set(v) } }, kids);
    const emo = h('input', { class: 'bld-in', placeholder: 'Or type one emoji', maxlength: 16, 'aria-label': 'Emoji' });
    const body = h('div', { class: 'bld-form' },
      h('div', { class: 'bld-igrid' }, cell(initials(a), null, 'Initials (no icon)'), AGENT_ICONS.map(n => cell(ic(n, 22, 1.8), n, n))),
      h('div', { class: 'bld-igrid' }, EMOJI_SUGGEST.map(e => cell(h('span', { class: 'bld-emo' }, e), e, e))),
      emo);
    s = ctx.sheet({ title: `Icon for ${nameOf(a)}`, body, actions: [{ label: 'Use emoji', kind: 'fill', keep: true, run: async () => {
      const e = oneEmoji(emo.value); if (!e) { ctx.toast('Type a single emoji.'); return false; } await set(e); } }] });
  }
  function pickModel(a, which) {
    let s = null;
    const body = h('div');
    const picker = which === 'mode' ? (c, cur, pick) => modePicker(cur, pick, { note: 'From this thread’s next turn. When a mode asks, an Allow card comes to the thread and your phone.' }) : modelPicker;
    const draw = () => body.replaceChildren(picker(ctx, a, async v => { await hooks.setModel(a.id, v); Object.assign(a, v); draw(); for (const c of chats.values()) c.paintModel(); if (co) co.paintModel(); }));
    draw();
    s = ctx.sheet({ title: `${nameOf(a)} · ${which === 'mode' ? 'permissions' : 'model and effort'}`, body, closeLabel: 'Done' });
    return s;
  }

  /* ---- pieces of the panel */
  function threadsList() {
    const all = proj.agents.filter(a => !a.coordinator);
    const openList = all.filter(a => a.status !== 'stopped'), closed = all.filter(a => a.status === 'stopped');
    const row = a => h('div', { class: ['bld-trow', thId === a.id && view === 'thread' && 'on'] },
      h('button', { type: 'button', class: 'bld-trow-m', on: { click: () => openThread(a.id) } },
        a.icon ? h('span', { class: 'bld-trow-ic' }, chipEl(ctx, a, 'md')) : h('span', { class: 'bld-trow-d' }, stDot(ctx, a)),
        h('span', { class: 'bld-trow-b' },
          h('span', { class: 'bld-trow-1' }, h('b', null, a.name), a.last ? h('small', null, fmt.ago(a.last.at)) : null),
          h('span', { class: ['bld-trow-2', a.status === 'waiting' && 'wait'] }, a.status === 'waiting' ? 'Waiting on you' : a.status === 'working' && a.activity ? a.activity : (a.last && a.last.text) || a.task || a.role || 'Waiting for instructions'),
          h('span', { class: 'bld-trow-3' }, sessLabel(a)))),
      h('button', { type: 'button', class: 'bld-trow-x', 'aria-label': `More for ${a.name}`, on: { click: () => threadMenu(a) } }, ic('more', 18, 2)));
    return h('div', { class: 'bld-tlist' },
      h('button', { type: 'button', class: 'bld-newrow', on: { click: () => show('new', { push: true }) } }, h('span', { class: 'bld-newic' }, ic('plus', 18, 2.2)), 'New thread'),
      openList.length ? openList.map(row) : h('div', { class: 'bld-empty' }, 'No threads yet. The coordinator opens one for each job (building, research, watching a print), or start one yourself.'),
      closed.length ? [h('button', { type: 'button', class: 'bld-gh bld-toggle', on: { click: () => { S.showClosed = !S.showClosed; refreshList(); } } }, `Closed · ${closed.length}`, ic(S.showClosed ? 'down' : 'right', 12, 2.4)),
        S.showClosed ? closed.map(row) : null] : null);
  }

  function threadHead(a, onBack) {
    return h('div', { class: 'bld-thead' },
      h('button', { type: 'button', class: 'bld-back', 'aria-label': 'Threads', on: { click: onBack } }, ic('left', 20, 2.2)),
      (a.icon ? chipEl(ctx, a, 'md') : null), h('span', { class: 'bld-thead-t' }, h('b', null, a.name), h('small', null, [a.status === 'working' && a.activity ? a.activity : stLabel(a), sessLabel(a)].join(' · ')), usageLine(ctx, a, P().limits)),
      h('button', { type: 'button', class: 'bld-ib', 'aria-label': `More for ${a.name}`, on: { click: () => threadMenu(a) } }, ic('more', 20, 2)));
  }

  function newThread() {
    let model = { model: 'sonnet', effort: null, permission_mode: 'bypassPermissions' };
    const name = h('input', { class: 'bld-in bld-nname', placeholder: 'Name this thread', maxlength: 60, 'aria-label': 'Thread name' });
    const cmp = composer(ctx, {
      placeholder: 'What should this thread do?',
      draftKey: `builder:${id}:new`,
      model: () => model,
      setModel: async v => { model = { ...model, ...v }; },
      onSend: async text => {
        const n = name.value.trim() || text.split(/\s+/).slice(0, 6).join(' ').slice(0, 60);
        if (!n) { ctx.toast('Say what the thread should do'); return false; }
        try {
          const a = await api(`/api/builder/projects/${encodeURIComponent(id)}/agents`, { method: 'POST', body: { name: n, task: text, model: model.model, ...(model.effort ? { effort: model.effort } : {}), permission_mode: model.permission_mode } });
          await reload();
          if (phone) stack.pop();
          openThread(a.id);
          return true;
        } catch (e) { ctx.toast(e.error === 'team_full' ? 'This project already has the most open threads. Close one first.' : `Couldn’t start it: ${e.error || e.message}`); return false; }
      },
    });
    const sugg = ['Research the options and compare them', 'Write tests for what’s there', 'Try a design idea'];
    return h('div', { class: 'bld-new' },
      h('div', { class: 'bld-new-b' },
        h('div', { class: 'bld-new-h' }, 'New thread'),
        h('p', { class: 'bld-fine0' }, 'Its own Claude session in this project’s folder. It can message the coordinator and other threads; the coordinator is told you opened it.'),
        name,
        h('div', { class: 'bld-sugg' }, sugg.map(s => h('button', { type: 'button', class: 'bld-chip', on: { click: () => { cmp.ta.set(s); cmp.focus(); } } }, s)))),
      cmp.el);
  }

  function contextPane() {
    if (ctxCleanup) { ctxCleanup(); ctxCleanup = null; }
    const box = h('div', { class: 'bld-ctx' });
    const sec = (title, ...kids) => [h('div', { class: 'bld-gh' }, title), ...kids];
    // Instructions
    const insBody = h('div', { class: 'group bld-ins' });
    const paintIns = (editing) => {
      if (!editing) insBody.replaceChildren(
        h('div', { class: ['bld-ins-t', !proj.instructions && 'empty'] }, proj.instructions || 'No instructions yet. They tell every thread how to work on this project.'),
        h('button', { type: 'button', class: 'bld-ins-e', on: { click: () => paintIns(true) } }, 'Edit'));
      else {
        const ta = h('textarea', { class: 'bld-ta', rows: 8, maxlength: 2000, 'aria-label': 'Project instructions' }); ta.value = proj.instructions || '';
        insBody.replaceChildren(ta, h('div', { class: 'bld-pbtns bld-pad2' },
          h('button', { type: 'button', class: 'btn gray', on: { click: () => paintIns(false) } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn fill', on: { click: async () => {
            try { proj = await api(`/api/builder/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: { instructions: ta.value } }); ctx.toast('Saved'); paintIns(false); }
            catch (e) { ctx.toast(`Couldn’t save: ${e.error || e.message}`); }
          } } }, 'Save')));
        setTimeout(() => ta.focus(), 30);
      }
    };
    paintIns(false);
    // Artifacts
    const artList = Object.values(arts);
    const byLine = x => (x.made_by ? 'a subagent of ' : '') + (x.agent === 'coordinator' ? 'the coordinator' : nameOf(agent(x.agent)) || x.agent);
    const artRows = h('div', { class: 'group' }, artList.length ? artList.map(x => h('button', { type: 'button', class: 'li bld-crow2', on: { click: () => openArt(x.id) } },
      h('span', { class: 'bld-art-ic sm' }, kindIcon(ctx, x.kind, 17)),
      h('div', { class: 'li-b' }, h('div', null, x.title), h('div', { class: 'sub' }, [kindName(x.kind), 'by ' + byLine(x), x.versions.length > 1 ? `${x.versions.length} versions` : null].filter(Boolean).join(' · '))),
      ic('right', 15, 2.2))) : h('div', { class: 'empty' }, 'Nothing yet. What the threads make for you to look at shows here.'));
    // Files (Drop), notebook, to-dos, tiles
    const files = h('div', { class: 'group' }, h('div', { class: 'empty' }, 'Loading…'));
    ctx.soft(`/api/builder/projects/${encodeURIComponent(id)}/files`, { files: [] }).then(r => {
      const fs = (r.files || []).slice(0, 30);
      files.replaceChildren(...(fs.length ? fs.map(f => h('a', { class: 'li bld-crow2', href: f.url, target: '_blank', rel: 'noopener' },
        h('span', { class: 'bld-fic' }, ic('doc', 17, 1.8)), h('div', { class: 'li-b' }, h('div', null, f.name), h('div', { class: 'sub' }, `${kb(f.size || 0)} · ${f.direction === 'from_box' ? `From the ${ctx.boxName}` : 'You sent it'} · ${fmt.ago(f.created_at)}`))))
        : [h('div', { class: 'empty' }, 'No files yet. Paste or attach one in a message bar, or send it from Drop.')]));
    });
    const notes = h('div', { class: 'group' }, h('div', { class: 'empty' }, 'Loading…'));
    let nbDir = '';
    ctx.soft(`/api/builder/projects/${encodeURIComponent(id)}/notebook`, { files: [] }).then(r => {
      nbDir = r.dir || '';
      notes.replaceChildren(...((r.files || []).length ? r.files.map(f => h('button', { type: 'button', class: 'li bld-crow2', on: { click: () => openNote(f.name) } },
        h('span', { class: 'bld-fic' }, ic('book', 17, 1.8)), h('div', { class: 'li-b' }, h('div', null, f.name.replace(/\.md$/, '')), h('div', { class: 'sub' }, fmt.ago(f.modified))), ic('right', 15, 2.2)))
        : [h('div', { class: 'empty' }, `No notes yet. Notes in ${nbDir || 'the notebook'} show here.`)]));
    });
    async function openNote(name) {
      try {
        const r = await api(`/api/builder/projects/${encodeURIComponent(id)}/notebook?file=${encodeURIComponent(name)}`);
        ctx.sheet({ title: name.replace(/\.md$/, ''), wide: true, body: h('div', { class: 'bld-doc' }, md(h, r.text)), closeLabel: 'Done' });
      } catch (e) { ctx.toast(`Couldn’t open it: ${e.error || e.message}`); }
    }
    const tiles = h('div', { class: 'bld-tiles' });
    const offTiles = ctx.tiles(tiles, `project:${id}`);
    ctxCleanup = () => { if (typeof offTiles === 'function') offTiles(); };
    box.append(
      ...sec('Instructions', insBody),
      ...sec('Artifacts', artRows),
      ...sec('Files', files),
      ...sec('Notebook', notes),
      ...sec('To-dos', tasksTab(ctx, proj)),
      tiles,
      ...sec('How it runs', h('div', { class: 'group' },
        h('div', { class: 'li' }, ic('folder', 18, 1.8), h('div', { class: 'li-b' }, h('div', { class: 'sub' }, 'Folder'), h('div', { class: 'bld-mono' }, proj.dir))),
        h('div', { class: 'li' }, ic('spark', 18, 1.8), h('div', { class: 'li-b' }, 'Auto-compact is on', h('div', { class: 'sub' }, 'Near the context limit, a thread summarizes its older messages and carries on. The chat shows where.'))),
        h('div', { class: 'li' }, ic('cpu', 18, 1.8), h('div', { class: 'li-b' }, `Runs on the ${ctx.boxName}`, h('div', { class: 'sub' }, 'Each thread is its own Claude Code session, with its own model and effort.'))))),
      h('div', { class: 'bld-pad' }, proj.kind === 'self-app' ? h('button', { class: 'btn gray', type: 'button', disabled: true }, 'This app’s own project can’t be archived') : h('button', { class: 'btn gray danger', type: 'button', on: { click: () => ctx.actionSheet(`Archive ${proj.name}?`, [{ label: 'Archive', danger: true, run: archive }]) } }, 'Archive project')));
    return box;
  }

  function artPane(aid, isPhone) {
    const x = arts[aid];
    if (!x) return h('div', { class: 'bld-empty' }, Object.keys(arts).length ? 'That artifact isn’t here any more.' : 'Loading…');
    const n = Math.min(S.ver[aid] || x.versions.length, x.versions.length), v = x.versions[n - 1], m = x.versions.length;
    const who = v.agent || x.agent;      // each version says who made it: v2 can come from another thread
    const by = (v.made_by || (!v.agent && x.made_by) ? 'a subagent of ' : '') + (who === 'coordinator' ? 'the coordinator' : nameOf(agent(who)) || who);
    // Stepping back to the newest means "follow the newest" again.
    const step = d => { if (n + d >= m) delete S.ver[aid]; else S.ver[aid] = n + d; if (phone) paintPush(); else paintPanel(); };
    const stepper = m > 1 ? h('span', { class: 'bld-vstep' },
      h('button', { type: 'button', 'aria-label': 'Older version', disabled: n <= 1, on: { click: () => step(-1) } }, ic('left', 14, 2.4)),
      h('span', null, `v${n} of ${m}`),
      h('button', { type: 'button', 'aria-label': 'Newer version', disabled: n >= m, on: { click: () => step(1) } }, ic('right', 14, 2.4))) : null;
    const body = h('div', { class: 'bld-abody' });
    const k = x.kind;
    if (k === 'html' || k === 'svg') body.append(h('iframe', { sandbox: 'allow-scripts', src: v.url, title: x.title, referrerpolicy: 'no-referrer', loading: 'lazy' }));
    else if (k === 'image') body.append(h('div', { class: 'bld-aimg' }, h('img', { src: v.url, alt: x.title })));
    else if (k === 'pdf') body.append(h('iframe', { src: v.url, title: x.title, referrerpolicy: 'no-referrer' }));
    else {
      const doc = h('div', { class: k === 'markdown' ? 'bld-doc' : 'bld-codev' }, h('div', { class: 'bld-empty' }, 'Loading…'));
      body.append(doc);
      fetch(v.url, { credentials: 'same-origin' }).then(r => r.ok ? r.text() : Promise.reject(r.status)).then(t => {
        if (k === 'markdown') doc.replaceChildren(...md(h, t));
        else doc.replaceChildren(...[      // replaceChildren would print a null as "null"
          k === 'react' || k === 'mermaid' ? h('div', { class: 'bld-anote' }, `Shown as code. ${k === 'react' ? 'React' : 'Mermaid'} artifacts run here once their runtime is on the ${ctx.boxName}.`) : null,
          h('pre', { class: 'bld-pre' }, h('code', null, t.length > 400_000 ? t.slice(0, 400_000) + '\n…' : t))].filter(Boolean));
      }).catch(() => doc.replaceChildren(h('div', { class: 'bld-empty' }, 'Couldn’t load it.')));
    }
    const meta = `${kindName(k)} · by ${by}${m > 1 && v.note ? ' · ' + v.note : ''}`;
    if (isPhone) return h('div', { class: 'bld-aview' }, m > 1 || v.note ? h('div', { class: 'bld-vbar' }, h('span', null, v.note || meta), stepper) : null, body);
    return h('div', { class: 'bld-aview' },
      h('div', { class: 'bld-ahead' },
        h('span', { class: 'bld-ahead-t' }, h('b', null, x.title), h('small', null, meta)),
        stepper,
        h('button', { type: 'button', class: 'bld-ib', 'aria-label': S.panel === 'exp' ? 'Exit full screen' : 'Full screen', on: { click: () => { S.panel = S.panel === 'exp' ? 'open' : 'exp'; paintFrame(); } } }, gl('full', 18)),
        h('a', { class: 'bld-ib', href: v.url + '?download=1', download: '', 'aria-label': 'Download' }, gl('dl', 18)),
        h('button', { type: 'button', class: 'bld-ib', 'aria-label': `Close ${x.title}`, on: { click: () => closeArt(aid) } }, ic('x', 18, 2))),
      body);
  }

  /* ---- wide: the coordinator pane and the panel */
  function coHead() {
    const c = agent('coordinator');
    const waiting = proj.agents.some(a => !a.coordinator && a.status === 'waiting');
    return h('div', { class: 'bld-phead' },
      h('button', { type: 'button', class: 'bld-ib bld-sidebtn', 'aria-label': 'Sidebar', on: { click: () => document.body.classList.toggle('bld-side-on') } }, gl('side', 20)),
      h('button', { type: 'button', class: 'bld-pname', on: { click: projectMenu } }, h('span', { class: 'bld-picon' }, ic('folder', 16, 2)), h('b', null, proj.name), c && (c.icon || c.name !== 'Coordinator') ? h('small', { class: 'bld-pco' }, c.icon ? chipEl(ctx, c, 'sm') : null, nameOf(c)) : null, ic('down', 12, 2.4)),
      c && c.status === 'paused' ? h('span', { class: 'bld-paused' }, 'Paused') : null,
      h('span', { class: 'bld-grow' }),
      c ? usageLine(ctx, c, P().limits) : null,
      h('button', { type: 'button', class: 'bld-ib', 'aria-label': 'Project context', on: { click: () => show('context') } }, ic('gear', 20, 1.8)),
      S.panel === 'shut' ? h('button', { type: 'button', class: ['bld-ib', waiting && 'dot'], 'aria-label': 'Show the panel', on: { click: () => { S.panel = 'open'; paintFrame(); } } }, gl('panel', 20)) : null);
  }
  function paintStrip() {
    if (!layout || layout.mode !== 'wide') return;
    const waiting = proj.agents.filter(a => !a.coordinator && a.status === 'waiting').length;
    const tab = (on, kids, click, extra) => h('button', { type: 'button', class: ['bld-ptab', on && 'on'], role: 'tab', 'aria-selected': String(!!on), on: { click } }, kids, extra);
    layout.strip.replaceChildren(
      h('div', { class: 'bld-tabs', role: 'tablist' },
        tab(['threads', 'thread', 'new'].includes(view), ['Threads', waiting ? h('i', { class: 'bld-sdot' }) : null], () => show(thId && view !== 'thread' ? 'thread' : 'threads', view === 'thread' ? { thread: null } : {})),
        tab(view === 'context', 'Context', () => show('context')),
        S.arts.filter(aid => arts[aid] || !Object.keys(arts).length).map(aid => {
          const x = arts[aid];
          return h('span', { class: ['bld-ptab', 'art', view === 'art' && artId === aid && 'on'] },
            h('button', { type: 'button', class: 'bld-ptab-m', on: { click: () => openArt(aid, S.ver[aid]) } }, x ? kindIcon(ctx, x.kind, 14) : null, h('span', null, x ? x.title : '…')),
            h('button', { type: 'button', class: 'bld-ptab-x', 'aria-label': `Close ${x ? x.title : 'artifact'}`, on: { click: () => closeArt(aid) } }, ic('x', 12, 2.4)));
        }),
        h('button', { type: 'button', class: 'bld-ptab plus', 'aria-label': 'New thread', on: { click: () => show('new') } }, ic('plus', 16, 2.2))),
      h('span', { class: 'bld-grow' }),
      h('button', { type: 'button', class: 'bld-ib', 'aria-label': S.panel === 'exp' ? 'Shrink the panel' : 'Expand the panel', on: { click: () => { S.panel = S.panel === 'exp' ? 'open' : 'exp'; paintFrame(); } } }, gl('full', 18)),
      h('button', { type: 'button', class: 'bld-ib', 'aria-label': 'Hide the panel', on: { click: () => { S.panel = 'shut'; paintFrame(); } } }, gl('panel', 19)));
  }
  let shownPanel = '';
  // The version an artifact view shows: the one the owner stepped to, else the newest, so a new version
  // replaces the view but an update to anything else never reloads its frame.
  const artKey = aid => aid + '@' + (S.ver[aid] || (arts[aid] ? arts[aid].versions.length : 0));
  function paintPanel() {
    if (!layout || layout.mode !== 'wide') return;
    const key = view + ':' + (view === 'thread' ? thId : view === 'art' ? artKey(artId) : '');
    const body = layout.pbody;
    if (view === 'thread' && agent(thId)) {
      const a = agent(thId), c = chatFor(thId);
      const head = threadHead(a, () => show('threads', { thread: null }));
      // Never move a chat that's already in place (it drops typing, the keyboard and the scroll).
      if (shownPanel === key && c.el.parentNode === body) { const old = body.querySelector('.bld-thead'); if (old) old.replaceWith(head); else body.prepend(head); }
      else body.replaceChildren(head, c.el);
      if (shownPanel !== key) c.shown();
    } else if (view === 'context') {
      if (shownPanel !== key || !body.firstChild) body.replaceChildren(contextPane());
    } else if (view === 'art') {
      if (shownPanel !== key || !body.querySelector('.bld-aview')) body.replaceChildren(artPane(artId, false));
    } else if (view === 'new') {
      if (shownPanel !== key) body.replaceChildren(newThread());
    } else {
      view = 'threads';
      body.replaceChildren(threadsList());
    }
    shownPanel = view + ':' + (view === 'thread' ? thId : view === 'art' ? artKey(artId) : '');
  }
  function refreshList() {
    if (phone) { const top = stack[stack.length - 1]; if (top === 'threads' || top === 'thread') paintPush(); return; }
    if (view === 'threads') layout.pbody.replaceChildren(threadsList());
    else if (view === 'thread' && agent(thId)) { const head = layout.pbody.querySelector('.bld-thead'); if (head) head.replaceWith(threadHead(agent(thId), () => show('threads', { thread: null }))); }
  }

  /* ---- phone: the chat full screen, the panel's screens pushed on top */
  function phoneNav() {
    const c = agent('coordinator');
    const waiting = proj.agents.filter(a => !a.coordinator && a.status === 'waiting').length;
    const open = proj.agents.filter(a => !a.coordinator && a.status !== 'stopped').length;
    return h('div', { class: 'bld-pnav' },
      h('button', { type: 'button', class: 'bld-pback', on: { click: () => ctx.back('#/builder') } }, ic('left', 22, 2.2), 'Projects'),
      h('button', { type: 'button', class: 'bld-pnav-t', on: { click: projectMenu } }, h('b', null, proj.name), h('small', null, `${nameOf(c) || 'Coordinator'} · ${c ? sessLabel(c) : ''}`), c ? usageLine(ctx, c, P().limits) : null),
      h('button', { type: 'button', class: ['bld-ib', 'bld-thbtn'], 'aria-label': `Threads${open ? ', ' + open + ' open' : ''}`, on: { click: () => { stack = []; show('threads', { push: true }); } } },
        gl('threads', 21), open ? h('span', { class: ['bld-cnt', waiting && 'wait'] }, String(waiting || open)) : null),
      h('button', { type: 'button', class: 'bld-ib', 'aria-label': 'More', on: { click: projectMenu } }, ic('more', 21, 2)));
  }
  let pushedKey = '';
  function paintPush(anim) {
    if (!layout || layout.mode !== 'phone') return;
    const top = stack[stack.length - 1];
    if (!top) { layout.push.hidden = true; layout.push.replaceChildren(); pushedKey = ''; return; }
    const key = top + ':' + (top === 'thread' ? thId : top === 'art' ? artKey(artId) : '') + ':' + stack.length;
    const prev = stack[stack.length - 2];
    const backLabel = !prev ? proj.name : prev === 'threads' ? 'Threads' : prev === 'thread' ? (agent(thId) || {}).name || 'Thread' : prev === 'context' ? 'Context' : proj.name;
    const backB = h('button', { type: 'button', class: 'bld-pback', on: { click: back } }, ic('left', 22, 2.2), h('span', null, backLabel));
    let nav, body;
    if (top === 'threads' || top === 'context') {
      nav = h('div', { class: 'bld-pnav' }, backB,
        h('div', { class: 'seg bld-pseg', role: 'tablist' }, [['threads', 'Threads'], ['context', 'Context']].map(([k2, label]) =>
          h('button', { type: 'button', role: 'tab', class: k2 === top && 'on', 'aria-selected': String(k2 === top), on: { click: () => { stack[stack.length - 1] = k2; view = k2; paintPush(); setRoute(); } } }, label))),
        h('button', { type: 'button', class: 'bld-ib', 'aria-label': 'New thread', on: { click: () => show('new', { push: true }) } }, ic('plus', 21, 2.2)));
      body = h('div', { class: 'bld-pscroll' }, top === 'threads' ? threadsList() : contextPane());
    } else if (top === 'thread' && agent(thId)) {
      const a = agent(thId), c = chatFor(thId);
      nav = h('div', { class: 'bld-pnav' }, backB,
        h('span', { class: 'bld-pnav-t' }, a.icon ? chipEl(ctx, a, 'sm') : null, h('b', null, a.name), h('small', null, [a.status === 'working' && a.activity ? a.activity : stLabel(a), sessLabel(a)].join(' · ')), usageLine(ctx, a, P().limits)),
        h('button', { type: 'button', class: 'bld-ib', 'aria-label': `More for ${a.name}`, on: { click: () => threadMenu(a) } }, ic('more', 21, 2)));
      body = c.el;
      if (pushedKey !== key) setTimeout(() => c.shown(), 0);
    } else if (top === 'art') {
      const x = arts[artId];
      nav = h('div', { class: 'bld-pnav' }, backB,
        h('span', { class: 'bld-pnav-t' }, h('b', null, x ? x.title : 'Artifact'), h('small', null, x ? kindName(x.kind) : '')),
        x ? h('button', { type: 'button', class: 'bld-ib', 'aria-label': 'More', on: { click: () => {
          const v = x.versions[(S.ver[artId] || x.versions.length) - 1];
          ctx.actionSheet(x.title, [{ label: 'Download', run: () => { const a = h('a', { href: v.url + '?download=1', download: '' }); document.body.append(a); a.click(); a.remove(); } }, { label: 'Close', run: back }]);
        } } }, ic('more', 21, 2)) : null);
      body = pushedKey === key && layout.push.querySelector('.bld-aview') || artPane(artId, true);
    } else if (top === 'new') {
      nav = h('div', { class: 'bld-pnav' }, backB, h('span', { class: 'bld-pnav-t' }, h('b', null, 'New thread')), h('span', { class: 'bld-ib' }));
      body = pushedKey === key && layout.push.querySelector('.bld-new') || newThread();
    } else { stack.pop(); return paintPush(); }
    // Same screen as before: swap only the bar, so the chat or the artifact's frame stays put.
    if ((top === 'thread' || top === 'art') && pushedKey === key && body.parentNode === layout.push) { layout.push.firstChild.replaceWith(nav); return; }
    layout.push.replaceChildren(nav, body);
    layout.push.hidden = false;
    layout.push.classList.toggle('an', !!anim);
    pushedKey = key;
  }

  /* ---- the draggable seam between the chat and the right panel (wide layout only).
     The split is the panel's share of the width, kept per device. */
  const SPLIT_KEY = 'nuc.builder.split', MIN_CHAT = 320, MIN_PANEL = 300;
  const readSplit = () => { try { const v = parseFloat(localStorage.getItem(SPLIT_KEY)); return v > 0.1 && v < 0.9 ? v : null; } catch { return null; } };
  const clampPx = px => { const w = root.clientWidth || innerWidth; return Math.max(MIN_PANEL, Math.min(px, Math.max(MIN_PANEL, w - MIN_CHAT))); };
  function applySplit(panel, frac = readSplit()) {
    if (frac == null) { panel.style.width = ''; return; }
    panel.style.width = clampPx(frac * (root.clientWidth || innerWidth)) + 'px';
  }
  function seam(panel) {
    const el = h('div', { class: 'bld-seam', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize chat and panel', tabindex: '0', title: 'Drag to resize, double-click to reset' }, h('i'));
    const set = (px, save) => {
      const w = root.clientWidth || innerWidth, v = clampPx(px);
      panel.style.width = v + 'px'; sync(v, w);
      if (save) try { localStorage.setItem(SPLIT_KEY, String(v / w)); } catch {}
    };
    const sync = (v, w) => { el.setAttribute('aria-valuemin', String(Math.round(MIN_PANEL / w * 100))); el.setAttribute('aria-valuemax', String(Math.round(Math.max(MIN_PANEL, w - MIN_CHAT) / w * 100))); el.setAttribute('aria-valuenow', String(Math.round(v / w * 100))); };
    const cur = () => panel.getBoundingClientRect().width;
    let drag = null;
    el.addEventListener('pointerdown', e => {
      if (e.button) return;
      e.preventDefault(); el.setPointerCapture(e.pointerId); el.focus({ preventScroll: true });
      drag = { x: e.clientX, w: cur() }; root.classList.add('bld-dragging');
    });
    el.addEventListener('pointermove', e => { if (drag) set(drag.w - (e.clientX - drag.x), false); });
    const end = e => { if (!drag) return; drag = null; root.classList.remove('bld-dragging'); set(cur(), true); };
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end); el.addEventListener('lostpointercapture', end);
    el.addEventListener('dblclick', () => { try { localStorage.removeItem(SPLIT_KEY); } catch {} panel.style.width = ''; sync(cur(), root.clientWidth || innerWidth); });
    el.addEventListener('keydown', e => {
      const step = e.shiftKey ? 80 : 20;
      if (e.key === 'ArrowLeft') set(cur() + step, true);
      else if (e.key === 'ArrowRight') set(cur() - step, true);
      else if (e.key === 'Home') set(MIN_PANEL, true);
      else if (e.key === 'End') set(1e5, true);
      else if (e.key === 'Enter') el.dispatchEvent(new MouseEvent('dblclick'));
      else return;
      e.preventDefault();
    });
    requestAnimationFrame(() => sync(cur(), root.clientWidth || innerWidth));
    return el;
  }

  /* ---- the frame, built once per mode; live updates only swap headers, the strip and lists */
  function build() {
    phone = phoneMq.matches;
    co = co || chatFor('coordinator');
    if (phone) {
      const nav = h('div');
      const push = h('div', { class: 'bld-push', hidden: true });
      root.replaceChildren(h('div', { class: 'bld-pp' }, nav, co.el), push);
      layout = { mode: 'phone', nav, push };
      if (!stack.length && view !== 'threads') stack = [view];
    } else {
      const head = h('div'), strip = h('div', { class: 'bld-strip' }), pbody = h('div', { class: 'bld-pbody' });
      const panel = h('section', { class: 'bld-panel', 'aria-label': 'Threads and context' }, strip, pbody);
      root.replaceChildren(h('div', { class: 'bld-pp' }, head, co.el), seam(panel), panel);
      applySplit(panel);
      layout = { mode: 'wide', head, strip, pbody, panel };
      if (S.panel === null) S.panel = (root.clientWidth || innerWidth) >= 680 ? 'open' : 'shut';
      if (S.panel === 'shut' && view !== 'threads') S.panel = 'open';   // a link to a thread, Context or an artifact opens the panel
      shownPanel = '';
    }
    root.dataset.mode = layout.mode;
  }
  function paintFrame() {
    if (!layout || layout.mode !== 'wide') return;
    root.dataset.panel = S.panel;
    const head = coHead(); layout.head.replaceWith(head); layout.head = head;
    paintStrip();
    if (S.panel !== 'shut') paintPanel();
  }
  function paint() {
    if (!layout || layout.mode !== (phoneMq.matches ? 'phone' : 'wide')) build();
    if (layout.mode === 'phone') {
      const nav = phoneNav(); layout.nav.replaceWith(nav); layout.nav = nav;
      const top = stack[stack.length - 1];
      if (!top) {}
      else if (!layout.push.firstChild) paintPush(true);
      else if (top === 'threads' || top === 'thread') paintPush();
    } else {
      root.dataset.panel = S.panel;
      const head = coHead(); layout.head.replaceWith(head); layout.head = head;
      paintStrip();
      if (S.panel !== 'shut') {
        if (view === 'threads') layout.pbody.replaceChildren(threadsList());
        else if (view === 'thread') { if (!layout.pbody.firstChild || shownPanel !== 'thread:' + thId) paintPanel(); else refreshList(); }
        else if (!layout.pbody.firstChild) paintPanel();
      }
    }
    if (co) co.paintModel();
    for (const c of chats.values()) c.paintModel();
  }

  const onMq = () => { if (!proj) return; layout = null; if (phoneMq.matches) stack = view !== 'threads' ? [view] : []; paint(); };
  phoneMq.addEventListener('change', onMq);
  let t1 = null, t2 = null;
  const reloadSoon = () => { clearTimeout(t1); t1 = setTimeout(reload, 300); };
  const artsSoon = () => { clearTimeout(t2); t2 = setTimeout(loadArts, 500); };
  const offB = ctx.on('builder', reloadSoon);
  const offT = ctx.on('threads', d => { if (!d || !d.id || String(d.id).startsWith(`builder:${id}`)) { reloadSoon(); artsSoon(); } });
  reload(); loadArts();
  return () => {
    alive = false; clearTimeout(t1); clearTimeout(t2);
    phoneMq.removeEventListener('change', onMq);
    for (const c of chats.values()) c.destroy();
    if (ctxCleanup) ctxCleanup();
    document.body.classList.remove('bld-side-on');
    offB(); offT();
  };
}

/* ------------------------------------------------------------------ the project’s to-dos (in Context) */
function tasksTab(ctx, p) {
  const { h, ic, api } = ctx;
  const box = h('div', { class: 'bld-tab' });
  const input = h('input', { class: 'bld-in', placeholder: 'Add a task', 'aria-label': 'Add a task' });
  const base = `/api/builder/projects/${encodeURIComponent(p.id)}/tasks`;
  let showDone = false, list = [];
  const ownerOf = t => p.agents.find(a => a.id === t.owner);
  const row = t => h('div', { class: 'li bld-task' },
    h('button', { class: ['bld-check', t.status === 'done' && 'on'], type: 'button', 'aria-label': t.status === 'done' ? 'Mark not done' : 'Mark done',
      on: { click: async () => { try { await api(`${base}/${t.id}`, { method: 'PATCH', body: { status: t.status === 'done' ? 'open' : 'done' } }); load(); } catch (e) { ctx.toast(`Couldn’t change it: ${e.error || e.message}`); } } } }, t.status === 'done' ? ic('check', 14, 3) : null),
    h('div', { class: 'li-b' }, h('div', { class: t.status === 'done' ? 'bld-struck' : null }, t.title), t.note ? h('div', { class: 'sub' }, t.note) : null),
    ownerOf(t) ? chipEl(ctx, ownerOf(t), 'sm', false) : null);
  const paint = () => {
    const open = list.filter(t => t.status !== 'done'), done = list.filter(t => t.status === 'done');
    box.replaceChildren(...[
      h('form', { class: 'bld-addrow', on: { submit: async e => { e.preventDefault(); const title = input.value.trim(); if (!title) return; input.value = ''; try { await api(base, { method: 'POST', body: { title } }); load(); } catch (er) { ctx.toast(`Couldn’t add it: ${er.error || er.message}`); } } } },
        h('div', { class: 'field' }, input), h('button', { class: 'mini-btn', type: 'submit' }, 'Add')),
      h('div', { class: 'bld-gh' }, 'Tasks for this project'),
      h('div', { class: 'group' }, open.length ? open.map(row) : h('div', { class: 'empty' }, 'Nothing to do. Ask the coordinator, or add one above.')),
      done.length ? h('button', { class: 'bld-gh bld-toggle', type: 'button', on: { click: () => { showDone = !showDone; paint(); } } }, `Done · ${done.length}`, ic(showDone ? 'down' : 'right', 12, 2.4)) : null,
      done.length && showDone ? h('div', { class: 'group' }, done.map(row)) : null].filter(Boolean));
  };
  const load = async () => { const r = await ctx.soft(base, { tasks: [] }); list = r.tasks || []; paint(); };
  load();
  ctx.on('tasks', load);
  return box;
}

/* ------------------------------------------------------------------ projects list */
function listPage(el, ctx) {
  const { h, ic, api, fmt } = ctx;
  let projects = cache.projects, q = '', alive = true;
  const grid = h('div', { class: 'bld-grid' });
  const archRow = h('div');
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search projects', on: { input: e => { q = e.target.value.toLowerCase(); paint(); } } });
  const card = p => {
    const waiting = p.waiting[0];
    const working = p.agents.filter(a => a.status === 'working').length;
    return h('div', { class: 'bld-pcard-w' }, h('button', { class: 'bld-pcard', type: 'button', on: { click: () => ctx.go(`#/builder/${p.id}`) } },
      h('div', { class: 'bld-pc-top' }, h('span', { class: 'bld-pc-name' }, p.name), h('span', { class: 'bld-pc-time' }, fmt.ago(p.last_activity))),
      h('div', { class: 'bld-pc-desc' }, p.description || p.last_message || p.dir),
      h('div', { class: 'bld-pc-foot' },
        h('span', { class: 'bld-stack' }, p.agents.filter(a => a.status !== 'stopped').slice(0, 5).map(a => chipEl(ctx, a, 'sm'))),
        waiting ? h('span', { class: 'bld-wait' }, `${waiting.agentName === 'Coordinator' ? 'Coordinator' : waiting.agentName} is waiting on you`) : working ? h('span', null, `${working} working`) : null)),
      h('button', { class: 'bld-pcard-more', type: 'button', 'aria-label': `${p.name} options`, on: { click: () => ctx.go(`#/builder/${encodeURIComponent(p.id)}?menu=1`) } }, ic('more', 20, 2)));
  };
  const paint = () => {
    const list = projects.filter(p => !q || p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q));
    grid.replaceChildren(...(list.length ? list.map(card) : [h('div', { class: 'card stub' }, ic('folder', 28), h('b', null, projects.length ? 'No matches' : 'No projects yet'), projects.length ? '' : 'Make one and its coordinator will plan with you and hand the work to threads.')]));
  };
  const load = async () => {
    const r = await ctx.soft('/api/builder/projects', { projects: [] });
    if (!alive) return;
    projects = r.projects || []; remember(projects); paint();
    const a = await ctx.soft('/api/builder/projects?archived=1', { projects: [] });
    if (!alive) return;
    const n = (a.projects || []).filter(p => p.status === 'archived').length;
    archRow.replaceChildren(...(n ? [h('div', { class: 'group bld-sector-row' }, h('button', { class: 'li', type: 'button', on: { click: () => ctx.go('#/builder/archived') } }, ic('folder', 22, 1.8), h('div', { class: 'li-b' }, `Archived (${n})`), h('span', { class: 'sub' }, 'Bring one back'), ic('right', 16, 2)))] : []));
  };
  const create = () => {
    const name = h('input', { class: 'bld-in', placeholder: 'Name, e.g. Bike light', maxlength: 60, 'aria-label': 'Project name' });
    const folder = h('input', { class: 'bld-in', placeholder: 'Folder (optional)', maxlength: 60, 'aria-label': 'Folder', autocapitalize: 'none' });
    const desc = h('input', { class: 'bld-in', placeholder: 'One line about it (optional)', maxlength: 300, 'aria-label': 'Description' });
    const where = h('p', { class: 'bld-fine' }, 'It works in ~/Projects/<folder> on the box.');
    name.addEventListener('input', () => { where.textContent = `It works in ~/Projects/${folder.value.trim() || name.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || '…'} on the ${ctx.boxName}.`; });
    ctx.sheet({
      title: 'New project',
      body: h('div', { class: 'bld-form' }, name, folder, desc, where),
      actions: [{ label: 'Create', kind: 'fill', keep: true, run: async close => {
        if (!name.value.trim()) { ctx.toast('Give it a name'); return false; }
        try { const p = await api('/api/builder/projects', { method: 'POST', body: { name: name.value, folder: folder.value.trim() || undefined, description: desc.value } }); close(); ctx.refreshNav('builder'); ctx.go(`#/builder/${p.id}`); }
        catch (e) { ctx.toast(e.error === 'bad_folder' ? 'Folders are a single name, like bike-light' : `Couldn’t create it: ${e.error || e.message}`); }
      } }],
    });
  };
  el.append(
    h('div', { class: 'hdr' }, h('div', null, h('h1', { class: 'large' }, 'Projects')), h('div', { class: 'hdr-btns' }, h('button', { class: 'hdr-btn', type: 'button', on: { click: create } }, ic('plus', 22, 2), 'New project'))),
    h('label', { class: 'bld-search' }, ic('search', 18, 2), search),
    grid,
    archRow,
    h('div', { class: 'group bld-sector-row' }, h('button', { class: 'li', type: 'button', on: { click: () => ctx.go('#/builder/sector') } }, ic('people', 22, 1.8), h('div', { class: 'li-b' }, 'Builder sector'), h('span', { class: 'sub' }, 'Instructions, board, how it runs'), ic('right', 16, 2))));
  paint(); load();
  const off1 = ctx.on('builder', load), off2 = ctx.on('threads', load);
  return () => { alive = false; off1(); off2(); };
}

/* ------------------------------------------------------------------ archived projects */
function archivedPage(el, ctx) {
  const { h, ic, api } = ctx;
  let alive = true;
  const box = h('div', { class: 'group' });
  const load = async () => {
    const r = await ctx.soft('/api/builder/projects?archived=1', { projects: [] });
    if (!alive) return;
    const list = (r.projects || []).filter(p => p.status === 'archived');
    box.replaceChildren(...(list.length ? list.map(p => h('div', { class: 'li bld-arch-row' },
      h('div', { class: 'li-b' }, h('div', null, p.name), h('div', { class: 'sub' }, p.description || p.dir || '')),
      h('button', { class: 'btn gray', type: 'button', on: { click: async () => {
        try { await api(`/api/builder/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { status: 'active' } }); ctx.toast(`${p.name} is back`); ctx.refreshNav('builder'); load(); }
        catch (e) { ctx.toast(`Couldn’t unarchive: ${e.error || e.message}`); }
      } } }, 'Unarchive'))) : [h('div', { class: 'empty' }, 'No archived projects.')]));
  };
  el.append(
    h('div', { class: 'hdr' }, h('div', null, h('h1', { class: 'large' }, 'Archived'))),
    box,
    h('div', { class: 'bld-sector-row' }, h('button', { class: 'btn gray', type: 'button', on: { click: () => ctx.go('#/builder') } }, 'Back to Projects')));
  load();
  return () => { alive = false; };
}

/* ------------------------------------------------------------------ the Builder sector page */
function sectorPage(el, ctx) {
  const { h, ic, api } = ctx;
  const decisions = h('div'), status = h('div'), leads = h('div'), tiles = h('div'), board = h('div');
  const load = async () => {
    const o = await ctx.soft('/api/builder/overview', { projects: [], decisions: [], paused: false, runs_today: 0 });
    remember(o.projects || []);
    decisions.replaceChildren(
      h('div', { class: 'bld-gh' }, 'Needs a decision'),
      h('div', { class: 'group' }, o.decisions.length ? o.decisions.map(d => h('button', { class: 'li', type: 'button', on: { click: () => ctx.go(`#/builder/${d.project}${d.agent === 'coordinator' ? '' : '/' + d.agent}`) } },
        h('span', { class: 'dot', style: { background: 'var(--soon)' } }), h('div', { class: 'li-b' }, h('div', null, d.text), h('div', { class: 'sub' }, `${d.projectName} · ${d.agentName}`)), ic('right', 16, 2)))
        : h('div', { class: 'empty' }, 'Nothing is waiting on you.')));
    status.replaceChildren(h('div', { class: 'group' },
      h('div', { class: 'li' }, ic('spark', 20, 1.8), h('div', { class: 'li-b' }, 'Claude runs today', h('div', { class: 'sub' }, o.paused ? 'Claude is paused in Settings: agents wait.' : `${o.runs_today} so far. No daily cap; only your Claude plan's limit.`)))));
    leads.replaceChildren(h('div', { class: 'bld-gh' }, 'Project leads'), h('div', { class: 'group' }, (o.projects || []).length ? o.projects.map(p => { const c = p.agents.find(a => a.coordinator) || p.agents[0];
      return h('button', { class: 'li', type: 'button', on: { click: () => ctx.go(`#/builder/${p.id}`) } }, chipEl(ctx, c), h('div', { class: 'li-b' }, h('div', null, `${p.name} › ${nameOf(c)}`), h('div', { class: 'sub' }, ST[c.status])), ic('right', 16, 2)); })
      : h('div', { class: 'empty' }, 'Each project gets a coordinator.')));
  };
  ctx.tiles(tiles, 'sector:builder');
  ctx.board(board, 'builder');
  el.append(
    h('div', { class: 'hdr' }, h('div', null, h('h1', { class: 'large' }, 'Builder sector'))),
    decisions, tiles,
    h('div', { class: 'bld-gh' }, 'Mission'),
    h('div', { class: 'group' }, h('div', { class: 'pad-card bld-text' }, 'Code and make things with the owner: apps, scripts, sites and documents. Every project gets the team its context needs.')),
    h('div', { class: 'bld-gh' }, 'How it runs'),
    h('div', { class: 'group' },
      h('div', { class: 'li' }, ic('cpu', 20, 1.8), h('div', { class: 'li-b' }, 'Works freely on the ' + ctx.boxName, h('div', { class: 'sub' }, 'No permission prompts. Agents are Claude Code sessions in each project’s folder.'))),
      h('div', { class: 'li' }, ic('people', 20, 1.8), h('div', { class: 'li-b' }, 'A coordinator per project', h('div', { class: 'sub' }, 'It stays free to talk with you and hands the work to threads; you can open your own and pick each one’s model.'))),
      h('div', { class: 'li' }, ic('ask', 20, 1.8), h('div', { class: 'li-b' }, 'Tells you when it’s unsure', h('div', { class: 'sub' }, 'If something might matter, an agent mentions it or asks.')))),
    status, leads,
    h('div', { class: 'bld-gh' }, 'Board'), board,
    h('p', { class: 'bld-fine' }, 'The sector’s name and instructions come from Settings.'));
  load();
  const off = ctx.on('builder', load), off2 = ctx.on('threads', load);
  return () => { off(); off2(); };
}

/* ------------------------------------------------------------------ the module */
export default {
  id: 'builder',
  title: 'Builder',
  nav: async ctx => {
    const r = await ctx.soft('/api/builder/projects', { projects: [] });
    const projects = r.projects || [];
    remember(projects);
    return [
      { path: 'builder', label: 'Projects', icon: 'folder' },
      ...projects.map(p => ({ path: `builder/${p.id}`, label: p.name, dot: sumStatus(p), sub: true, more: `#/builder/${encodeURIComponent(p.id)}?menu=1`, moreLabel: `${p.name} options` })),
      { path: 'builder/sector', label: 'Builder sector', icon: 'people', badge: projects.reduce((n, p) => n + p.waiting.length, 0) || undefined },
    ];
  },
  tab: { path: 'builder', label: 'Projects', icon: 'folder' },
  render(el, path, ctx) {
    ctx.on('builder', () => ctx.refreshNav('builder'));
    if (!path[0]) return listPage(el, ctx);
    if (path[0] === 'sector') return sectorPage(el, ctx);
    if (path[0] === 'archived') return archivedPage(el, ctx);
    return projectPage(el, ctx, path[0], path[1] || null);
  },
  talk: path => {
    if (!path[0] || path[0] === 'sector' || path[0] === 'archived') return null;
    const p = cache.byId[path[0]];
    if (!p) return { thread: path[1] ? `builder:${path[0]}:${path[1]}` : `builder:${path[0]}`, name: path[1] || 'Coordinator', chip: path[1] ? path[1].slice(0, 2) : 'CO', hue: 1, lead: false, sector: 'builder' };
    return talkTarget(p, path[1] ? p.agents.find(a => a.id === path[1]) : null);
  },
};
