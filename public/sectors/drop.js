// Drop: the app's own Taildrop-style file sending between the owner's devices and the box.
// The screen (inbox: From <box> and Sent, transfers, preview, share, send, drag and drop) and
// `upload(files, dest)`, which the conversation sheet's paperclip calls.
//
// Everything that came from a file name, note or agent goes into the page with textContent.
// No inline handlers: one delegated listener per screen.

import { deviceId, deviceLabel } from "/core/push.js";

const ICON = {
  up: "M12 19V5M6 11l6-6 6 6",
  tray: "M4 13l2-8h12l2 8v6H4zM4 13h5l1 2h4l1-2h5",
  x: "M6 6l12 12M18 6L6 18",
  retry: "M20 12a8 8 0 1 1-2.5-5.8M20 4v5h-5",
  share: "M12 3v12M8 7l4-4 4 4M7 10H5v11h14V10h-2",
  alert: "M12 8v5M12 16.5v.5M10.3 4l-8 14a2 2 0 0 0 1.7 3h16a2 2 0 0 0 1.7-3l-8-14a2 2 0 0 0-3.4 0z",
  check: "M5 12.5l4.5 4.5L19 7",
  chev: "M9 6l6 6-6 6",
  hand: "M8 12V6a1.5 1.5 0 0 1 3 0v5M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v8c0 4-2 6-5.5 6S6 17 5 14l-1-3a1.5 1.5 0 0 1 2.5-1L8 12",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  file: "M7 3h7l5 5v13H7zM14 3v5h5",
  photo: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9.5h.01",
  doc: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
  cube: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12L4 7.5M12 12v9",
  music: "M9 18V6l10-2v12M9 18a2.5 2.5 0 1 1-2.5-2.5A2.5 2.5 0 0 1 9 18zM19 16a2.5 2.5 0 1 1-2.5-2.5A2.5 2.5 0 0 1 19 16z",
  folder: "M3 6h6l2 2h10v11H3z",
  book: "M3 5.5c3-1.2 6-1.2 9 .8 3-2 6-2 9-.8v13c-3-1.2-6-1.2-9 .8-3-2-6-2-9-.8zM12 6.3v13",
  phone: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2",
  person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 3.5-6 8-6s8 2 8 6",
};

function icon(name, size = 20, sw = 1.8) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("width", size); s.setAttribute("height", size);
  s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", sw); s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", ICON[name] || ICON.file);
  s.append(p);
  return s;
}

/** A tiny safe element builder: attrs are strings, "class", or { on: {...} }; children are strings or nodes. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

// ---------- formatting ----------
export function fmtSize(n) {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${Math.round(n / 1000)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  return `${(n / 1e9).toFixed(1)} GB`;
}
export function relTime(ts, now = Date.now()) {
  const d = new Date(ts), n = new Date(now), s = (now - ts) / 1000;
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(n) - day(d)) / 864e5);
  if (days === 0) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
function kindOf(f) {
  const t = f.type || "", n = (f.name || "").toLowerCase();
  if (t.startsWith("image/")) return "image";
  if (t === "application/pdf") return "pdf";
  if (t.startsWith("audio/")) return "audio";
  if (t.startsWith("video/")) return "video";
  if (/\.(stl|step|stp|3mf|obj)$/.test(n)) return "model";
  if (t.startsWith("text/") || t === "application/json") return "text";
  return "file";
}
const KIND_ICON = { image: "photo", pdf: "doc", audio: "music", video: "photo", model: "cube", text: "doc", file: "file" };
const ext = name => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toUpperCase().slice(0, 4) : "");

// ---------- destinations ----------
/** The paperclip passes { kind: 'secretary'|'study'|'builder'|'inbox', id?, label }; strings work too:
    "inbox", "secretary", "study", "project:<id>", a thread id (builder:<project>[:<agent>]). */
