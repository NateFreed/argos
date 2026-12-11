/* The Secretary's data on Today: tasks (/api/tasks), triaged mail (/api/mail/items), deadlines
   (/api/deadlines/upcoming), calendar suggestions and invite questions, turned into one list of
   rows, sorted into New / On your radar / Off your radar / Done today by the radar rule
   (APP-DESIGN.md, item 3):
     an item shows only if it's due soon, the planner put work on today, it needs a decision
     soon, or the owner asked about it. Everything else stays findable, off the radar.
   Mail Done is kept on the hub (POST /api/mail/items/:id/done), so every device and the
   Secretary see it; the hub also marks a security notice or login code done once the owner has opened
   it in Mail. Read mail isn't New. Later for mail is still kept on this device. */
import { soft, api } from '/core/api.js';
import * as fmt from '/core/fmt.js';
import { store } from '/core/dom.js';

export const PRI_WORD = { urgent: 'Reply or act today', soon: 'This week', later: 'Whenever' };
const DUE_SOON_DAYS = 2;          // "due soon" for the radar
const NEW_MAIL_DAYS = 3;          // mail this recent can be New
const RADAR_MAIL_DAYS = 10;       // a reply still waiting this long stays on the radar

const list = (r, k) => Array.isArray(r) ? r : r && Array.isArray(r[k]) ? r[k] : [];

/* ---------- this device's state for things the hub doesn't track yet ---------- */
export const local = {
  get seen() { return new Set(store.get('sec.seen', [])); },
  markSeen(keys) { const s = this.seen; keys.forEach(k => s.add(k)); store.set('sec.seen', [...s].slice(-800)); },
  get asked() { return store.get('sec.asked', {}); },              // key -> date asked
  ask(key) { const a = this.asked; a[key] = fmt.today(); store.set('sec.asked', a); },
  get mailDone() { return store.get('sec.mailDone', {}); },         // mail id -> ms
  setMailDone(id, on) { const d = this.mailDone; if (on) d[id] = Date.now(); else delete d[id]; store.set('sec.mailDone', d); },
  get later() { return store.get('sec.later', {}); },               // key -> 'YYYY-MM-DD' (hidden until then)
  setLater(key, date) { const l = this.later; if (date) l[key] = date; else delete l[key]; store.set('sec.later', l); },
  get askLater() { return store.get('sec.askLater', {}); },         // suggestion/question key -> date
  setAskLater(key, date) { const l = this.askLater; if (date) l[key] = date; else delete l[key]; store.set('sec.askLater', l); },
};

/* ---------- rows ---------- */
/** Colour for a due date: only overdue is red; everything due today shares one colour, whether or not it has a time. */
export function datePri(date) {
  const n = fmt.daysBetween(fmt.today(), date);
  return n < 0 ? 'urgent' : n <= 6 ? 'soon' : 'later';
}
export function taskPri(t) {
  if (t.due_date) { const n = fmt.daysBetween(fmt.today(), t.due_date); if (n <= 0) return n < 0 ? 'urgent' : 'soon'; }
  if (t.priority === 'urgent') return 'urgent';
  if (t.priority === 'week') return 'soon';
  if (t.priority === 'whenever') return 'later';
  if (t.due_date) return datePri(t.due_date);
  return 'later';
}
export function dueLabel(date, time) {
  if (!date) return '';
  const n = fmt.daysBetween(fmt.today(), date);
  if (n < 0) return 'Overdue';
  const d = fmt.dayLabel(date);
  return time && n === 0 ? fmt.t12(Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))) : d;
}
const timeOf = hhmm => /^\d{1,2}:\d{2}/.test(hhmm || '') ? Number(hhmm.split(':')[0]) * 60 + Number(hhmm.split(':')[1].slice(0, 2)) : null;

