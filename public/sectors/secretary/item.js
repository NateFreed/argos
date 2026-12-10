/* The item detail sheet (email, to-do, deadline) and the add-a-to-do sheet.
   Drafts never send: Open in Mail (a compose window the owner sends themselves), Copy, Edit (then Save to
   Drafts in that account, POST /api/mail/drafts) and Later. No Send button anywhere. */
import { fill } from '/core/dom.js';
import * as fmt from '/core/fmt.js';
import { PRI_WORD, local, markDone, markNotDone, windowLine, needsOf } from './data.js';
import { laterSheet } from './today.js';

const NEEDS = ['home', 'out', 'campus', 'car', 'computer', 'quiet', 'daylight'];
const NEEDS_WORD = { home: 'At home', out: 'Out', campus: 'On campus', car: 'Car', computer: 'Computer', quiet: 'Quiet', daylight: 'Daylight' };
const accountWord = (a, accounts) => a === 'school' ? 'School' : a === 'family' ? 'Family' : a === 'gmail' ? 'Personal' : (accounts || []).find(x => x.id === a)?.label || a || '';

export function openItem(r, ctx, reload, data) {
  if (r.kind === 'mail') return mailSheet(r, ctx, reload, data);
  if (r.kind === 'deadline') return deadlineSheet(r, ctx, reload);
  return taskSheet(r, ctx, reload);
}

const chips = (ctx, r) => ctx.h('div', { class: 'd-chips' },
  r.done ? ctx.h('span', { class: 'chip later' }, 'Done') : ctx.h('span', { class: ['chip', r.pri] }, PRI_WORD[r.pri] || 'Whenever'),
  r.fresh ? ctx.h('span', { class: 'chip new' }, 'New') : null);

function askAbout(r, ctx, close) {
  return ctx.h('button', { class: 'txt-btn ask-about', type: 'button', on: { click: () => { local.ask(r.key); close(); ctx.talk({ thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, ask: `About “${r.title}”: ` }); } } },
    ctx.ic('ask', 16, 2), ' Ask the Secretary about it');
}

