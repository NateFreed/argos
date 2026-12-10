/* The conversation sheet (design/shared/conversation-sheet.md): one sheet for every agent.
   - The thread from GET /api/threads/:thread/messages (oldest first); typed messages POST with
     wake:true so the agent answers in the thread (a 'threads' event redraws it).
   - Voice mode runs the real bridge (window.NucVoice, served at /voice/voice-bridge.js): Whisper,
     the local model and text to speech on the box. Spoken turns are saved to the thread with wake:false (the voice
     loop already answered). Started straight from the tap, as iOS needs.
   - Page tools from the voice agent (onAction): add_task -> POST /api/tasks, rate -> the bridge's
     stored speed, request -> "Sent to the app project" (the hub posts it to Builder).
   - Attachments (core/attach.js): paste an image, drop files on the bar or use the paperclip; they wait
     as thumbnails and go with the message through Drop (to the sector's folder or the project and this
     thread, where the agent can open them). The paperclip is hidden when Drop isn't on the box.
   - The picker switches between the agents that have threads.
   - Builder projects: voice goes straight to that thread's Claude (the hub saves both sides of the
     exchange, so the sheet doesn't post them), and question and approval cards get their buttons
     here too, so the owner never has to leave the sheet to answer one. */
import { h, ic, store, fill } from './dom.js';
import { api, soft } from './api.js';
import * as fmt from './fmt.js';
import { toast } from './ui.js';
import { on as onEvent } from './events.js';
import { mark } from './marks.js';
import { setSession } from './speech.js';
import { attachments, canAttach, sendFiles } from './attach.js';
import { toBottom } from './scroll.js';
import { messageArea, dictateButton } from './composer.js';
import { md } from './md.js';

let layer = null, target = null, offEvents = null, session = null, ctxRef = null;
export const isOpen = () => !!(layer && layer.isConnected);
export const inVoice = () => !!session;

const chipOf = t => (t.chip || String(t.name || '?').replace(/[^A-Za-z]/g, '').slice(0, 2) || '?').toUpperCase();
function chip(t, size = '') {
  const el = h('span', { class: ['av', size, t.lead !== false && !t.hue && 'mono'] }, chipOf(t));
  if (t.hue) el.style.background = `var(--agent-${t.hue})`;
  return el;
}
const sectorOf = t => t.sector || (String(t.thread).startsWith('builder') ? 'builder' : t.thread === 'study' ? 'study' : 'secretary');

const PERSONA = {
  secretary: 'You are the Secretary, the owner’s sector lead for their calendar, email and to-dos, in their own app. Plain, warm, brief. You draft email replies but never send anything; the owner sends from Mail.',
  study: 'You are the Tutor, the Study sector lead in the owner’s app: their courses, readings, study plan and quizzes. Encouraging and concrete; you teach, you don’t do the work for them.',
  builder: 'You are the Builder coordinator in the owner’s app: you run their software projects with agents on their own computer. Concise and practical; you say plainly what an agent did and what is waiting on the owner.',
};


