/* Self-update for the installed app (pattern from trumpet-practice's src/core/updates.js).
   A Home Screen app resumes where it left off instead of reloading, so it can keep running
   old code for days. The hub serves version.txt, a hash of everything the app ships. The app
   checks it when it comes back to the front, on focus and every 10 minutes: if it changed, it
   shows "New version, tap to reload". It reloads by itself only when it was away for a minute
   or more and nothing is open; it never reloads mid-conversation or over an open sheet. */

const AWAY_MS = 60 * 1000;
const EVERY_MS = 10 * 60 * 1000;
let running = null, hiddenAt = 0, note = null, busy = () => false, lastCheck = 0;

export async function liveVersion() {
  try {
    const r = await fetch('/version.txt', { cache: 'no-store' });
    return r.ok ? (await r.text()).trim() || null : null;
  } catch (e) { return null; }
}

/** Something that must not be interrupted by a reload (a conversation) registers here. */
export function setBusyCheck(fn) { busy = fn; }
export function runningVersion() { return running; }

function offerReload() {
  if (note) return;
  note = document.getElementById('upd') || document.createElement('button');
  note.type = 'button'; note.className = note.id ? '' : 'update-note';
  note.textContent = 'New version, tap to reload';
  note.hidden = false;
  note.addEventListener('click', () => { if (!busy()) location.reload(); });
  if (!note.isConnected) document.body.appendChild(note);
}

async function check(away) {
  lastCheck = Date.now();
  const v = await liveVersion();
  if (!v || !running || v === running) return;
  if (away && !busy()) location.reload(); else offerReload();
}
/** Checks now (at most once a minute). */
export function checkNow() { if (Date.now() - lastCheck > 60 * 1000) check(false); }

export const ready = liveVersion().then(v => { running = v; lastCheck = Date.now(); return v; });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  const away = hiddenAt && Date.now() - hiddenAt >= AWAY_MS;
  hiddenAt = 0;
  check(away);
});
setInterval(() => { if (document.visibilityState === 'visible') check(false); }, EVERY_MS);
