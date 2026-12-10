/* The Secretary sector page: the latest of the conversation (open it to talk), the board (items
   to and from this sector, via ctx.board), the sector's tiles, and how much ran on the box vs Claude. */
import { fill } from '/core/dom.js';
import * as fmt from '/core/fmt.js';
import { bubble } from '/core/convo.js';
import { openBoardItem } from '/core/board.js';

const T = { thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, sector: 'secretary' };

export function renderSector(el, ctx, opts = {}) {
  const { h, ic } = ctx;
  let alive = true;
  const recent = h('div', { class: 'thread thread-inline' });
  const board = h('div');
  const tiles = h('section', { class: 'sec tiles-s', hidden: true });
  const eng = h('p', { class: 'foot' });
  el.append(
    h('div', { class: 'hdr' }, h('div', null, h('div', { class: 'hdr-date' }, 'Sector'), h('h1', { class: 'large' }, ctx.sectorName('secretary'))),
      h('div', { class: 'hdr-btns' }, h('button', { class: 'hdr-btn', type: 'button', on: { click: () => ctx.talk(T) } }, ic('mic', 20), 'Talk'))),
    h('p', { class: 'd-meta pad-x' }, 'Keeps your calendar, sorts your email, drafts replies (never sends them), and writes the morning and evening briefs.'),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h' }, 'Conversation', h('span', { class: 'r' }, h('button', { class: 'link', type: 'button', on: { click: () => ctx.talk(T) } }, 'Open ›'))),
      h('div', { class: 'card pad-card' }, recent)),
    tiles,
    h('section', { class: 'sec' }, h('div', { class: 'sec-h' }, 'Board'), board,
      h('p', { class: 'foot' }, 'What other sectors asked of the Secretary, and what it asked of them or of you.')),
    h('section', { class: 'sec' }, h('div', { class: 'sec-h' }, 'Where the work ran'), h('div', { class: 'card pad-card' }, eng)));
  const stopTiles = ctx.tiles(tiles, 'sector:secretary');
  const stopBoard = ctx.board(board, 'secretary');

  async function load() {
    const [r, st] = await Promise.all([
      ctx.soft('/api/threads/secretary/messages?limit=6', { messages: [] }),
      ctx.soft('/api/stats/engines?days=7', null),
    ]);
    if (!alive) return;
    const msgs = Array.isArray(r) ? r : (r && r.messages) || [];
    fill(recent, ...(msgs.length ? msgs.slice(-6).map(m => bubble(m, T)) : [h('p', { class: 'd-meta' }, 'Nothing said yet. Tap Talk to start.')]));
    const s = st && st.sectors && st.sectors.secretary;
    fill(eng, s ? `Last 7 days: ${s.nuc || 0} on the ${ctx.boxName}, ${s.claude || 0} with Claude.` : 'No numbers yet.',
      ' ', h('button', { class: 'link', type: 'button', on: { click: () => ctx.go('#/settings/engines') } }, 'Details ›'));
  }
  load();
  ctx.on('threads', load);
  if (opts.boardId) ctx.soft('/api/board/' + encodeURIComponent(opts.boardId), null).then(it => { if (alive && it) openBoardItem(it.item || it, ctx, load); });
  if (opts.openThread) setTimeout(() => ctx.talk(T), 50);
  return () => { alive = false; stopTiles && stopTiles(); stopBoard && stopBoard(); };
}
