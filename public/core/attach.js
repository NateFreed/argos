/* Attachments for any message bar (the Talk sheet, a project's chat): paste an image, drop files on the
   bar, or pick them with the paperclip. They wait as thumbnails above the field until Send, then go
   through Drop to the agent with the message, the same way for every sector:
     const att = attachments({ field: input, form, onChange: n => ... });
     form.prepend(att.tray);                         // or wherever the thumbnails should sit
     att.pick();                                     // the paperclip
     await sendFiles(att.take(), dest, { thread, wake: !text });   // then post the text (it wakes the agent)
   dest is Drop's: { kind: 'secretary' | 'study' | 'builder', id: <thread> } or 'inbox'. */
import { h, ic } from './dom.js';

const MAX_FILES = 10;
const IMAGE = /^image\//;

let dropMod;
async function dropUpload() {
  if (dropMod === undefined) { try { dropMod = await import('/sectors/drop.js'); } catch (e) { dropMod = null; } }
  return dropMod && typeof dropMod.upload === 'function' ? dropMod.upload : null;
}
/** Can this app send files at all (Drop is on the box)? */
export async function canAttach() { return !!(await dropUpload()); }

const two = n => String(n).padStart(2, '0');
/** Clipboard images all arrive as "image.png": give each a name worth keeping in ~/Drop. */
function named(f, i) {
  if (!IMAGE.test(f.type) || (f.name && !/^image\.\w+$/i.test(f.name))) return f;
  const d = new Date();
  const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '');
  const name = `Pasted image ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}${i ? ` (${i + 1})` : ''}.${ext}`;
  try { return new File([f], name, { type: f.type, lastModified: Date.now() }); } catch (e) { return f; }
}

/** Files on a clipboard or drag: images only for a paste (text pastes as usual), anything for a drop. */
function filesOf(dt, imagesOnly) {
  if (!dt) return [];
  const out = [];
  for (const it of dt.items || []) {
    if (it.kind !== 'file') continue;
    const f = it.getAsFile();
    if (f && (!imagesOnly || IMAGE.test(f.type))) out.push(f);
  }
  if (!out.length && dt.files) for (const f of dt.files) if (!imagesOnly || IMAGE.test(f.type)) out.push(f);
  return out;
}

export function attachments({ field, form, onChange, toast }) {
  const staged = [];   // { file, url }
  const tray = h('div', { class: 'att-tray', hidden: true });
  const picker = h('input', { type: 'file', multiple: true, hidden: true });
  picker.addEventListener('change', () => { const f = [...picker.files]; picker.value = ''; add(f); field && field.focus(); });

  function draw() {
    tray.replaceChildren(...staged.map((s, i) => h('div', { class: 'att' },
      s.url ? h('img', { src: s.url, alt: s.file.name }) : h('div', { class: 'att-doc' }, ic('doc', 20, 1.8), h('span', null, s.file.name)),
      h('button', { type: 'button', class: 'att-x', 'aria-label': `Remove ${s.file.name}`, on: { click: () => { drop(i); field && field.focus(); } } }, '×'))));
    tray.hidden = !staged.length;
    onChange && onChange(staged.length);
  }
  function drop(i) { const [s] = staged.splice(i, 1); if (s && s.url) URL.revokeObjectURL(s.url); draw(); }
  function add(list) {
    let i = 0, over = false;
    for (const f of list) {
      if (staged.length >= MAX_FILES) { over = true; break; }
      const file = named(f, list.length > 1 ? i++ : 0);
      staged.push({ file, url: IMAGE.test(file.type) ? URL.createObjectURL(file) : '' });
    }
    if (over && toast) toast(`Up to ${MAX_FILES} files per message`);
    draw();
  }

  if (field) field.addEventListener('paste', e => {
    const files = filesOf(e.clipboardData, true);
    if (!files.length) return;          // plain text pastes as usual
    e.preventDefault();
    add(files);
  });
  if (form) {
    const has = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    form.addEventListener('dragover', e => { if (has(e)) { e.preventDefault(); form.classList.add('att-over'); } });
    form.addEventListener('dragleave', () => form.classList.remove('att-over'));
    form.addEventListener('drop', e => { form.classList.remove('att-over'); if (!has(e)) return; e.preventDefault(); add(filesOf(e.dataTransfer, false)); });
    form.append(picker);
  }

  return {
    tray, add,
    get count() { return staged.length; },
    pick() { picker.click(); },
    /** The staged files, emptied from the bar. */
    take() { const out = staged.splice(0).map(s => { if (s.url) setTimeout(() => URL.revokeObjectURL(s.url), 60_000); return s.file; }); draw(); return out; },
  };
}

/** Sends files through Drop. Only the last one may wake the agent (wake), so a pasted batch is one
    turn, and a message posted right after them wakes it with the files already in the thread.
    Resolves with { ok, failed } after every file is up. */
export async function sendFiles(files, dest, { thread, wake = false, onProgress } = {}) {
  if (!files.length) return { ok: true, failed: 0 };
  const upload = await dropUpload();
  if (!upload) return { ok: false, failed: files.length };
  const opts = w => ({ wake: w, ...(thread ? { thread } : {}), ...(onProgress ? { onProgress } : {}) });
  const first = files.length > 1 ? await upload(files.slice(0, -1), dest, opts(false)) : [];
  const last = await upload(files.slice(-1), dest, opts(wake));
  const failed = [...first, ...last].filter(r => !r.ok).length;
  return { ok: !failed, failed };
}
