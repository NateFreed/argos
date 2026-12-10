/* Sound out (pattern from trumpet-practice's src/audio/output.js).
   On iPhone and iPad, Web Audio starts in the "ambient" audio session, which the Silent
   switch mutes. Asking for "playback" (navigator.audioSession, Safari 16.4+) lets spoken
   replies play in Silent mode. The AudioContext must first be made from a tap. */
let ctx = null;

/** Sets the iOS audio session type; elsewhere a no-op. onlyFromAuto leaves a type someone else chose. */
export function setSession(type, onlyFromAuto = false) {
  try {
    const s = navigator.audioSession;
    if (s && (!onlyFromAuto || s.type === 'auto')) s.type = type;
  } catch (e) {}
}

/** The one AudioContext for the app. Call from a tap. */
export function ensureAudio() {
  try {
    if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null; ctx = new AC(); }
    setSession('playback', true);
    // iOS leaves the context 'interrupted' after a call, Siri or a headphone change,
    // and it stays silent until resumed from a tap.
    if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume();
  } catch (e) { ctx = null; }
  return ctx;
}

function tone(freq, t0, dur, vol) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = 'triangle'; o.frequency.value = freq;
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol, t0 + .02);
  g.gain.setValueAtTime(vol, t0 + dur - .1); g.gain.linearRampToValueAtTime(0, t0 + dur);
  o.connect(g); g.connect(ctx.destination); o.start(t0); o.stop(t0 + dur + .02);
}

/** A short two-note chime. Returns false when audio isn't available. */
export function chime() {
  if (!ensureAudio()) return false;
  const t = ctx.currentTime + .03;
  tone(784, t, .22, .2); tone(1175, t + .2, .45, .2);
  return true;
}