/* ---------- email ---------- */
async function mailSheet(r, ctx, reload, data) {
  const { h, ic, fmt } = ctx;
  const m0 = r.mail || {};
  const body = h('div');
  const s = ctx.sheet({ title: 'Email', body });
  const render = (m, draftText) => {
    const from = m.from ? (m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address) : '';
    const acct = accountWord(m.account, data && data.accounts);
    const draftAcct = m.account === 'family' ? 'Personal' : acct;
    let text = draftText || '';
    const draft = h('div', { class: 'draft', id: 'draft' }, text || '');
    if (!text) draft.classList.add('draft-empty');
    const replyTo = (m.replyTo && m.replyTo[0]) || m.from || {};
    const mailto = () => `mailto:${encodeURIComponent(replyTo.address || '')}?subject=${encodeURIComponent(/^re:/i.test(m.subject || '') ? m.subject : 'Re: ' + (m.subject || ''))}&body=${encodeURIComponent(text)}`;
    const editBtn = h('button', { class: 'btn gray', type: 'button' }, ic('pencil', 18, 2), 'Edit');
    editBtn.addEventListener('click', () => {
      if (draft.isContentEditable) {
        text = draft.innerText.trim();
        draft.contentEditable = 'false';
        fill(editBtn, ic('pencil', 18, 2), 'Edit');
        if (!text) return;
        ctx.api('/api/mail/drafts', { method: 'POST', body: { itemId: m.id, text } })
          .then(x => ctx.toast(`Saved to Drafts in ${accountWord(x.account, data && data.accounts) || draftAcct}`))
          .catch(e => ctx.toast(e.status === 503 ? 'The mail service isn’t answering; kept here for now' : `Couldn’t save the draft: ${e.message}`));
      } else {
        draft.contentEditable = 'true'; draft.classList.remove('draft-empty'); draft.focus();
        fill(editBtn, ic('check', 18, 2), 'Save to Drafts');
      }
    });
    const marks = [m.triage && m.triage.by === 'claude' ? ctx.mark('claude', { verb: 'ranked it' }) : ctx.mark('nuc', { verb: 'Sorted' })];
    const PRI_MAIL = { high: 'High', normal: 'Normal', low: 'Low' };
    const seg = h('div', { class: 'seg seg-in' }, ['high', 'normal', 'low'].map(p => h('button', { type: 'button', class: m.priority === p ? 'on' : null, on: { click: async e => {
      try { await ctx.api(`/api/mail/items/${m.id}/feedback`, { method: 'POST', body: { priority: p } }); seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === e.currentTarget)); ctx.toast(`Noted: ${PRI_MAIL[p].toLowerCase()} from now on for mail like this`); reload && reload(); }
      catch (err) { ctx.toast(`Couldn’t change it: ${err.message}`); }
    } } }, PRI_MAIL[p])));
    fill(body, 
      chips(ctx, r),
      h('h2', { class: 'd-t' }, m.subject || r.title),
      h('p', { class: 'd-meta' }, `${fmt.ago(m.receivedAt || r.created || Date.now())}${m.needsReply ? ' · needs a reply' : ''}`),
      h('div', { class: 'group d-mail' },
        h('div', { class: 'li' }, h('span', { class: 'k' }, 'From'), h('div', { class: 'li-b' }, h('div', null, from))),
        h('div', { class: 'li' }, h('span', { class: 'k' }, 'To'), h('div', { class: 'li-b' }, h('div', null, acct), m.account === 'family' ? h('div', { class: 'sub' }, 'Forwarded into Personal') : null), h('span', { class: 'atag' }, acct))),
      m.summary ? h('p', { class: 'd-sum' }, m.summary) : null,
      m.why ? h('p', { class: 'd-meta d-why' }, `Why ${PRI_WORD[r.pri] ? PRI_WORD[r.pri].toLowerCase() : 'this priority'}: ${m.why}`) : null,
      h('div', { class: 'd-lbl' }, 'Priority'), seg,
      m.needsReply || text ? [
        h('div', { class: 'd-lbl' }, text ? `Draft reply · saved to Drafts in ${draftAcct}` : 'Your reply'),
        draft,
        h('p', { class: 'foot' }, text ? 'The Secretary drafts but never sends. Send it from Mail.' : 'No draft yet. Write one here (Edit), or ask the Secretary for one. Nothing is ever sent from this app.'),
      ] : null,
      m.body && m.body.text ? [h('div', { class: 'd-lbl' }, 'The email'), h('div', { class: 'mail-body' }, String(m.body.text).slice(0, 6000))] : null,
      h('div', { class: 'd-marks' }, marks.map(x => x && h('div', { class: 'mkline' }, x))),
      h('div', { class: 'd-acts' },
        h('a', { class: 'btn fill', href: '#', on: { click: e => { e.preventDefault(); location.href = mailto(); } } }, ic('mail', 18, 2), 'Open in Mail'),
        h('button', { class: 'btn gray', type: 'button', on: { click: async () => { text = draft.isContentEditable ? draft.innerText.trim() : text; if (!text) { ctx.toast('Nothing to copy yet'); return; } try { await navigator.clipboard.writeText(text); ctx.toast('Copied'); } catch (e) { ctx.toast('Couldn’t copy'); } } } }, ic('copy', 18, 2), 'Copy'),
        editBtn,
        h('button', { class: 'btn gray', type: 'button', on: { click: () => { s.close(); laterSheet(r, ctx, reload || (() => {})); } } }, 'Later'),
        r.done ? null : h('button', { class: 'btn gray', type: 'button', on: { click: async () => { const undo = await markDone(r); s.close(); ctx.toast('Marked done', { undo: async () => { await undo(); reload && reload(); } }); reload && reload(); } } }, ic('check', 18, 2), 'Done')),
      !text && m.needsReply ? h('button', { class: 'txt-btn ask-about', type: 'button', on: { click: () => { s.close(); local.ask(r.key); ctx.talk({ thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, ask: `Draft a reply to ${m.from && (m.from.name || m.from.address) || 'this'} about “${m.subject || ''}”` }); } } }, ic('pencil', 16, 2), ' Ask the Secretary for a draft') : askAbout(r, ctx, s.close));
  };
  render(m0, null);
  const [full, draftText] = await Promise.all([
    ctx.soft('/api/mail/items/' + r.id, null),
    findDraft(ctx, r.id),
  ]);
  if (s.layer.isConnected) render(full || m0, draftText);
}

