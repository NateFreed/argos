/* Safe DOM helpers. Untrusted text (mail, calendar feeds, file names, agent output) only ever reaches
   the page as text nodes through h(), or through esc() inside a template. The CSP forbids inline
   scripts and style attributes, so h() sets styles through the CSSOM and events through listeners. */
import { icon } from './icons.js';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Trusted markup (static icon SVG and the like). h() inserts it as HTML; never wrap untrusted text. */
export class Raw { constructor(html) { this.html = html; } }
export const raw = html => new Raw(html);

/**
 * h(tag, attrs, ...kids): an element.
 *   attrs: class/className, text, html (Raw only), style (object), data (object), on (object of listeners),
 *          any other attribute (false/null/undefined skip it, true sets it empty), onclick-style keys are refused.
 *   kids:  strings (text), numbers, Nodes, Raw, arrays, null/false (skipped).
 * h('ic:<name>') or ic('<name>') gives an icon.
 */
export function h(tag, attrs, ...kids) {
  const svgNs = tag === 'svg' || tag === 'path' || tag === 'circle' || tag === 'rect' || tag === 'line' || tag === 'g';
  const el = svgNs ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || attrs instanceof Raw || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class' || k === 'className') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') { if (v instanceof Raw) el.innerHTML = v.html; else el.textContent = String(v); }
    else if (k === 'style') { for (const [p, x] of Object.entries(v)) if (x !== null && x !== undefined) el.style.setProperty(p.startsWith('--') ? p : p.replace(/[A-Z]/g, m => '-' + m.toLowerCase()), String(x)); }
    else if (k === 'data') { for (const [p, x] of Object.entries(v)) if (x !== null && x !== undefined) el.dataset[p] = x; }
    else if (k === 'on') { for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn); }
    else if (/^on/i.test(k)) throw new Error('h(): use on:{...} for listeners');
    else if (k === 'value' && 'value' in el) el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids) {
    if (k === null || k === undefined || k === false || k === true) continue;
    if (Array.isArray(k)) append(el, k);
    else if (k instanceof Node) el.append(k);
    else if (k instanceof Raw) el.insertAdjacentHTML('beforeend', k.html);
    else el.append(document.createTextNode(String(k)));
  }
}

export const ic = (name, size, width, cls) => icon(name, size, width, cls);

/** Replaces el's children. */
export function fill(el, ...kids) { el.replaceChildren(); append(el, kids); return el; }

/** Highlights each occurrence of words in text with <mark>, safely. */
export function marked(text, q) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(w => w.length > 1);
  const s = String(text ?? '');
  if (!words.length) return [s];
  const out = []; let i = 0; const low = s.toLowerCase();
  while (i < s.length) {
    let best = -1, len = 0;
    for (const w of words) { const j = low.indexOf(w, i); if (j >= 0 && (best < 0 || j < best)) { best = j; len = w.length; } }
    if (best < 0) { out.push(s.slice(i)); break; }
    if (best > i) out.push(s.slice(i, best));
    out.push(h('mark', null, s.slice(best, best + len)));
    i = best + len;
  }
  return out;
}

/** localStorage, namespaced and JSON, never throwing. */
export const store = {
  get(k, d) { try { const v = localStorage.getItem('hub.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('hub.' + k, JSON.stringify(v)); } catch (e) {} },
};
