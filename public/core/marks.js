/* The local-first marker (shared/conversation-sheet.md): caption style, always --label-3.
   A chip glyph plus the box's name when a local model handled it; an asterisk plus "Claude"
   when Claude decided. mark('nuc'|'claude'|'box', {verb, glyphOnly}) -> element or null. */
import { h, ic } from './dom.js';
import { app } from './shell.js';

export function mark(engine, opts = {}) {
  if (!engine) return null;
  const box = app.settings.box_name || document.title || 'Box';
  const local = engine === 'nuc' || engine === 'box' || engine === 'local';
  if (!local && engine !== 'claude') return null;
  const glyph = ic(local ? 'cpu' : 'spark', 12, 2);
  const full = local ? `Handled on the ${box} by a local model` : 'Claude decided';
  const words = opts.verb ? (local ? `${opts.verb} on the ${box}` : `Claude ${opts.verb}`) : local ? box : 'Claude';
  return h('span', { class: 'mk', title: full, 'aria-label': opts.glyphOnly ? full : null }, glyph, opts.glyphOnly ? null : words);
}