/** open(target, {voice, ctx}): voice:true starts voice mode at once (call from the tap). */
export function open(t, opts = {}) {
  close();
  target = t; ctxRef = opts.ctx || ctxRef;
  const thread = h('div', { class: 'thread', id: 'thread', 'aria-live': 'polite' });
  const input = messageArea({ placeholder: `Message ${t.name}`, draftKey: 'talk:' + t.thread, onEnter: () => form.requestSubmit(), onInput: () => { send.hidden = !input.value.trim() && !att.count; } });
  input.id = 'msg';
  const dict = dictateButton({ area: input, toast });
  const send = h('button', { type: 'submit', class: 'send', 'aria-label': 'Send', hidden: true }, ic('up', 30, 1.8));
  const clip = h('button', { type: 'button', class: 'clip', 'aria-label': 'Attach a file', hidden: true, on: { click: () => att.pick() } }, ic('clip', 22, 1.8));
  canAttach().then(ok => { clip.hidden = !ok; });
  const vbtn = h('button', { type: 'button', class: 'vbtn', 'aria-label': 'Talk hands-free', on: { click: () => { dict.cancel(); startVoice(sec, thread); } } }, h('span', null, ic('wave', 22, 2)));
  const form = h('form', { class: 'bar', on: { submit: e => { e.preventDefault(); sendTyped(input, send, thread, att); } } },
    clip, h('div', { class: 'field' }, input, dict, send), vbtn);
  const att = attachments({ field: input, form, toast, onChange: () => { send.hidden = !input.value.trim() && !att.count; } });
  form.prepend(att.tray);
  const menuSlot = h('div');
  const picker = h('button', { class: 'picker', type: 'button', 'aria-haspopup': 'menu', on: { click: () => togglePicker(menuSlot) } }, chip(t, 'md'),
    h('span', { class: 'pk-t' }, h('span', { class: 'pk-s' }, 'Talking to'), h('span', { class: 'pk-n' }, h('span', null, t.name), ic('down', 14, 2.4))));
  const voice = voicePanel();
  const sec = h('section', { class: 'sheet', role: 'dialog', 'aria-label': `Conversation with ${t.name}` },
    h('div', { class: 'grabber' }),
    h('header', { class: 'sh-head' }, picker, h('button', { class: 'done-btn', type: 'button', on: { click: close } }, 'Done')), menuSlot,
    thread, window.HubFeatures && window.HubFeatures.claude === false ? h('div', { class: 'claude-off', role: 'note' }, `Claude Code isn’t set up on this box, so ${t.name} can’t answer yet. Your messages are kept.`) : null, form, voice.el);
  sec._voice = voice; sec._form = form;
  layer = h('div', { class: 'layer', id: 'convo' }, h('div', { class: 'backdrop', on: { click: close } }), sec);
  document.body.append(layer);
  load(thread);
  offEvents = onEvent('threads', d => { if (!session && (!d || !d.id || d.id === t.thread)) load(thread); });
  if (t.ask) input.set(t.ask);
  if (opts.voice && voiceReady()) startVoice(sec, thread);
  // On a phone the keyboard would cover the choices (type, dictate, live voice), so only focus with a mouse.
  else if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) setTimeout(() => input.focus(), 50);
}

export function close() {
  if (session) { try { session.end(); } catch (e) {} session = null; }
  if (layer) { const d = layer.querySelector('.dict'); if (d && d.cancel) d.cancel(); layer.remove(); }
  layer = null;
  offEvents && offEvents(); offEvents = null;
}

const listOf = r => Array.isArray(r) ? r : r && Array.isArray(r.messages) ? r.messages : [];
let lastMsgs = [];
async function load(thread) {
  const t = target;
  const msgs = listOf(await soft(`/api/threads/${encodeURIComponent(t.thread)}/messages?limit=60`, []));
  if (t !== target || !thread.isConnected) return;
  const shown = msgs.filter(m => { const meta = parseMeta(m); return !(meta && meta.deliver); });   // notes for the agent, not for the owner
  lastMsgs = shown;
  fill(thread, shown.length ? shown.map(m => bubble(m, t, () => load(thread))) : h('div', { class: 'tsep' }, `No messages with ${t.name} yet.`));
  toBottom(thread);   // open at the newest message
  soft(`/api/threads/${encodeURIComponent(t.thread)}/read`, null, { method: 'POST', body: {} });
}

const parseMeta = m => { if (!m.meta || typeof m.meta === 'object') return m.meta || null; try { return JSON.parse(m.meta); } catch (e) { return null; } };
const sizeOf = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : (n || 0) + ' B';

/** An image file message as a thumbnail that opens the full image (null when it isn't a servable image). */
export function imageThumb(meta, text) {
  if (!meta || typeof meta.type !== 'string' || !meta.type.startsWith('image/') || typeof meta.url !== 'string' || !meta.url.startsWith('/api/drop/')) return null;
  const name = String(meta.name || 'Image');
  return h('div', { class: 'thumb-wrap' },
    h('a', { class: 'thumb', href: meta.url, target: '_blank', rel: 'noopener', 'aria-label': `Open ${name}` }, h('img', { src: meta.url, alt: name, loading: 'lazy' })),
    text && text !== meta.name ? h('div', { class: 'f-note' }, String(text)) : null);
}

