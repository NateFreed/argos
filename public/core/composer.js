/* The message box shared by the Talk sheet and the project threads, like the Claude app's:
   - a text area that grows with what the owner types (up to MAX_LINES, then it scrolls);
     Enter sends on a keyboard, Shift+Enter (and Return on a phone) starts a new line;
   - a mic button for dictation: tap to talk, tap again to stop. The words (speech to text on the box,
     through NucVoice.dictate) appear in the box live as the owner talks, and are final once they stop;
     then they edit and sends. Nothing is spoken back. */
import { h, ic } from './dom.js';

const MAX_LINES = 8;
const coarse = () => window.matchMedia && matchMedia('(pointer: coarse)').matches;

/** A growing <textarea>. onEnter runs on Enter (keyboard only); onInput on every change. */
/** draftKey: what's typed is kept on this device under that key until it is sent (or cleared), so
    leaving the screen mid-message and coming back finds it waiting in the box. */
export function messageArea({ placeholder = '', label = 'Message', onEnter, onInput, draftKey } = {}) {
  const k = draftKey ? 'hub.draft.' + draftKey : null;
  const save = () => { if (!k) return; try { const v = ta.value; if (v.trim()) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) {} };
  const ta = h('textarea', { class: 'msg-area', rows: 1, autocomplete: 'off', placeholder, 'aria-label': label, enterkeyhint: coarse() ? 'enter' : 'send' });
  const grow = () => {
    ta.style.height = 'auto';
    const cs = getComputedStyle(ta);
    const line = parseFloat(cs.lineHeight) || 22;
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const max = line * MAX_LINES + pad;
    ta.style.height = Math.min(ta.scrollHeight, max) + 'px';
    ta.style.overflowY = ta.scrollHeight > max ? 'auto' : 'hidden';
  };
  ta.addEventListener('input', () => { grow(); save(); onInput && onInput(); });
  ta.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || coarse()) return;
    e.preventDefault(); onEnter && onEnter();
  });
  ta.grow = grow;
  // Setting .value from code doesn't fire 'input': callers use set() so the height follows.
  ta.set = v => { ta.value = v; grow(); save(); onInput && onInput(); };
  // The saved draft, after the caller has finished building (onInput may use things made after this).
  let draft = null;
  if (k) { try { draft = localStorage.getItem(k); } catch (e) {} }
  if (draft) ta.value = draft;
  requestAnimationFrame(() => { grow(); if (draft) onInput && onInput(); });
  return ta;
}

/** The dictation mic. Puts the text at the cursor in `area`. */
export function dictateButton({ area, toast }) {
  let rec = null, busy = false;
  const btn = h('button', { type: 'button', class: 'dict', 'aria-label': 'Dictate' }, ic('mic', 22, 1.8));
  const show = s => { btn.dataset.s = s || ''; btn.setAttribute('aria-label', s === 'rec' ? 'Stop dictating' : s === 'busy' ? 'Writing it down' : 'Dictate'); };
  // Where the words go: fixed when dictation starts, so each live update replaces the last one.
  let spot = null;
  const mark = () => {
    const v = area.value, a = area.selectionStart ?? v.length, b = area.selectionEnd ?? v.length;
    spot = { before: v.slice(0, a), after: v.slice(b) };
  };
  const put = text => {
    if (!spot) mark();
    const { before, after } = spot;
    const sep = before && text && !/\s$/.test(before) ? ' ' : '';
    area.set(before + sep + text + (text && after && !/^\s/.test(after) ? ' ' : '') + after);
    const at = (before + sep + text).length;
    try { area.setSelectionRange(at, at); } catch (e) {}
    area.scrollTop = area.scrollHeight;
  };
  btn.addEventListener('click', async () => {
    if (busy) return;
    if (!rec) {
      const V = window.NucVoice;
      if (!V || !V.available || typeof V.dictate !== 'function') { toast && toast(V ? 'Voice is still starting on the box. Try again in a moment.' : 'Dictation isn’t available here.'); return; }
      // From the tap, before any await (iOS).
      mark();
      rec = V.dictate({
        onLevel: p => btn.style.setProperty('--lvl', Math.min(1, p * 3).toFixed(2)),
        onText: t => { if (rec || busy) put(t); },     // live: the words so far, as they come back
        onError: m => { toast && toast(m); },
      });
      area.readOnly = true; area.classList.add('dictating');
      show('rec');
      return;
    }
    const r = rec; rec = null; busy = true; show('busy');
    try { put(await r.stop()); }
    catch (e) { toast && toast(e && e.message ? e.message : 'Couldn’t write that down'); }
    finally { busy = false; spot = null; show(''); btn.style.removeProperty('--lvl'); area.readOnly = false; area.classList.remove('dictating'); area.focus(); }
  });
  // Called after the message is sent: the mic stays on, but the next message starts empty
  // instead of repeating what was already sent.
  area.resetDictation = () => { if (rec) { if (rec.restart) rec.restart(); mark(); } };
  btn.cancel = () => { if (rec) { rec.cancel(); rec = null; spot = null; area.readOnly = false; area.classList.remove('dictating'); show(''); } };
  return btn;
}