export function normalizeDest(d) {
  if (d && typeof d === "object") {
    if (d.kind === "secretary") return "secretary";
    if (d.kind === "study") return "study";
    if (d.kind === "builder" && d.id) return "project:" + String(d.id).replace(/^builder:/, "").split(":")[0];
    return "inbox";
  }
  if (!d || d === "inbox") return "inbox";
  if (d === "secretary" || d === "sec") return "secretary";
  if (d === "study") return "study";
  if (d.startsWith("project:") || d.startsWith("device:")) return d;
  if (d.startsWith("builder:")) return "project:" + d.split(":")[1];
  return "inbox";
}
let projectNames = {};

// ---------- this device ----------
// Each install has a stable id (kept by core/push.js, the same one its push subscription carries) and a name the owner can change.
const myId = () => deviceId();
export function myDeviceName() {
  let n = ""; try { n = localStorage.getItem("hub.device.name") || ""; } catch { /* private mode */ }
  return n || deviceLabel().split(" · ")[0];
}
let deviceNames = {};   // id -> name, from the hub
/** The time zone this device is in now (the hub follows the device the owner used last). */
const myZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } };
let sentZone = "";
/** Tells the hub this install exists (and what it is called). Returns the other devices. */
async function hello(api) {
  const id = myId();
  if (!id) return [];
  try { await api("/api/drop/devices", { method: "POST", body: { id, name: myDeviceName(), client: deviceLabel().split(" · ")[0], tz: myZone() } }); sentZone = myZone(); } catch { /* offline */ }
  return loadDevices(api);
}
async function loadDevices(api) {
  try {
    const r = await api("/api/drop/devices");
    const list = r.devices || [];
    deviceNames = Object.fromEntries(list.map(d => [d.id, d.name]));
    return list;
  } catch { return []; }
}
async function loadProjects(api) {
  try {
    const ts = await api("/api/threads");
    const list = Array.isArray(ts) ? ts : ts.threads || [];
    const out = [];
    for (const t of list) {
      const m = /^builder:([^:]+)$/.exec(t.thread || "");
      if (m) { out.push({ id: m[1], name: t.title || m[1] }); projectNames[m[1]] = t.title || m[1]; }
    }
    return out;
  } catch { return []; }
}

// ---------- transfers (live across screens) ----------
let boxName = "Argos"; // until the shell tells us (nav/render)
let seq = 0;
const transfers = [];
const listeners = new Set();
const notify = () => {
  for (const fn of [...listeners]) try { fn(); } catch { /* a screen went away */ }
  for (const t of transfers) if (t.onProgress) try { t.onProgress({ name: t.name, size: t.size, pct: t.pct, state: t.state, error: t.error }); } catch { /* the caller's problem */ }
};
export const onTransfers = fn => { listeners.add(fn); return () => listeners.delete(fn); };
export const activeTransfers = () => transfers.map(t => ({ id: t.id, name: t.name, size: t.size, dest: t.dest, pct: t.pct, state: t.state, error: t.error }));

function errorText(status, body, pct) {
  if (status === 413) return "Too big (2 GB is the most)";
  if (status === 507) return `Not enough space on the ${boxName}`;
  if (status === 429) return "Too many at once · try again";
  if (status === 403) return "Not allowed from here";
  if (status === 0) return pct > 0 ? `Failed at ${pct}%` : `Couldn't reach the ${boxName}`;
  return pct > 0 ? `Failed at ${pct}%` : `Failed (${(body && body.error) || status})`;
}