export function bubble(m, t, refresh) {
  const me = m.role === 'owner';
  if (m.role === 'system') return h('div', { class: 'tsep' }, String(m.text || ''));
  const meta = parseMeta(m);
  let body;
  if ((m.kind === 'proposal' || m.kind === 'question') && meta && m.id) {
    body = card(m, meta, refresh);
  } else if (m.kind === 'file' && meta) {
    const thumb = imageThumb(meta, m.text);
    body = thumb || h('a', { class: 'file', href: typeof meta.url === 'string' && meta.url.startsWith('/api/drop/') ? meta.url : null, target: '_blank', rel: 'noopener' },
      h('div', { class: 'f-top' }, ic('doc', 22, 1.8), h('div', null, h('div', { class: 'f-n' }, String(meta.name || 'File')), h('div', { class: 'f-s' }, sizeOf(meta.size)))),
      m.text && m.text !== meta.name ? h('div', { class: 'f-note' }, String(m.text)) : null);
  } else if (me) body = h('div', { class: 'bub' }, m.via === 'voice' ? ic('mic', 14, 2, 'vv') : null, String(m.text || ''));
  // The agents may format: short paragraphs, lists, **bold**, ### subheadings (core/md.js, text only).
  else body = h('div', { class: 'bub md' }, m.via === 'voice' ? ic('mic', 14, 2, 'vv') : null, md(h, String(m.text || '')));
  return h('div', null,
    h('div', { class: ['msg', me ? 'me' : 'them'] }, me ? null : chip(t, 'sm'), body),
    !me && (m.engine || m.created_at) ? h('div', { class: 'mmeta' }, m.created_at ? fmt.time(m.created_at) : '', mark(m.engine)) : null);
}

/* A Builder question or approval card, with working buttons (the same routes as the project screen). */
const STATE = { approved: 'Approved. They’re on it.', declined: 'You said not now.', merging: 'Merging and running the tests…', merged: 'Merged. The hub is restarting.', failed: 'It didn’t go through.', replaced: 'Replaced by a newer card.' };
function card(m, meta, refresh) {
  const tap = (path, body, btn) => async () => {
    btn.disabled = true;
    try { for (const [p, b] of [].concat(path)) await api(p, { method: 'POST', body: b }); } catch (e) { toast(`Couldn’t do that: ${e.message}`); btn.disabled = false; return; }
    refresh && refresh();
  };
  const button = (label, kind, path, body) => { const b = h('button', { class: ['btn', kind], type: 'button' }, label); b.addEventListener('click', tap(Array.isArray(path) ? path : [[path, body]], null, b)); return b; };
  // Builder questions have their own answer route; Secretary and Study questions answer through the thread
  // (and a button with its own action, like saving a skill draft, does that first).
  const answerButton = (q, o) => {
    if (String(q.thread || '').startsWith('builder:')) return button(o, 'gray', `/api/builder/questions/${q.id}/answer`, { text: o });
    const act = meta.actions && typeof meta.actions[o] === 'string' && meta.actions[o].startsWith('/api/') ? meta.actions[o] : null;
    const ans = [`/api/threads/${encodeURIComponent(q.thread)}/messages/${q.id}/answer`, { text: o, wake: !act }];
    return button(o, 'gray', act ? [[act, {}], ans] : [ans]);
  };
  if (m.kind === 'question') {
    const opts = Array.isArray(meta.options) ? meta.options : [];
    return h('div', { class: 'cv-card' }, h('div', { class: 'cv-q md' }, md(h, String(m.text || ''))),
      meta.detail ? h('small', null, String(meta.detail)) : null,
      meta.answered ? h('small', { class: 'cv-done' }, meta.answer ? `You said: ${meta.answer}` : 'You replied')
        : opts.length ? h('div', { class: 'cv-opts' }, opts.map(o => answerButton(m, String(o))))
        : h('small', null, 'Type your answer below.'));
  }
  const helpers = Array.isArray(meta.helpers) ? meta.helpers : [];
  const state = meta.state || 'pending';
  const merge = meta.type === 'merge';
  return h('div', { class: 'cv-card' }, h('b', null, String(m.text || '')),
    meta.why ? h('small', null, String(meta.why)) : null,
    merge && meta.summary ? h('small', null, String(meta.summary)) : null,
    helpers.map(x => h('div', { class: 'cv-h' }, h('b', null, String(x.name || '')), h('small', null, String(x.role || '')), h('small', null, String(x.task || '')))),
    state === 'pending'
      ? h('div', { class: 'cv-btns' }, button('Not now', 'gray', `/api/builder/proposals/${m.id}/decline`, {}),
          button(merge ? 'Merge and restart' : helpers.length > 1 ? `Approve ${helpers.length}` : 'Approve', 'fill', `/api/builder/proposals/${m.id}/approve`, {}))
      : h('small', { class: 'cv-done' }, (state === 'merged' || state === 'failed') && meta.detail ? String(meta.detail) : STATE[state] || 'Settled.'));
}

