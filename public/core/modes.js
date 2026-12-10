/* Claude Code's permission modes for a session the hub runs, and the menu and chip that pick one:
   the same names and words wherever a session gets a mode (src/claude/modes.ts is the server's
   side). Builder threads and coordinators use it now, bypass permissions by default; the sector
   leads can take the same pieces later.

     const chip = modeChip(() => openMenu());      chip.paint(session)  // after a change
     menu.replaceChildren(modePicker(session, v => save(v)));          // v = { permission_mode } */
import { h, ic } from './dom.js';

export const DEFAULT_MODE = 'bypassPermissions';
export const MODE = { bypassPermissions: 'Bypass permissions', auto: 'Auto', acceptEdits: 'Accept edits', manual: 'Ask permissions', plan: 'Plan' };
/** Short, for the chip beside the model. */
export const MODE_CHIP = { bypassPermissions: 'Bypass', auto: 'Auto', acceptEdits: 'Edits', manual: 'Ask', plan: 'Plan' };
export const MODE_SUB = {
  bypassPermissions: 'Runs anything without asking. The default.',
  auto: 'A checker allows safe actions and blocks risky ones.',
  acceptEdits: 'Edits and simple file commands go through; the rest ask you.',
  manual: 'Edits and commands ask you first.',
  plan: 'Reads and plans; changes nothing until you approve.',
};
/** A session's mode (anything with permission_mode), or the default. */
export const modeOf = s => (s && MODE[s.permission_mode] ? s.permission_mode : DEFAULT_MODE);

/** The menu: one row per mode with a line on what it does, a check on the current one. */
export function modePicker(cur, pick, { note = 'From the next turn. When a mode asks, an Allow card comes to the chat and your phone.' } = {}) {
  const on = modeOf(cur);
  return h('div', { class: 'mode-pick', role: 'menu' },
    h('div', { class: 'mode-h' }, 'Permissions'),
    Object.entries(MODE).map(([k, label]) => h('button', { type: 'button', class: ['mode-row', on === k && 'on'], role: 'menuitemradio', 'aria-checked': String(on === k), on: { click: () => pick({ permission_mode: k }) } },
      h('span', null, label, h('small', null, MODE_SUB[k])), on === k ? ic('check', 16, 2.4) : null)),
    note ? h('div', { class: 'mode-fine' }, note) : null);
}

/** The chip in a message bar: the mode in a word; it opens the menu. Bypass is plain, the modes that ask are tinted. */
export function modeChip(onOpen) {
  const b = h('button', { type: 'button', class: 'mode-chip', 'aria-haspopup': 'menu', on: { click: e => { e.stopPropagation(); onOpen(); } } });
  b.paint = s => {
    const m = modeOf(s);
    b.replaceChildren(MODE_CHIP[m], ic('down', 12, 2.4));
    b.hidden = !s; b.dataset.mode = m; b.title = MODE[m];
    b.setAttribute('aria-label', `Permission mode: ${MODE[m]}`);
  };
  return b;
}