function send(t) {
  t.state = "sending"; t.pct = 0; t.error = ""; notify();
  const xhr = new XMLHttpRequest();
  t.xhr = xhr;
  const q = new URLSearchParams({ dest: t.dest });
  if (t.wake) q.set("wake", "1");
  if (t.thread) q.set("thread", t.thread);   // which of a project's threads the file goes to
  xhr.open("POST", "/api/drop/upload?" + q);
  xhr.setRequestHeader("X-Drop", "1");
  if (myId()) xhr.setRequestHeader("X-Drop-From", myId());
  xhr.setRequestHeader("X-Drop-Name", encodeURIComponent(t.name));
  if (t.note) xhr.setRequestHeader("X-Drop-Note", encodeURIComponent(t.note));
  xhr.setRequestHeader("Content-Type", t.file.type || "application/octet-stream");
  xhr.upload.onprogress = e => { if (e.lengthComputable) { t.pct = Math.min(99, Math.floor((e.loaded / e.total) * 100)); notify(); } };
  const end = (ok, status) => {
    t.xhr = null;
    let body = null; try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
    if (ok) { t.state = "done"; t.pct = 100; t.row = body && body.file; setTimeout(() => { const i = transfers.indexOf(t); if (i >= 0) transfers.splice(i, 1); notify(); }, 1500); }
    else { t.state = "failed"; t.error = errorText(status, body, t.pct); }
    notify();
    wakeCheck();
    t.done && t.done({ ok, name: t.name, size: t.size, dest: t.dest, file: ok ? t.row : null, error: ok ? "" : t.error });
  };
  xhr.onload = () => end(xhr.status >= 200 && xhr.status < 300, xhr.status);
  xhr.onerror = () => end(false, 0);
  xhr.ontimeout = () => end(false, 0);
  xhr.onabort = () => { t.xhr = null; const i = transfers.indexOf(t); if (i >= 0) transfers.splice(i, 1); notify(); wakeCheck(); t.done && t.done({ ok: false, name: t.name, size: t.size, dest: t.dest, file: null, error: "Cancelled" }); };
  wakeCheck(true);
  xhr.send(t.file);
}

// Keep the screen on while something is going up (a phone that locks pauses the transfer).
let lock = null;
async function wakeCheck(want) {
  try {
    if (want && !lock && navigator.wakeLock) lock = await navigator.wakeLock.request("screen");
    else if (!transfers.some(t => t.state === "sending") && lock) { await lock.release(); lock = null; }
  } catch { lock = null; }
}

/** Sends files to a destination (see normalizeDest for the forms it takes), streaming each to ~/Drop on the box.
    Resolves, when every file has finished, to one entry per file: { ok, name, size, dest, file, error }, where
    `file` is the stored file as GET /api/drop lists it. Drop posts the `file` message in the Secretary's or
    the project's thread itself, so callers must not post one too.
    opts: { note, wake, onProgress({name, size, pct, state: 'sending'|'failed'|'done', error}) }.
    wake asks the agent to read the thread message now; by default the file just appears in the thread.
    A failed file stays under Drop › Transfers with a Retry button. */
export function upload(files, dest, opts = {}) {
  const d = normalizeDest(dest);
  try { localStorage.setItem("hub.drop.lastDest", JSON.stringify(d)); } catch { /* private mode */ }
  return Promise.all([...files].map(file => new Promise(resolve => {
    const t = { id: ++seq, file, name: file.name || "file", size: file.size, dest: d, thread: typeof opts.thread === "string" ? opts.thread : "", pct: 0, state: "sending", error: "", note: opts.note || "", wake: !!opts.wake, onProgress: opts.onProgress || null, xhr: null, done: resolve };
    transfers.push(t);
    send(t);
  })));
}

// ---------- the screen ----------
function destLabel(d) {
  if (d === "inbox") return `${boxName} inbox`;
  if (d === "secretary") return "Secretary";
  if (d === "study") return "Study";
  if (d.startsWith("project:")) return projectNames[d.slice(8)] || d.slice(8);
  if (d.startsWith("device:")) return deviceNames[d.slice(7)] || "another device";
  return d;
}

