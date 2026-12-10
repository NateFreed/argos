/* The board (APP-DESIGN.md, "Borrowed from Hermes Agent"): tasks the sectors hand each other.
   renderBoard(el, sector, ctx) lists the items to or from a sector (GET /api/board), newest first,
   with who asked whom and the status (New / Working / Blocked / Waiting on you / Done). Tapping one
   opens it: its body, its comments, a comment box, and for a waiting_owner item the buttons to
   answer (Done / reply). Live on 'board' events. Every string from the board goes in as text. */
import { h, ic } from './dom.js';
import { soft, api } from './api.js';
import * as fmt from './fmt.js';
import { toast, sheet } from './ui.js';

export const STATUS = {
  new: ['New', 'var(--accent)'],
  working: ['Working', 'var(--accent)'],
  blocked: ['Blocked', 'var(--urgent)'],
  waiting_owner: ['Waiting on you', 'var(--soon)'],
  done: ['Done', 'var(--done)'],
};
const listOf = r => Array.isArray(r) ? r : r && Array.isArray(r.items) ? r.items : [];

export function statusEl(st) {
  const [w, c] = STATUS[st] || [String(st || ''), 'var(--later)'];
  const dot = h('i', { class: st === 'working' ? 'pl' : null }); dot.style.background = c;
  return h('span', { class: 'bd-st' }, dot, w);
}

function who(id, ctx) { return !id ? '?' : id === 'owner' ? 'you' : ctx.sectorName ? ctx.sectorName(id) : id; }

export function openBoardItem(item, ctx, onChange) {
  const comments = h('div', { class: 'group set' }, h('div', { class: 'empty' }, 'Loading…'));
  const input = h('input', { class: 'bd-in', placeholder: 'Add a comment', 'aria-label': 'Comment', maxlength: 2000, autocomplete: 'off' });
  const loadComments = async () => {
    const r = await soft(`/api/board/${item.id}`, null);
    const list = r && Array.isArray(r.comments) ? r.comments : Array.isArray(item.comments) ? item.comments : [];
    comments.replaceChildren(...(list.length ? list.map(c => h('div', { class: 'li' }, h('div', { class: 'li-b' }, h('div', null, String(c.text || '')), h('div', { class: 'sub' }, `${who(c.author, ctx)} · ${c.created_at ? fmt.ago(c.created_at) : ''}`))))
      : [h('div', { class: 'empty' }, 'No comments yet.')]));
  };
  const send = async () => {
    const text = input.value.trim();
    if (!text) return;
    try { await api(`/api/board/${item.id}/comments`, { method: 'POST', body: { text } }); input.value = ''; loadComments(); onChange && onChange(); }
    catch (e) { toast(`Couldn’t add it: ${e.message}`); }
  };
  const setStatus = async status => {
    const before = item.status;
    try {
      await api(`/api/board/${item.id}`, { method: 'PATCH', body: { status } });
      toast(status === 'done' ? 'Marked done' : 'Updated', { undo: () => api(`/api/board/${item.id}`, { method: 'PATCH', body: { status: before } }).then(() => onChange && onChange()) });
      onChange && onChange();
    } catch (e) { toast(`Couldn’t change it: ${e.message}`); return false; }
  };
  const actions = [];
  if (item.status !== 'done') actions.push({ label: 'Mark done', kind: 'fill', icon: 'check', run: () => setStatus('done') });
  else actions.push({ label: 'Reopen', kind: 'gray', run: () => setStatus('new') });
  const s = sheet({
    title: 'Board',
    body: h('div', null,
      h('div', { class: 'd-chips' }, statusEl(item.status)),
      h('h2', { class: 'd-t' }, String(item.title || '')),
      h('p', { class: 'd-meta' }, `${who(item.from_sector, ctx)} → ${who(item.to_sector, ctx)}${item.project ? ' · ' + item.project : ''} · ${item.created_at ? fmt.ago(item.created_at) : ''}`),
      item.body ? h('p', { class: 'd-sum' }, String(item.body)) : null,
      h('div', { class: 'd-lbl' }, 'Comments'), comments,
      h('form', { class: 'bd-form', on: { submit: e => { e.preventDefault(); send(); } } }, h('div', { class: 'field' }, input), h('button', { class: 'mini-btn', type: 'submit' }, 'Add'))),
    actions,
  });
  loadComments();
  return s;
}

/** Draws the board for a sector into el (items to it or from it) and keeps it live. */
export function renderBoard(el, sector, ctx, opts = {}) {
  let alive = true;
  const draw = async () => {
    const [to, from] = await Promise.all([
      soft('/api/board?to=' + encodeURIComponent(sector), []),
      soft('/api/board?from=' + encodeURIComponent(sector), []),
    ]);
    if (!alive) return;
    const seen = new Set();
    const items = [...listOf(to), ...listOf(from)].filter(i => i && !seen.has(i.id) && seen.add(i.id))
      .filter(i => !(i.from_sector && i.to_sector) || i.from_sector === sector || i.to_sector === sector || i.to_sector === 'owner')
      .sort((a, b) => (b.updated_at || b.created_at || 0) - (a.updated_at || a.created_at || 0))
      .slice(0, opts.limit || 30);
    if (!items.length) { el.replaceChildren(h('div', { class: 'group set' }, h('div', { class: 'empty' }, 'Nothing on the board. When sectors hand each other work, it shows here.'))); return; }
    el.replaceChildren(h('div', { class: 'group set' }, items.map(i => h('button', { class: 'li', type: 'button', on: { click: () => openBoardItem(i, ctx, draw) } },
      h('div', { class: 'li-b' }, h('div', null, String(i.title || '')),
        h('div', { class: 'sub' }, `${who(i.from_sector, ctx)} → ${who(i.to_sector, ctx)} · ${fmt.ago(i.updated_at || i.created_at || Date.now())}${i.project ? ' · ' + i.project : ''}`)),
      statusEl(i.status)))));
  };
  draw();
  const off = ctx.on('board', draw);
  return () => { alive = false; off && off(); };
}