/** "Sometime by Fri 19th" for a flexible task; "Planned Sat 10:00 · at home" when the planner placed it. */
export function windowLine(t) {
  const out = [];
  if (t.scheduled_start) {
    const d = fmt.dateOf(t.scheduled_start);
    const place = Array.isArray(t.needs) ? t.needs.find(n => n === 'home' || n === 'campus' || n === 'out') : null;
    out.push(`Planned ${fmt.dayLabel(d) === 'Today' ? 'today' : fmt.wd(d)} ${fmt.time(t.scheduled_start)}${place ? ' · ' + (place === 'home' ? 'at home' : place === 'campus' ? 'on campus' : 'out') : ''}`);
  } else if (t.window_end) out.push(`Sometime by ${fmt.dayOrd(t.window_end)}`);
  return out.join(' · ');
}
export const needsOf = t => Array.isArray(t.needs) ? t.needs : typeof t.needs === 'string' && t.needs ? (() => { try { return JSON.parse(t.needs); } catch (e) { return t.needs.split(',').map(s => s.trim()).filter(Boolean); } })() : [];

function taskRow(t) {
  const meta = [];
  if (t.course) meta.push(t.course);
  const wl = windowLine({ ...t, needs: needsOf(t) });
  if (wl) meta.push(wl);
  else if (t.due_date) meta.push(`Due ${fmt.dayLabel(t.due_date)}${t.due_time ? ' ' + fmt.t12(timeOf(t.due_time)) : ''}`);
  if (t.units_total) meta.push(`${t.units_done || 0} of ${t.units_total} ${t.unit || ''}`.trim());
  if (t.note && !meta.length) meta.push(t.note);
  return {
    key: 't:' + t.id, kind: 'task', id: t.id, title: t.title || 'To-do', meta: meta.join(' · '),
    pri: taskPri(t), dueDate: t.window_end && !t.due_date ? t.window_end : t.due_date || null,
    dueL: t.scheduled_start ? fmt.dayLabel(fmt.dateOf(t.scheduled_start)) : dueLabel(t.due_date, t.due_time) || (t.window_end ? 'By ' + fmt.wd(t.window_end) : ''),
    engine: t.engine || null, created: t.created_at || 0, done: t.status === 'done', doneAt: t.done_at || null,
    scheduledToday: t.scheduled_start ? fmt.dateOf(t.scheduled_start) === fmt.today() : false,
    decision: t.kind === 'decision' || t.kind === 'question' || t.source === 'agent' && t.priority === 'urgent',
    sourceIsOwner: t.source === 'owner' || t.source === 'voice',
    needs: needsOf(t), task: t,
  };
}

const NOTE_DAYS = 3;   // FYI lines stay on Today this long unless they dismisse them
const ACCOUNT_WORD = { school: 'School', gmail: 'Personal', personal: 'Personal', family: 'Family' };
export const accountWord = (a, accounts) => ACCOUNT_WORD[a] || (accounts && accounts.find(x => x.id === a)?.label) || a || '';