function render(el, path, ctx) {
  boxName = ctx.boxName || boxName;
  const api = ctx.api;
  const state = { files: [], newCount: 0, loaded: false, error: false, projects: [], devices: [] };
  let openId = /^\d+$/.test(String((path || [])[0] || "")) ? Number(path[0]) : 0;   // #/drop/<file id>, from a notification
  let alive = true;
  const root = h("div", { class: "dr" });
  el.replaceChildren(root);
  const fileInput = h("input", { type: "file", multiple: true, class: "dr-input", tabindex: "-1", "aria-hidden": "true" });
  root.append(fileInput);
  const body = h("div", { class: "dr-body" });
  root.append(body);

  let timer = 0;
  async function load() {
    try {
      const r = await api("/api/drop?limit=300&device=" + myId());
      state.files = r.files || []; state.newCount = r.new || 0; state.error = false;
    } catch { state.error = true; }
    state.loaded = true;
    if (alive) draw();
    const f = openId && state.files.find(x => x.id === openId);
    if (f && alive) { openId = 0; openPreview(f); }
  }
  const reload = () => { clearTimeout(timer); timer = setTimeout(load, 150); };

  function fileRow(f) {
    const incoming = f.incoming;
    const sub = incoming
      ? [f.author, f.note ? `“${f.note}”` : null, relTime(f.created_at)].filter(Boolean).join(" · ")
      : [`To ${destLabel(f.dest)}`, relTime(f.created_at), f.note ? `“${f.note}”` : null].filter(Boolean).join(" · ");
    return h("button", { class: "dr-row", "data-act": "open", "data-id": f.id, type: "button" },
      f.new ? h("i", { class: "dr-dot", "aria-label": "New" }) : null,
      h("span", { class: "dr-ico" }, icon(KIND_ICON[kindOf(f)])),
      h("span", { class: "dr-rt" }, h("span", { class: "dr-t1", text: f.name }), h("span", { class: "dr-t2", text: sub })),
      h("span", { class: "dr-t3", text: fmtSize(f.size) }),
      incoming ? null : h("span", { class: "dr-ok", title: "Delivered" }, icon("check", 16, 2.6)));
  }

  function xferRow(t) {
    const failed = t.state === "failed";
    const fill = h("i"); fill.style.width = t.pct + "%"; // set through the DOM: the CSP has no inline style attributes
    return h("div", { class: "dr-row dr-x" + (failed ? " dr-failed" : ""), "data-xr": t.id },
      h("span", { class: "dr-ico" }, icon(KIND_ICON[kindOf({ name: t.name, type: t.file.type })])),
      h("span", { class: "dr-rt" },
        h("span", { class: "dr-t1", text: t.name }),
        failed
          ? h("span", { class: "dr-t2 dr-bad" }, icon("alert", 13, 2.2), h("span", { text: `${t.error} · ${destLabel(t.dest)}` }))
          : h("span", { class: "dr-t2 dr-xt", text: `To ${destLabel(t.dest)} · ${fmtSize(t.size)} · ${t.pct}%` }),
        failed ? null : h("span", { class: "dr-bar", role: "progressbar", "aria-valuenow": t.pct, "aria-valuemin": 0, "aria-valuemax": 100 }, fill)),
      failed
        ? h("button", { class: "dr-mini", type: "button", "data-act": "retry", "data-x": t.id }, icon("retry", 15, 2.2), "Retry")
        : h("button", { class: "dr-ibtn", type: "button", "data-act": "cancel", "data-x": t.id, "aria-label": `Cancel ${t.name}` }, icon("x", 16, 2.2)));
  }

  function group(rows, emptyText) {
    return h("div", { class: "dr-group" }, rows.length ? rows : h("p", { class: "dr-empty", text: emptyText }));
  }

  function draw() {
    sig = transfers.filter(t => t.state !== "done").map(t => t.id + t.state + t.error).join("|");
    const tr = transfers.filter(t => t.state !== "done");
    const incoming = state.files.filter(f => f.incoming);
    const sent = state.files.filter(f => !f.incoming && f.direction === "sent");
    const nNew = incoming.filter(f => f.new).length;
    body.replaceChildren(...[
      h("div", { class: "dr-title" },
        h("h1", { text: "Drop" }),
        h("button", { class: "dr-cap", type: "button", "data-act": "send" }, icon("up", 16, 2.4), "Send")),
      h("div", { class: "dr-conn" }, h("span", { class: "dr-conn-t", text: `${boxName} connected over Tailscale · saves to ~/Drop` })),
      h("button", { class: "dr-row dr-me", type: "button", "data-act": "rename" },
        h("span", { class: "dr-ico" }, icon("phone")),
        h("span", { class: "dr-rt" }, h("span", { class: "dr-t1", text: `This device: ${myDeviceName()}` }), h("span", { class: "dr-t2", text: "The name other devices see. Tap to change it." })),
        h("span", { class: "dr-chev" }, icon("chev", 16, 2.2))),
      state.error ? h("p", { class: "dr-note dr-bad", text: `Couldn't load your files from the ${boxName}. Pull to retry by reopening Drop.` }) : null,
      tr.length ? [h("div", { class: "dr-gh", text: `Transfers · ${tr.length}` }), h("div", { class: "dr-group" }, tr.map(xferRow))] : null,
      h("div", { class: "dr-gh" }, "Received", nNew ? h("span", { class: "dr-newtxt" }, ` · ${nNew} new`) : null),
      group(incoming.map(fileRow), state.loaded ? "Nothing yet. Files from the " + boxName + "'s agents and your other devices land here." : "Loading…"),
      h("div", { class: "dr-gh", text: "Sent" }),
      group(sent.map(fileRow), state.loaded ? "Nothing sent yet." : "Loading…"),
      h("div", { class: "dr-gh", text: "Other ways in" }),
      h("div", { class: "dr-group" },
        h("button", { class: "dr-row", type: "button", "data-act": "send" },
          h("span", { class: "dr-ico" }, icon("up")),
          h("span", { class: "dr-rt" }, h("span", { class: "dr-t1", text: "Send a file" }), h("span", { class: "dr-t2", text: "Photo library, camera or Files, then pick where it goes" })),
          h("span", { class: "dr-chev" }, icon("chev", 16, 2.2))),
        h("div", { class: "dr-row dr-wide" },
          h("span", { class: "dr-ico" }, icon("hand")),
          h("span", { class: "dr-rt" }, h("span", { class: "dr-t1", text: "Drag and drop" }), h("span", { class: "dr-t2", text: "iPad, Mac and Omarchy: drop files on this window to send them to the inbox." })))),
      h("p", { class: "dr-fine", text: `The paperclip in any conversation sends here too. iOS doesn’t let web apps appear in other apps’ share sheets, so there’s no “Send to ${boxName}” there.` }),
      h("div", { class: "dr-pad" })].flat().filter(Boolean));
  }

  // ---- send: pick files, then where ----
  async function pickDest(files) {
    state.projects = await loadProjects(api);
    // Newest first from the hub; a reinstalled app or cleared browser leaves its old id behind
    // under the same name, so only the most recently seen device of each name is offered.
    const seen = new Set([myDeviceName()]);
    state.devices = (await loadDevices(api)).filter(d => d.id !== myId() && !seen.has(d.name) && seen.add(d.name));
    let last = "inbox"; try { last = JSON.parse(localStorage.getItem("hub.drop.lastDest")) || "inbox"; } catch { /* none */ }
    const opts = [
      { id: "inbox", name: `${boxName} inbox`, sub: `~/Drop on the ${boxName}`, ic: "tray" },
      { id: "secretary", name: "Secretary", sub: "Reads it: deadlines, events, anything to act on", ic: "person" },
      { id: "study", name: "Study", sub: "For the Study sector: notes, readings, a problem to go over", ic: "book" },
      ...state.projects.map(p => ({ id: "project:" + p.id, name: p.name, sub: "Project files", ic: "folder" })),
      ...state.devices.map(d => ({ id: "device:" + d.id, name: d.name, sub: d.push ? "Another of your devices · you'll be notified there" : "Another of your devices · shows in its Drop", ic: "phone" })),
    ];
    if (!opts.some(o => o.id === last)) last = "inbox";
    return new Promise(resolve => {
      let sel = last;
      const note = h("input", { class: "dr-note-in", type: "text", placeholder: "Add a note (optional)", maxlength: "200", "aria-label": "Note" });
      const list = h("div", { class: "dr-group" });
      const names = files.length === 1 ? files[0].name : `${files.length} files`;
      const paint = () => list.replaceChildren(...opts.map(o => h("button", { class: "dr-row" + (o.id === sel ? " dr-sel" : ""), type: "button", "data-pick": o.id, role: "radio", "aria-checked": o.id === sel },
        h("span", { class: "dr-ico" }, icon(o.ic)),
        h("span", { class: "dr-rt" }, h("span", { class: "dr-t1", text: o.name }), h("span", { class: "dr-t2", text: o.sub })),
        o.id === sel ? h("span", { class: "dr-ok" }, icon("check", 18, 2.8)) : null)));
      paint();
      const close = v => { ov.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
      const onKey = e => { if (e.key === "Escape") close(null); };
      const ov = h("div", { class: "dr-ov dr-ov-sheet" },
        h("div", { class: "dr-sheet", role: "dialog", "aria-label": "Send to" },
          h("div", { class: "dr-sh" }, h("button", { class: "dr-hb", type: "button", "data-close": "1" }, "Cancel"), h("b", { text: `Send ${names} to…` }), h("button", { class: "dr-hb dr-strong", type: "button", "data-go": "1" }, "Send")),
          list, h("div", { class: "dr-notewrap" }, note)));
      ov.addEventListener("click", e => {
        const t = e.target.closest("[data-pick],[data-close],[data-go]");
        if (e.target === ov || (t && t.dataset.close)) return close(null);
        if (t && t.dataset.pick) { sel = t.dataset.pick; paint(); }
        if (t && t.dataset.go) close({ dest: sel, note: note.value.trim() });
      });
      document.addEventListener("keydown", onKey);
      document.body.append(ov);
    });
  }

  async function sendFiles(files, dest) {
    files = [...files];
    if (!files.length) return;
    let choice = dest ? { dest, note: "" } : await pickDest(files);
    if (!choice) return;
    ctx.toast && ctx.toast(`Sending ${files.length === 1 ? files[0].name : files.length + " files"} to ${destLabel(choice.dest)}`);
    upload(files, choice.dest, { note: choice.note }).then(rows => { if (alive) reload(); return rows; });
  }
  fileInput.addEventListener("change", () => { const fl = [...fileInput.files]; fileInput.value = ""; sendFiles(fl); });

  // ---- preview ----
  function openPreview(f) {
    if (f.new) { f.new = false; state.newCount = Math.max(0, state.newCount - 1); api(`/api/drop/${f.id}/seen`, { method: "POST", body: {} }).catch(() => {}); draw(); }
    const kind = kindOf(f);
    const url = f.url;
    let shareFile = null, shareTried = false;
    const canShareFiles = typeof navigator.canShare === "function" && typeof navigator.share === "function";
    const warm = () => {
      if (shareTried || !canShareFiles || f.size > 60e6) return;
      shareTried = true;
      fetch(url).then(r => r.blob()).then(b => { shareFile = new File([b], f.name, { type: f.type }); }).catch(() => {});
    };
    const view = h("div", { class: "dr-view" });
    let cleanup = () => {};
    if (kind === "image") view.append(h("img", { class: "dr-img", src: url, alt: f.name }));
    else if (kind === "pdf") view.append(h("iframe", { class: "dr-pdf", src: url, title: f.name }));
    else if (kind === "audio") view.append(h("div", { class: "dr-aud" }, icon("music", 48, 1.4), h("audio", { controls: true, preload: "metadata", src: url })));
    else if (kind === "video") view.append(h("video", { class: "dr-img", controls: true, playsinline: true, preload: "metadata", src: url }));
    else if (kind === "text" && f.size <= 400e3) {
      const pre = h("pre", { class: "dr-pre", text: "Loading…" }); view.append(pre);
      fetch(url).then(r => r.text()).then(t => { pre.textContent = t; }).catch(() => { pre.textContent = "Couldn't load a preview."; });
    } else view.append(h("div", { class: "dr-nop" }, icon(KIND_ICON[kind], 48, 1.4), h("b", { text: f.name }), h("span", { text: `${ext(f.name) || "File"} · ${fmtSize(f.size)} · no preview here` }), h("span", { text: "Use Share or save to open it in another app." })));
    const proj = f.dest.startsWith("project:") ? f.dest.slice(8) : null;
    const meta = [fmtSize(f.size), f.incoming ? (f.direction === "from_box" ? `from the ${boxName}${f.author ? " · " + f.author : ""}` : `from ${f.author || "another device"}`) : `sent to ${destLabel(f.dest)}`].join(" · ");
    const close = () => { cleanup(); ov.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = e => { if (e.key === "Escape") close(); };
    const shareBtn = (cls, label) => h("button", { class: cls, type: "button", "data-q": "share", "aria-label": label || "Share or save" }, icon("share", cls === "dr-ibtn" ? 22 : 16, 2), label || null);
    const ov = h("div", { class: "dr-ov" },
      h("div", { class: "dr-ql", role: "dialog", "aria-label": "Preview" },
        h("header", { class: "dr-qh" }, h("button", { class: "dr-hb dr-strong", type: "button", "data-q": "close" }, "Done"),
          h("span", { class: "dr-qt" }, h("b", { text: f.name }), h("small", { text: meta })), shareBtn("dr-ibtn")),
        h("div", { class: "dr-qb" }, view),
        h("footer", { class: "dr-qf" }, shareBtn("dr-cap", "Share or save"),
          proj ? h("button", { class: "dr-cap", type: "button", "data-q": "proj" }, icon("grid", 16, 2), `Open in ${destLabel(f.dest)}`) : null,
          h("button", { class: "dr-cap dr-del", type: "button", "data-q": "remove" }, icon("trash", 16, 2), "Remove"))));
    ov.addEventListener("click", async e => {
      const b = e.target.closest("[data-q]");
      if (!b) return;
      const act = b.dataset.q;
      if (act === "close") close();
      else if (act === "proj") { close(); ctx.go && ctx.go(`#/builder/${proj}`); }
      else if (act === "remove") {
        close();
        try {
          await api(`/api/drop/${f.id}`, { method: "DELETE", body: {} });
          ctx.toast && ctx.toast(`Removed ${f.name}`, { undo: () => api(`/api/drop/${f.id}/restore`, { method: "POST", body: {} }).then(reload).catch(() => {}) });
          reload();
        } catch { ctx.toast && ctx.toast("Couldn't remove it"); }
      } else if (act === "share") {
        // iOS keeps the tap's permission to share only briefly, so the file is fetched in advance when it is small.
        try {
          if (canShareFiles) {
            if (!shareFile) { const b2 = await (await fetch(url)).blob(); shareFile = new File([b2], f.name, { type: f.type }); }
            if (navigator.canShare({ files: [shareFile] })) { await navigator.share({ files: [shareFile], title: f.name }); return; }
          }
        } catch (err) { if (err && err.name === "AbortError") return; }
        const a = h("a", { href: url + "?download=1", download: f.name }); document.body.append(a); a.click(); a.remove();
      }
    });
    document.addEventListener("keydown", onKey);
    document.body.append(ov);
    warm();
  }

  // ---- the screen's one listener ----
  root.addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    if (act === "send") fileInput.click();
    else if (act === "rename") {
      const n = (prompt("Name for this device", myDeviceName()) || "").trim().slice(0, 40);
      if (n) { try { localStorage.setItem("hub.device.name", n); } catch { /* private mode */ } hello(api).then(() => { if (alive) draw(); }); draw(); }
    }
    else if (act === "open") { const f = state.files.find(x => x.id === Number(b.dataset.id)); if (f) openPreview(f); }
    else if (act === "cancel") { const t = transfers.find(x => x.id === Number(b.dataset.x)); if (t && t.xhr) t.xhr.abort(); }
    else if (act === "retry") { const t = transfers.find(x => x.id === Number(b.dataset.x)); if (t) send(t); }
  });

  // ---- drag and drop: anywhere on the window while this screen is open ----
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  const veil = h("div", { class: "dr-veil", hidden: true }, h("div", { text: `Drop into the ${boxName} inbox` }));
  document.body.append(veil);
  let depth = 0;
  const onEnter = e => { if (hasFiles(e)) { depth++; veil.hidden = false; e.preventDefault(); } };
  const onOver = e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } };
  const onLeave = e => { if (hasFiles(e) && --depth <= 0) { depth = 0; veil.hidden = true; } };
  const onDrop = e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; veil.hidden = true; sendFiles(e.dataTransfer.files, "inbox"); };
  window.addEventListener("dragenter", onEnter); window.addEventListener("dragover", onOver);
  window.addEventListener("dragleave", onLeave); window.addEventListener("drop", onDrop);

  const offEvents = ctx.on ? ctx.on("drop", reload) : () => {};
  // A progress tick only moves the bar; a change in which transfers exist or how they ended redraws the screen.
  let sig = "";
  const offTransfers = onTransfers(() => {
    if (!alive || !state.loaded) return;
    const now = transfers.filter(t => t.state !== "done");
    const s = now.map(t => t.id + t.state + t.error).join("|");
    if (s !== sig) { sig = s; draw(); return; }
    for (const t of now) {
      const row = body.querySelector(`[data-xr="${t.id}"]`);
      if (!row || t.state !== "sending") continue;
      const bar = row.querySelector(".dr-bar"), txt = row.querySelector(".dr-xt");
      if (bar) { bar.firstChild.style.width = t.pct + "%"; bar.setAttribute("aria-valuenow", t.pct); }
      if (txt) txt.textContent = `To ${destLabel(t.dest)} · ${fmtSize(t.size)} · ${t.pct}%`;
    }
  });
  draw();
  loadProjects(api); // names for the project rows
  hello(api).then(() => { if (alive) draw(); });
  load();
  return () => {
    alive = false; clearTimeout(timer); offEvents && offEvents(); offTransfers();
    window.removeEventListener("dragenter", onEnter); window.removeEventListener("dragover", onOver);
    window.removeEventListener("dragleave", onLeave); window.removeEventListener("drop", onDrop);
    veil.remove();
    for (const ov of document.querySelectorAll(".dr-ov")) ov.remove();
  };
}

// The Drop tab and sidebar row carry a count of files from the box the owner hasn't opened.
let badgeWired = false, saidHello = false;
async function navItems(ctx) {
  boxName = ctx.boxName || boxName;
  let n = 0;
  try { n = (await ctx.api("/api/drop?limit=1&device=" + myId())).new || 0; } catch { /* offline: no badge */ }
  if (!saidHello) {   // once per app start, not on every badge refresh
    saidHello = true; hello(ctx.api);
    // An installed app stays alive for days: say so again when it comes back to the front in another zone.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && myZone() !== sentZone) hello(ctx.api); });
  }
  if (ctx.setBadge) ctx.setBadge("drop", n, true);
  if (!badgeWired && ctx.on) { badgeWired = true; ctx.on("drop", () => ctx.refreshNav && ctx.refreshNav("drop")); }
  return [{ path: "drop", label: "Drop", icon: "tray", badge: n || undefined }];
}

export default {
  id: "drop",
  section: false, // one sidebar row, not a folding section
  nav: navItems,
  tab: { path: "drop", label: "Drop", icon: "tray" },
  render,
  talk: () => null, // Drop talks to whoever the owner last talked to
};
