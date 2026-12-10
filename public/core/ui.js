/* Toasts, sheets and action sheets: the prototype's patterns, built with h() so nothing
   untrusted is parsed as HTML. */
import { h, ic } from './dom.js';

/* ---------- toast ---------- */
let toastT = null, undoFn = null;
const toastEl = () => document.getElementById('toast');

/** toast(text, {undo, action: {label, run}, ms}) */
export function toast(text, opts = {}) {
  const el = toastEl();
  if (!el) return;
  el.querySelector('#toast-t').textContent = text;
  const b = el.querySelector('#toast-u');
  const act = opts.undo ? { label: 'Undo', run: opts.undo } : opts.action || null;
  undoFn = act ? act.run : null;
  b.hidden = !act;
  if (act) b.textContent = act.label;
  el.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('on'), opts.ms || 4200);
}
export function initToast() {
  const el = toastEl();
  el.querySelector('#toast-u').addEventListener('click', () => {
    const fn = undoFn; undoFn = null; el.classList.remove('on');
    if (fn) Promise.resolve().then(fn).catch(e => toast(`Couldn’t undo: ${e.message || e}`));
  });
}

/* ---------- sheets ---------- */
const stack = [];   // open sheets, newest last

/**
 * sheet({title, body: Node, actions, left, wide, onClose, closeLabel}) -> {el, body, close()}
 *   actions: [{label, kind: 'fill'|'tint'|'gray'|'danger', icon, run(close), keep}] buttons under the body
 *   left:    {label, run(close)} a text button on the header's left (Cancel, Edit…)
 *   closeLabel: the header's right button ('Done' by default; null hides it)
 */
export function sheet(o = {}) {
  const layer = h('div', { class: 'layer', role: 'presentation' });
  const close = () => {
    if (!layer.isConnected) return;
    layer.remove();
    const i = stack.indexOf(api); if (i >= 0) stack.splice(i, 1);
    o.onClose && o.onClose();
  };
  const head = h('div', { class: 'm-head' },
    o.left ? h('button', { class: 'txt-btn', type: 'button', on: { click: () => o.left.run(close) } }, o.left.label) : h('span', { class: 'm-sp' }),
    h('span', { class: 'm-title' }, o.title || ''),
    o.closeLabel === null ? h('span', { class: 'm-sp' }) : h('button', { class: 'txt-btn b', type: 'button', on: { click: close } }, o.closeLabel || 'Done'));
  const body = h('div', { class: 'sheet-body' }, o.body || null);
  if (o.actions && o.actions.length) {
    body.append(h('div', { class: 'd-acts' }, o.actions.map(a => h('button', {
      class: ['btn', a.kind === 'danger' ? 'gray danger' : a.kind || 'gray'], type: 'button',
      on: { click: () => { const r = a.run && a.run(close); if (!a.keep && r !== false) close(); } },
    }, a.icon ? ic(a.icon, 18, 2) : null, a.label))));
  }
  const sec = h('section', { class: ['sheet', 'modal', o.wide && 'wide'], role: 'dialog', 'aria-label': o.title || 'Sheet' },
    h('div', { class: 'grabber' }), head, body);
  layer.append(h('div', { class: 'backdrop', on: { click: close } }), sec);
  document.body.append(layer);
  const api = { el: sec, body, close, layer };
  stack.push(api);
  return api;
}

/** An iOS action sheet: actionSheet(title, [{label, danger, run}]). */
export function actionSheet(title, options) {
  const layer = h('div', { class: 'layer', role: 'presentation' });
  const close = () => layer.remove();
  layer.append(
    h('div', { class: 'backdrop', on: { click: close } }),
    h('div', { class: 'as', role: 'dialog', 'aria-label': title },
      h('div', { class: 'as-g' }, title ? h('div', { class: 'as-t' }, title) : null,
        options.map(op => h('button', { class: ['as-o', op.danger && 'danger'], type: 'button', disabled: op.disabled || null, on: { click: () => { close(); op.run && op.run(); } } }, op.label))),
      h('div', { class: 'as-g as-c' }, h('button', { class: 'as-o as-c', type: 'button', on: { click: close } }, 'Cancel'))));
  document.body.append(layer);
  return { close };
}

/** Closes the newest sheet (Escape). */
export function closeTop() { const s = stack[stack.length - 1]; if (s) { s.close(); return true; } return false; }
export const sheetOpen = () => stack.length > 0;