function mailRow(m) {
  const pri = m.priority === 'high' ? 'urgent' : m.needsReply ? 'soon' : 'later';
  const from = m.from && (m.from.name || m.from.address) || 'Someone';
  const days = Math.floor((Date.now() - (m.receivedAt || 0)) / 86400000);
  const seen = m.inInbox === false ? 'Archived in Mail' : m.read === true ? 'Read' : '';
  const meta = [m.summary || m.subject || '', seen, days >= 1 ? `waiting ${days} day${days === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  return {
    key: 'm:' + m.id, kind: 'mail', id: m.id, title: (m.needsReply ? 'Reply to ' : '') + from, meta,
    pri, dueDate: pri === 'urgent' ? fmt.today() : null, dueL: pri === 'urgent' ? 'Today' : '',
    engine: m.triage && m.triage.by === 'claude' ? 'claude' : m.triage && (m.triage.by === 'local' || m.triage.by === 'nuc') ? 'nuc' : null,
    created: m.receivedAt || 0, acct: m.account, mail: m, decision: !!m.needsReply,
    seenInMail: m.read === true || m.inInbox === false,
  };
}

function deadlineRow(d) {
  const date = d.date || (d.start ? fmt.dateOf(d.start) : null);
  const n = date ? fmt.daysBetween(fmt.today(), date) : 99;
  return {
    key: 'd:' + d.id, kind: 'deadline', id: d.id, title: d.courseName ? `${d.courseName}: ${d.title}` : d.title || 'Deadline',
    meta: [`Due ${date ? fmt.dayLabel(date) : ''}${!d.allDay && d.start ? ' ' + fmt.time(d.start) : ''}`, d.provenance ? d.provenance.split(' · ')[0] : ''].filter(Boolean).join(' · '),
    pri: date ? datePri(date) : 'later', dueDate: date, dueL: dueLabel(date),
    engine: 'nuc', created: 0, done: !!(d.done || d.doneAt), deadline: d,
  };
}

/** Everything Today needs, fetched in parallel; missing routes give empty lists. */
export async function loadToday() {
  const since = Date.now() - 14 * 86400000;
  const [open, done, mail, dl, sug, qs, accounts] = await Promise.all([
    soft('/api/tasks?status=open&sector=secretary&limit=300', []),
    soft('/api/tasks?status=done&limit=100', []),
    soft('/api/mail/items?limit=80', { items: [] }),
    soft('/api/deadlines/upcoming?days=30', { deadlines: [] }),
    soft('/api/calendar/suggestions', { suggestions: [] }),
    soft('/api/calendar/questions', { questions: [] }),
    soft('/api/mail/accounts', { accounts: [] }),
  ]);
  const tasks = list(open, 'tasks').map(taskRow);
  const taskMail = new Set(list(open, 'tasks').concat(list(done, 'tasks')).filter(t => t.source === 'mail' && t.source_ref).map(t => String(t.source_ref)));
  const mailItems = list(mail, 'items').filter(m => !m.bulk && (m.receivedAt || 0) > since && !taskMail.has(String(m.id)));
  const deadlines = list(dl, 'deadlines');
  return {
    tasks, doneTasks: list(done, 'tasks').map(taskRow).filter(t => t.doneAt && fmt.dateOf(t.doneAt) === fmt.today()),
    mail: mailItems, deadlines, accounts: list(accounts, 'accounts'),
    suggestions: list(sug, 'suggestions').filter(s => !s.date || s.date >= fmt.today()),
    questions: list(qs, 'questions'),
    tasksMissing: open === null || (Array.isArray(open) && open.length === 0 && false),
  };
}

/** Sorts the data into Today's sections. */
export function sections(d) {
  const today = fmt.today();
  const seen = local.seen, asked = local.asked, mailDone = local.mailDone, later = local.later;
  const stamp = `${today}T${String(Math.floor(fmt.minOf(Date.now()) / 60)).padStart(2, '0')}:${String(fmt.minOf(Date.now()) % 60).padStart(2, '0')}`;
  const hidden = k => later[k] && later[k] > stamp;   // 'YYYY-MM-DD' hides until that day; 'YYYY-MM-DDTHH:MM' until then
  const rows = [];
  for (const t of d.tasks) if (!hidden(t.key)) rows.push(t);
  for (const x of d.deadlines) { const r = deadlineRow(x); if (!r.done && !hidden(r.key)) rows.push(r); }
  const waiting = [], canWait = [], doneMail = [], notes = [];
  for (const m of d.mail) {
    const r = mailRow(m);
    const doneAt = m.doneAt || mailDone[m.id];
    if (doneAt) {
      const how = m.doneAt && m.doneBy === 'read' ? (m.inInbox === false ? 'Archived in Mail' : 'Opened in Mail') : m.doneAt && m.doneBy === 'replied' ? 'Replied' : 'Done';
      if (fmt.dateOf(doneAt) === today) doneMail.push({ ...r, done: true, meta: `${how} · ${fmt.time(doneAt)}` });
      continue;
    }
    if (hidden(r.key)) continue;
    // FYI mail (a payment came in, a confirmation): a line in Notes, not a thing to do.
    if (m.category === 'fyi' && !m.needsReply) { if (Date.now() - (m.receivedAt || 0) < NOTE_DAYS * 86400000) notes.push(r); continue; }
    if (m.priority === 'high' || m.needsReply) waiting.push(r); else canWait.push(r);
  }
  const fresh = r => !seen.has(r.key) && (r.kind === 'mail' ? !r.seenInMail && Date.now() - r.created < NEW_MAIL_DAYS * 86400000 : r.kind === 'task' ? !r.sourceIsOwner && Date.now() - r.created < 2 * 86400000 : false);
  const all = [...rows, ...waiting];
  const New = [], on = [], off = [];
  const soon = r => r.dueDate && fmt.daysBetween(today, r.dueDate) <= DUE_SOON_DAYS;
  for (const r of all) {
    r.fresh = fresh(r);
    if (r.fresh) { New.push(r); continue; }
    const why = soon(r) ? 'due' : r.scheduledToday ? 'planned' : r.decision && (r.kind !== 'mail' || Date.now() - r.created < RADAR_MAIL_DAYS * 86400000) ? 'decision' : asked[r.key] ? 'asked' : null;
    if (why) { r.radar = why; on.push(r); } else off.push(r);
  }
  const byDue = (a, b) => (a.dueDate || '9999') < (b.dueDate || '9999') ? -1 : (a.dueDate || '9999') > (b.dueDate || '9999') ? 1 : ({ urgent: 0, soon: 1, later: 2 }[a.pri] - { urgent: 0, soon: 1, later: 2 }[b.pri]) || b.created - a.created;
  New.sort(byDue); on.sort(byDue); off.sort(byDue);
  const doneDeadlines = d.deadlines.map(deadlineRow).filter(r => r.done && r.deadline.doneAt && fmt.dateOf(r.deadline.doneAt) === today);
  return { New, on, off, notes: notes.sort((a, b) => b.created - a.created).slice(0, 5), canWait: canWait.sort((a, b) => b.created - a.created), done: [...d.doneTasks, ...doneDeadlines, ...doneMail] };
}

/* ---------- actions ---------- */
export async function markDone(r) {
  if (r.kind === 'task') { await api(`/api/tasks/${r.id}/done`, { method: 'POST', body: {} }); return () => api(`/api/tasks/${r.id}/undo`, { method: 'POST', body: {} }); }
  if (r.kind === 'deadline') { await api(`/api/deadlines/${r.id}/done`, { method: 'POST', body: {} }); return () => api(`/api/deadlines/${r.id}/undone`, { method: 'POST', body: {} }); }
  if (r.kind === 'mail') {
    await api(`/api/mail/items/${r.id}/done`, { method: 'POST', body: {} });
    return async () => { local.setMailDone(r.id, false); await api(`/api/mail/items/${r.id}/undone`, { method: 'POST', body: {} }); };
  }
}
export async function markNotDone(r) {
  if (r.kind === 'task') return api(`/api/tasks/${r.id}/undo`, { method: 'POST', body: {} });
  if (r.kind === 'deadline') return api(`/api/deadlines/${r.id}/undone`, { method: 'POST', body: {} });
  if (r.kind === 'mail') { local.setMailDone(r.id, false); return api(`/api/mail/items/${r.id}/undone`, { method: 'POST', body: {} }); }
}
/** Later: tasks get status 'later' with later_until on the hub; mail and deadlines hide on this device. */
export async function setLater(r, date) {
  if (r.kind === 'task') {
    await api(`/api/tasks/${r.id}`, { method: 'PATCH', body: { status: 'later', later_until: date.slice(0, 10) } });
    return () => api(`/api/tasks/${r.id}/undo`, { method: 'POST', body: {} });
  }
  local.setLater(r.key, date);
  return async () => local.setLater(r.key, null);
}
export const LATER_CHOICES = () => {
  const t = fmt.today(), wdn = fmt.weekday(t);
  const sat = fmt.addDays(t, ((6 - wdn) + 7) % 7 || 7), mon = fmt.addDays(t, ((8 - wdn) % 7) || 7);
  return [
    { label: 'Tonight', date: `${t}T18:00` },
    { label: 'Tomorrow', date: fmt.addDays(t, 1) },
    { label: 'This weekend', date: sat },
    { label: 'Next week', date: mon },
  ];
};