async function post(thread, body) {
  return api(`/api/threads/${encodeURIComponent(thread)}/messages`, { method: 'POST', body });
}

async function sendTyped(input, send, thread, att) {
  const text = input.value.trim();
  const files = att ? att.take() : [];
  if (!text && !files.length) return;
  input.set ? input.set('') : (input.value = ''); input.resetDictation && input.resetDictation(); send.hidden = true;
  const t = target;
  if (files.length) {
    // Files first, so the message that wakes the agent finds them already in the thread.
    for (const f of files) thread.append(sendingCard(f));
    thread.scrollTop = thread.scrollHeight;
    const r = await sendFiles(files, destOf(t), { thread: String(t.thread).startsWith('builder:') ? t.thread : undefined, wake: !text });
    if (!r.ok) toast(`${r.failed} file${r.failed > 1 ? 's' : ''} didn’t send. Retry from Drop.`);
  }
  if (!text) return;
  thread.append(bubble({ role: 'owner', text }, t));
  thread.scrollTop = thread.scrollHeight;
  try { await post(t.thread, { text, via: 'typed', wake: true }); }
  catch (e) { toast(e.status === 404 ? 'Conversations aren’t on the box yet' : `Couldn’t send: ${e.message}`); }
}

/* ---------- attachments: paste, drop, paperclip (core/attach.js) ---------- */
/** Where a file sent from this conversation goes: the sector's own folder, or the project (and this thread). */
function destOf(t) {
  if (String(t.thread).startsWith('builder:')) return { kind: 'builder', id: t.thread, label: t.name };
  const sec = sectorOf(t);
  return sec === 'secretary' ? { kind: 'secretary', label: 'Secretary' } : sec === 'study' ? { kind: 'study', label: 'Study' } : { kind: 'inbox', label: 'Inbox' };
}
/** The file as it shows in the thread while it goes up (the real message replaces it on reload). */
export function sendingCard(f) {
  if (/^image\//.test(f.type)) return h('div', { class: 'msg me' }, h('div', { class: 'thumb-wrap' }, h('div', { class: 'thumb sending' }, h('img', { src: URL.createObjectURL(f), alt: f.name }))));
  return h('div', { class: 'msg me' }, h('div', { class: 'file sending' },
    h('div', { class: 'f-top' }, ic('doc', 22, 1.8), h('div', null, h('div', { class: 'f-n' }, f.name), h('div', { class: 'f-s' }, 'Sending…')))));
}

/* ---------- the picker ---------- */
async function togglePicker(slot) {
  if (slot.firstChild) { fill(slot); return; }
  const r = await soft('/api/threads', { threads: [] });
  const threads = Array.isArray(r) ? r : r.threads || [];
  const known = [
    { thread: 'secretary', name: ctxRef ? ctxRef.sectorName('secretary') || 'Secretary' : 'Secretary', chip: 'SE', lead: true, sector: 'secretary' },
    { thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study' },
  ];
  for (const x of threads) if (x.thread && !known.some(k => k.thread === x.thread)) known.push({ thread: x.thread, name: x.title || x.thread, lead: !String(x.thread).includes(':', 8), sector: sectorOf({ thread: x.thread }) });
  const unread = Object.fromEntries(threads.map(x => [x.thread, x.unread || 0]));
  fill(slot, h('div', { class: 'menu', role: 'menu' }, h('div', { class: 'menu-h' }, 'Talk to'),
    known.map(k => h('button', { class: 'mi', type: 'button', role: 'menuitem', on: { click: () => { fill(slot); if (ctxRef) ctxRef.talk(k); else open(k); } } },
      chip(k), h('div', { class: 'mi-b' }, h('div', null, k.name), h('div', { class: 'mi-s' }, unread[k.thread] ? `${unread[k.thread]} unread` : k.thread === target.thread ? 'Here now' : '')),
      k.thread === target.thread ? ic('check', 18, 2.4) : null))));
}

/* ---------- voice mode ---------- */
const voiceReady = () => !!(window.NucVoice && window.NucVoice.available);

function voicePanel() {
  const cap = h('div', { class: 'v-cap', 'aria-live': 'polite' });
  const ring = h('div', { class: 'ring', role: 'button', 'aria-label': 'Send now' }, h('div', { class: 'bars' }, [0, 1, 2, 3, 4, 5, 6].map(() => h('i'))));
  const state = h('div', { class: 'v-state' }, 'Listening');
  const hint = h('div', { class: 'v-hint', hidden: true });
  const rateV = h('span', null, '1.1×');
  const rate = h('div', { class: 'v-rate', role: 'group', 'aria-label': 'Speaking speed' },
    h('button', { type: 'button', 'aria-label': 'Slower', on: { click: () => bump(-0.05) } }, '−'), rateV,
    h('button', { type: 'button', 'aria-label': 'Faster', on: { click: () => bump(0.05) } }, '+'));
  const end = h('button', { class: 'v-end', type: 'button', on: { click: () => endVoice() } }, 'Tap to end');
  const el = h('div', { class: 'voice', hidden: true },
    h('div', { class: 'v-top' }, cap), ring, state, hint,
    h('div', { class: 'v-pwa' }, 'Screen stays awake · Replies play even in Silent mode'),
    h('div', { class: 'v-row' }, end, rate));
  const showRate = () => { const r = window.NucVoice ? window.NucVoice.rate : 1.1; rateV.textContent = (Math.round(r * 100) / 100) + '×'; };
  function bump(d) { if (!window.NucVoice) return; window.NucVoice.setRate(Math.round((window.NucVoice.rate + d) * 100) / 100); showRate(); rate.classList.remove('bump'); void rate.offsetWidth; rate.classList.add('bump'); }
  ring.addEventListener('click', () => { if (session && state.dataset.s === 'listening' && session.endTurn) session.endTurn(); });
  return { el, cap, ring, state, hint, showRate };
}

function hintOnce(v, key, text) {
  if (store.get(key, false)) return;
  store.set(key, true);
  v.hint.textContent = text; v.hint.hidden = false;
  setTimeout(() => { v.hint.hidden = true; }, 4000);
}

function context() {
  const t = target;
  const last = lastMsgs.slice(-8).map(m => `${m.role === 'owner' ? 'The owner' : t.name}: ${String(m.text || '').slice(0, 300)}`).join('\n');
  const screen = document.querySelector('#content .view');
  const onScreen = screen ? screen.innerText.replace(/\s+\n/g, '\n').slice(0, 2200) : '';
  return `The owner is on this screen of the app:\n${onScreen}\n\nRecent messages in this thread:\n${last}`.slice(0, 3000);
}

function startVoice(sec, thread) {
  if (!voiceReady()) { toast(window.NucVoice ? 'Voice is still starting on the box. Try again in a moment.' : 'Voice isn’t available here. Type instead.'); return; }
  if (session) return;
  const v = sec._voice, t = target;
  sec._form.hidden = true; v.el.hidden = false; v.showRate();
  fill(v.cap); v.ring.className = 'ring';
  let live = null, liveText = '';
  const name = t.name;
  const setState = s => {
    v.state.dataset.s = s;
    v.ring.className = 'ring' + (s === 'thinking' ? ' think' : s === 'speaking' ? ' speak' : '');
    v.state.textContent = s === 'listening' ? 'Listening' : s === 'thinking' ? 'Thinking' : s === 'speaking' ? 'Speaking' : '';
    if (s === 'speaking') hintOnce(v, 'hint.talkover', 'Talk over me to interrupt');
    if (s === 'listening') hintOnce(v, 'hint.tapsend', 'Tap the ring to send');
  };
  const sector = sectorOf(t);
  const hubSaves = String(t.thread).startsWith('builder:');   // voice there goes to the thread's Claude, and the hub keeps the exchange
  session = window.NucVoice.start({
    agent: { id: t.thread, name, sector, persona: t.persona || PERSONA[sector] || PERSONA.secretary },
    context: () => t.context ? String(typeof t.context === 'function' ? t.context() : t.context) : context(),
    history: lastMsgs.slice(-12).map(m => ({ role: m.role === 'owner' ? 'user' : 'assistant', text: String(m.text || '') })),
    onState: setState,
    onHeard: text => {
      thread.append(bubble({ role: 'owner', text, via: 'voice' }, t)); thread.scrollTop = thread.scrollHeight;
      fill(v.cap, text); v.cap.classList.remove('reply');
      lastMsgs.push({ role: 'owner', text });
      if (!hubSaves) post(t.thread, { text, via: 'voice', wake: false }).catch(() => {});
    },
    onReply: (text, done) => {
      if (!live) { live = h('div', { class: 'bub live' }); thread.append(h('div', null, h('div', { class: 'msg them' }, chip(t, 'sm'), live))); }
      liveText = text; live.textContent = text; thread.scrollTop = thread.scrollHeight;
      v.cap.textContent = text.split(/(?<=[.!?])\s+/).slice(-2).join(' '); v.cap.classList.add('reply');
      if (done) {
        live.classList.remove('live');
        const meta = h('div', { class: 'mmeta' }, fmt.time(Date.now()), mark(live.dataset.claude ? 'claude' : 'nuc'));
        live.parentNode.parentNode.append(meta);
        if (text.trim()) { lastMsgs.push({ role: 'agent', text }); if (!hubSaves) post(t.thread, { role: 'agent', author: name, text, via: 'voice', wake: false, engine: live.dataset.claude ? 'claude' : 'nuc' }).catch(() => {}); }
        live = null; liveText = '';
        if (hubSaves) setTimeout(() => { if (target === t && thread.isConnected && !live) load(thread); }, 300);   // cards it posted, e.g. a question
      }
    },
    onEscalate: st => {
      if (st === 'asking') v.state.textContent = 'Asking Claude…';
      if (st === 'direct') v.state.textContent = 'Claude is thinking…';   // a Builder thread: they are talking to Claude itself
      if (st === 'answered' && live) live.dataset.claude = '1';
      if (st === 'failed') toast('Claude didn’t answer this time');
    },
    onAction: a => action(a, t),
    onError: msg => toast(String(msg || 'Voice hit a problem')),
    onEnd: reason => { session = null; v.el.hidden = true; sec._form.hidden = false; setSession('playback'); if (reason === 'error') toast('Voice stopped'); },
  });
}

function endVoice() { if (session) { try { session.end(); } catch (e) {} } }

/* The voice agent's page tools. Return {ok} so it tells the owner the truth. */
async function action(a, t) {
  try {
    if (a.type === 'add_task') {
      const body = { title: String(a.title || '').slice(0, 200), sector: ['secretary', 'study', 'builder'].includes(sectorOf(t)) ? sectorOf(t) : 'secretary', source: 'voice', engine: 'nuc' };
      if (!body.title) return { ok: false, reason: 'no title' };
      if (a.when === 'today') body.due_date = fmt.today();
      else if (a.when === 'tomorrow') body.due_date = fmt.addDays(fmt.today(), 1);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(a.when || '')) body.due_date = a.when;
      const days = Number(a.within_days || a.window_days) || windowDays(a.window || a.within);
      if (days && !body.due_date) { body.window_start = fmt.today(); body.window_end = fmt.addDays(fmt.today(), days); }
      if (Array.isArray(a.needs)) body.needs = a.needs.filter(n => ['home', 'out', 'campus', 'car', 'computer', 'quiet', 'daylight'].includes(n));
      if (a.duration_min) body.duration_min = Math.round(Number(a.duration_min)) || undefined;
      if (a.urgent) body.priority = 'urgent';
      if (a.note) body.note = String(a.note).slice(0, 2000);
      const task = await api('/api/tasks', { method: 'POST', body });
      toast(`Added by ${t.name}`, { undo: () => api(`/api/tasks/${task.id}/undo`, { method: 'POST', body: {} }).then(() => toast('Removed')) });
      return { ok: true };
    }
    if (a.type === 'rate') { toast(`Speaking at ${a.value}×`); if (layer) { const v = layer.querySelector('.sheet')._voice; v && v.showRate(); } return { ok: true }; }
    if (a.type === 'request') { toast('Sent to the app project'); return { ok: true }; }
    return { ok: false, reason: 'not something this page can do' };
  } catch (e) {
    return { ok: false, reason: e.status === 404 ? 'to-dos aren’t on the box yet' : e.message };
  }
}
/** "within 2 weeks" / "in the next 10 days" / "this month" -> days. */
export function windowDays(s) {
  if (!s) return 0;
  const x = String(s).toLowerCase();
  const n = Number((x.match(/(\d+)/) || [])[1]) || (/\b(a|one)\b/.test(x) ? 1 : /\btwo\b/.test(x) ? 2 : /\bthree\b/.test(x) ? 3 : 0);
  if (/week/.test(x)) return (n || 1) * 7;
  if (/month/.test(x)) return (n || 1) * 30;
  if (/day/.test(x)) return n || 1;
  return 0;
}