/** A draft the Secretary wrote for this email: a message in its thread with meta {mail_id, draft}. */
async function findDraft(ctx, mailId) {
  const r = await ctx.soft('/api/threads/secretary/messages?limit=100', []);
  const msgs = Array.isArray(r) ? r : r && Array.isArray(r.messages) ? r.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    let meta = msgs[i].meta;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
    if (meta && String(meta.mail_id ?? meta.mailId) === String(mailId) && typeof meta.draft === 'string') return meta.draft;
  }
  return null;
}

/* ---------- deadline (imported, from email, added by hand) ---------- */
function deadlineSheet(r, ctx, reload) {
  const { h, ic } = ctx;
  const d = r.deadline || {};
  const s = ctx.sheet({
    title: d.courseName || 'Deadline',
    body: h('div', null, chips(ctx, r), h('h2', { class: 'd-t' }, r.title), h('p', { class: 'd-meta' }, r.meta),
      d.details && d.details.description ? h('p', { class: 'd-sum' }, String(d.details.description).slice(0, 1500)) : null,
      d.url ? h('p', { class: 'd-meta' }, h('a', { class: 'link', href: d.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open it ›')) : null,
      h('div', { class: 'd-marks' }, h('div', { class: 'mkline' }, ctx.mark('nuc', { verb: 'Collected' })), d.provenance ? h('div', { class: 'mkline' }, ic('school', 14, 2), d.provenance) : null),
      askAbout(r, ctx, () => s.close())),
    actions: r.done
      ? [{ label: 'Mark not done', kind: 'gray', run: () => markNotDone(r).then(() => { ctx.toast('Marked not done'); reload && reload(); }) }]
      : [{ label: 'Mark done', kind: 'fill', icon: 'check', run: () => markDone(r).then(undo => { ctx.toast('Marked done · its reminders stop', { undo: async () => { await undo(); reload && reload(); } }); reload && reload(); }).catch(e => ctx.toast(`Couldn’t mark it: ${e.message}`)) },
         { label: 'Later', kind: 'gray', run: () => laterSheet(r, ctx, reload || (() => {})) }],
  });
  s.body.append(h('p', { class: 'foot' }, 'Mark done stops its reminders, including the 8 PM one the evening before.'));
}

/* ---------- to-do ---------- */
function taskSheet(r, ctx, reload) {
  const { h, ic, fmt } = ctx;
  const t = r.task || {};
  const needs = needsOf(t);
  const wl = windowLine({ ...t, needs });
  const planned = !!t.scheduled_start;
  const move = h('input', { type: 'datetime-local', class: 'dt-in', 'aria-label': 'Move it to', value: planned ? localInput(t.scheduled_start) : '' });
  const kids = [
    chips(ctx, r), h('h2', { class: 'd-t' }, r.title),
    h('p', { class: 'd-meta' }, [t.due_date ? `Due ${fmt.dayLabel(t.due_date)}${t.due_time ? ' at ' + t.due_time.slice(0, 5) : ''}` : null, t.course].filter(Boolean).join(' · ') || (wl ? '' : 'No date')),
    wl ? h('p', { class: 'd-meta d-window' }, ic(planned ? 'cal' : 'clock', 16, 2), ' ', wl) : null,
    needs.length ? h('div', { class: 'd-chips' }, needs.map(n => h('span', { class: 'stag' }, NEEDS_WORD[n] || n))) : null,
    t.note ? h('p', { class: 'd-sum' }, t.note) : null,
    t.units_total ? h('div', { class: 'tb-row' }, h('span', null, `${t.units_done || 0} of ${t.units_total} ${t.unit || ''}`)) : null,
    t.est_min_low ? h('p', { class: 'd-sug' }, ic('clock', 18), h('span', null, `About ${t.est_min_low}${t.est_min_high && t.est_min_high !== t.est_min_low ? '–' + t.est_min_high : ''} min`)) : null,
    planned ? h('div', { class: 'group set' }, h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'Move it to'), move)) : null,
    planned ? h('p', { class: 'foot' }, t.scheduled_by === 'owner' ? 'You placed it, so the planner leaves it there.' : 'The planner placed it in a free stretch where you’ll be. Move it and it stays where you put it.') : null,
    h('div', { class: 'd-marks' },
      t.source ? h('div', { class: 'mkline' }, ic(t.source === 'mail' ? 'mail' : t.source === 'calendar' ? 'cal' : t.source === 'voice' ? 'mic' : 'list', 14, 2), ({ owner: 'You added it', voice: 'Added by voice', mail: 'From an email', calendar: 'From the calendar', agent: 'An agent added it' })[t.source] || '') : null,
      r.engine ? h('div', { class: 'mkline' }, ctx.mark(r.engine, { verb: r.engine === 'claude' ? 'decided' : 'Handled' })) : null),
  ];
  const s = ctx.sheet({ title: 'To-do', body: h('div', null, kids) });
  const patch = async (body, msg) => {
    try { await ctx.api(`/api/tasks/${r.id}`, { method: 'PATCH', body }); ctx.toast(msg, { undo: async () => { await ctx.api(`/api/tasks/${r.id}/undo`, { method: 'POST', body: {} }); reload && reload(); } }); reload && reload(); }
    catch (e) { ctx.toast(e.status === 404 ? 'To-dos aren’t on the box yet' : `Couldn’t change it: ${e.message}`); }
  };
  move.addEventListener('change', () => {
    if (!move.value) return;
    const [dd, tt] = move.value.split('T');
    const start = dd && tt ? fmt.instant(dd, Number(tt.slice(0, 2)) * 60 + Number(tt.slice(3, 5))) : NaN;
    if (!Number.isFinite(start)) return;
    const len = t.scheduled_end && t.scheduled_start ? Date.parse(t.scheduled_end) - Date.parse(t.scheduled_start) || (t.duration_min || 30) * 60000 : (t.duration_min || 30) * 60000;
    patch({ scheduled_start: start, scheduled_end: start + len, scheduled_by: 'owner' }, 'Moved');
  });
  const acts = h('div', { class: 'd-acts' },
    r.done
      ? h('button', { class: 'btn gray', type: 'button', on: { click: () => markNotDone(r).then(() => { s.close(); ctx.toast('Marked not done'); reload && reload(); }) } }, 'Mark not done')
      : h('button', { class: 'btn fill', type: 'button', on: { click: () => markDone(r).then(undo => { s.close(); ctx.toast('Marked done', { undo: async () => { await undo(); reload && reload(); } }); reload && reload(); }).catch(e => ctx.toast(e.status === 404 ? 'To-dos aren’t on the box yet' : `Couldn’t mark it: ${e.message}`)) } }, ic('check', 18, 2), 'Mark done'),
    r.done ? null : h('button', { class: 'btn gray', type: 'button', on: { click: () => { s.close(); laterSheet(r, ctx, reload || (() => {})); } } }, 'Later'),
    planned ? h('button', { class: 'btn gray', type: 'button', on: { click: () => { s.close(); patch({ scheduled_start: null, scheduled_end: null }, 'Not then. The planner will find another time'); } } }, 'Not then') : null);
  s.body.append(acts, askAbout(r, ctx, s.close), r.done ? null : h('p', { class: 'foot' }, 'Mark done stops its reminders.'));
}
/* The input shows the hub's wall-clock time (what the rest of the app shows), whatever the device's zone. */
const localInput = v => { const m = fmt.minOf(v); return `${fmt.dateOf(v)}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };

/* ---------- adding a to-do ---------- */
export function addTaskSheet(ctx, reload, preset = {}) {
  const { h, ic, fmt } = ctx;
  const title = h('input', { class: 'f-in', placeholder: 'What needs doing?', 'aria-label': 'To-do', value: preset.title || '', maxlength: 300, autocomplete: 'off' });
  const WHEN = [['today', 'Today'], ['tomorrow', 'Tomorrow'], ['date', 'On a date'], ['window', 'Sometime within…'], ['none', 'No date']];
  let when = preset.when || 'today';
  const date = h('input', { type: 'date', class: 'f-in', 'aria-label': 'Date', value: fmt.addDays(fmt.today(), 1) });
  const windowSel = h('select', { class: 'f-in', 'aria-label': 'Within' }, [['7', 'the next week'], ['14', 'the next 2 weeks'], ['30', 'the next month']].map(([v, l]) => h('option', { value: v, selected: v === '14' }, l)));
  const dur = h('select', { class: 'f-in', 'aria-label': 'How long' }, [['', 'Not sure'], ['15', '15 min'], ['30', '30 min'], ['60', '1 hour'], ['120', '2 hours'], ['180', '3 hours']].map(([v, l]) => h('option', { value: v }, l)));
  const picked = new Set(preset.needs || []);
  const needs = h('div', { class: 'need-row' }, NEEDS.map(n => h('button', { type: 'button', class: ['need', picked.has(n) && 'on'], 'aria-pressed': String(picked.has(n)), on: { click: e => {
    if (picked.has(n)) picked.delete(n); else picked.add(n);
    e.currentTarget.classList.toggle('on', picked.has(n)); e.currentTarget.setAttribute('aria-pressed', String(picked.has(n)));
  } } }, NEEDS_WORD[n])));
  let urgent = false;
  const urgentSw = h('button', { class: 'sw-t off', role: 'switch', 'aria-checked': 'false', 'aria-label': 'Urgent', type: 'button', on: { click: e => { urgent = !urgent; e.currentTarget.classList.toggle('off', !urgent); e.currentTarget.setAttribute('aria-checked', String(urgent)); } } });
  const note = h('input', { class: 'f-in', placeholder: 'Note (optional)', 'aria-label': 'Note', maxlength: 1000, autocomplete: 'off' });
  const dateRow = h('div', { class: 'li', hidden: when !== 'date' }, h('div', { class: 'li-b' }, 'Date'), date);
  const winRow = h('div', { class: 'li', hidden: when !== 'window' }, h('div', { class: 'li-b' }, 'Within'), windowSel);
  const seg = h('div', { class: 'seg seg-5' }, WHEN.map(([k, l]) => h('button', { type: 'button', class: when === k ? 'on' : null, on: { click: e => {
    when = k; seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === e.currentTarget));
    dateRow.hidden = k !== 'date'; winRow.hidden = k !== 'window';
  } } }, l)));
  const body = h('div', null,
    h('div', { class: 'group set' }, h('div', { class: 'li' }, title)),
    h('div', { class: 'd-lbl' }, 'When'), seg,
    h('div', { class: 'group set' }, dateRow, winRow,
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, 'How long'), dur),
      h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, 'Urgent'), h('div', { class: 'sub' }, 'Red: act today')), urgentSw),
      h('div', { class: 'li' }, note)),
    h('div', { class: 'd-lbl' }, 'Needs'), needs,
    h('p', { class: 'foot' }, 'With a window, the planner finds a free stretch where you’ll be at the right place, and shows it as “Planned”.'));
  const s = ctx.sheet({
    title: 'New to-do', body, closeLabel: 'Add',
    left: { label: 'Cancel', run: close => { cancelled = true; close(); } },
    onClose: () => { if (!cancelled) submit(); },
  });
  let cancelled = false;
  setTimeout(() => title.focus(), 60);
  async function submit() {
    const t = title.value.trim();
    if (!t) return;
    const b = { title: t, sector: 'secretary', source: 'owner', priority: urgent ? 'urgent' : undefined };
    if (when === 'today') b.due_date = fmt.today();
    else if (when === 'tomorrow') b.due_date = fmt.addDays(fmt.today(), 1);
    else if (when === 'date' && date.value) b.due_date = date.value;
    else if (when === 'window') { b.window_start = fmt.today(); b.window_end = fmt.addDays(fmt.today(), Number(windowSel.value)); }
    if (dur.value) b.duration_min = Number(dur.value);
    if (picked.size) b.needs = [...picked];
    if (note.value.trim()) b.note = note.value.trim();
    try {
      const task = await ctx.api('/api/tasks', { method: 'POST', body: b });
      ctx.toast('Added', { undo: async () => { if (task && task.id) await ctx.api(`/api/tasks/${task.id}`, { method: 'DELETE' }); reload && reload(); } });
      reload && reload();
    } catch (e) { ctx.toast(e.status === 404 ? 'To-dos aren’t on the box yet' : `Couldn’t add it: ${e.message}`); }
  }
  return s;
}
