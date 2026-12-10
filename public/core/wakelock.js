/* Keeps the screen on, e.g. during a voice conversation (pattern from trumpet-practice's
   src/core/wakelock.js). The system drops the lock whenever the app is hidden, so it is
   asked for again when the app comes back, for as long as it's wanted. */
let wl = null, wanted = false;

export async function keepAwake() {
  wanted = true;
  try {
    if (!wl && navigator.wakeLock) {
      wl = await navigator.wakeLock.request('screen');
      wl.addEventListener('release', () => { wl = null; });
    }
  } catch (e) {}
  return !!wl;
}

export async function letSleep() {
  wanted = false;
  try { await wl?.release(); } catch (e) {}
  wl = null;
}

export const wakeLockSupported = () => 'wakeLock' in navigator;

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wanted) keepAwake();
});
