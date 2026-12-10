/* Speaking text aloud from the box (the narrator voice through POST /api/voice/speak), for briefs and other
   "Play" buttons. iPhone rules, all handled here:
   - One HTMLAudioElement for the whole app, not Web Audio: Web Audio starts in the "ambient"
     session, which the Silent switch mutes; a media element with navigator.audioSession.type =
     'playback' plays in Silent mode, keeps playing with the screen locked and gets the Lock
     Screen's Now Playing controls (Media Session).
   - iOS only lets audio start inside the user's tap. unlock() must run synchronously in the tap
     handler, before any await: it sets the session and plays a short silent clip on the element,
     which lets the same element play the fetched sentences later.
   - Never autoplays: nothing here runs except from a Play tap. */

let el = null, silentUrl = null;

function silentWav() {
  if (silentUrl) return silentUrl;
  const n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  silentUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  return silentUrl;
}

export function audioEl() {
  if (!el) {
    el = new Audio();
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
  }
  return el;
}

/** Sets the iPhone/iPad audio session (Safari 16.4+); elsewhere a no-op. */
export function setSession(type) {
  try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch (e) {}
}

/** Call synchronously from the tap (no await before it). Returns the unlocked element. */
export function unlock() {
  setSession('playback');
  const a = audioEl();
  if (!a.dataset.unlocked) {
    try {
      a.src = silentWav();
      const p = a.play();
      if (p && p.then) p.then(() => { a.dataset.unlocked = '1'; }, () => {});
    } catch (e) {}
  }
  return a;
}

/** Splits text into sentences for speaking one at a time (first words come quickly). */
export function sentences(text) {
  const out = [];
  for (const para of String(text || '').split(/\n+/)) {
    const parts = para.match(/[^.!?…]+(?:[.!?…]+["”’)]*|$)\s*/g) || [];
    let cur = '';
    for (const p of parts) {
      cur += p;
      if (cur.trim().length >= 24 || /[.!?…]["”’)]*\s*$/.test(cur) && cur.trim().length > 2) { out.push(cur.trim()); cur = ''; }
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out.filter(s => /[\p{L}\p{N}]/u.test(s));
}

const CHARS_PER_S = 14;   // a first guess at the length before the audio is made

/**
 * A player for one text, sentence by sentence. Make it and call play() from the tap.
 *   new SentencePlayer({ text, title, artist, rate, onState(state), onProgress(pos, total), onSentence(i, text) })
 *   state: 'loading' | 'playing' | 'paused' | 'ended' | 'error'
 */
export class SentencePlayer {
  constructor(o) {
    this.o = o; this.list = sentences(o.text); this.i = 0;
    this.dur = this.list.map(s => s.length / CHARS_PER_S / (o.rate || 1));
    this.urls = new Map(); this.loading = new Map(); this.state = 'paused';
    this.a = audioEl(); this.offset = 0; this.ctl = new AbortController();
    this.onTime = () => this.progress();
    this.onEnded = () => { if (this.a.dataset.owner !== this.id) return; this.next(); };
    this.onPause = () => { if (this.a.dataset.owner === this.id && this.state === 'playing' && !this.switching) this.set('paused'); };
    this.id = 'p' + Math.random().toString(36).slice(2);
  }
  set(st) { this.state = st; this.o.onState && this.o.onState(st); this.media(); }
  total() { return this.dur.reduce((a, b) => a + b, 0); }
  pos() { return this.dur.slice(0, this.i).reduce((a, b) => a + b, 0) + (this.a.dataset.owner === this.id ? this.a.currentTime || 0 : this.offset); }
  progress() { this.o.onProgress && this.o.onProgress(Math.min(this.pos(), this.total()), this.total()); this.positionState(); }

  async fetchOne(i) {
    if (this.urls.has(i)) return this.urls.get(i);
    if (!this.loading.has(i)) {
      this.loading.set(i, (async () => {
        const r = await fetch('/api/voice/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: this.ctl.signal,
          body: JSON.stringify({ text: this.list[i], speed: this.o.rate || undefined }) });
        if (!r.ok) throw new Error(r.status === 404 ? 'no_voice' : `voice ${r.status}`);
        const url = URL.createObjectURL(new Blob([await r.arrayBuffer()], { type: r.headers.get('content-type') || 'audio/wav' }));
        this.urls.set(i, url);
        return url;
      })());
    }
    return this.loading.get(i);
  }

  /** From the tap: unlock synchronously, then start (or resume). */
  play() {
    unlock();
    for (const a of document.querySelectorAll('audio')) if (a !== this.a) a.pause();
    if (!this.list.length) { this.set('ended'); return; }
    if (this.state === 'paused' && this.a.dataset.owner === this.id && this.a.src) {
      this.set('playing'); this.a.play().catch(() => this.set('paused')); return;
    }
    this.start(this.i, this.offset);
  }
  async start(i, offset = 0) {
    this.i = i; this.offset = offset;
    this.set('loading');
    let url;
    try { url = await this.fetchOne(i); } catch (e) { if (e.name !== 'AbortError') { this.err = e; this.set('error'); } return; }
    if (this.state !== 'loading' || this.i !== i) return;
    const a = this.a;
    a.removeEventListener('timeupdate', this.onTime); a.removeEventListener('ended', this.onEnded); a.removeEventListener('pause', this.onPause);
    a.addEventListener('timeupdate', this.onTime); a.addEventListener('ended', this.onEnded); a.addEventListener('pause', this.onPause);
    a.dataset.owner = this.id;
    this.switching = true;
    a.src = url;
    const go = () => {
      a.removeEventListener('loadedmetadata', go);
      if (Number.isFinite(a.duration) && a.duration > 0) this.dur[i] = a.duration;
      if (offset) try { a.currentTime = Math.min(offset, Math.max(0, a.duration - 0.05)); } catch (e) {}
    };
    a.addEventListener('loadedmetadata', go);
    a.playbackRate = 1;
    a.play().then(() => { this.switching = false; this.set('playing'); this.o.onSentence && this.o.onSentence(i, this.list[i]); },
      () => { this.switching = false; this.set('paused'); });
    for (let k = 1; k <= 2; k++) if (i + k < this.list.length) this.fetchOne(i + k).catch(() => {});
  }
  next() {
    if (this.i + 1 < this.list.length) this.start(this.i + 1, 0);
    else { this.i = this.list.length - 1; this.set('ended'); this.progress(); }
  }
  pause() { if (this.a.dataset.owner === this.id) { this.offset = this.a.currentTime; this.a.pause(); } this.set('paused'); }
  toggle() { if (this.state === 'playing' || this.state === 'loading') this.pause(); else this.play(); }
  /** Seconds to skip (±15), or an absolute position with to(). */
  skip(d) { this.to(this.pos() + d); }
  to(t) {
    t = Math.max(0, Math.min(t, this.total() - 0.1));
    let i = 0, acc = 0;
    while (i < this.list.length - 1 && acc + this.dur[i] <= t) { acc += this.dur[i]; i++; }
    const playing = this.state === 'playing' || this.state === 'loading';
    if (i === this.i && this.a.dataset.owner === this.id && this.a.src) { try { this.a.currentTime = t - acc; } catch (e) {} this.offset = t - acc; this.progress(); return; }
    this.i = i; this.offset = t - acc;
    if (playing) this.start(i, t - acc); else { if (this.a.dataset.owner === this.id) this.a.removeAttribute('src'); this.a.dataset.owner = ''; this.progress(); }
  }
  stop() {
    this.ctl.abort();
    if (this.a.dataset.owner === this.id) { this.a.pause(); this.a.dataset.owner = ''; }
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
    if (navigator.mediaSession && this.mediaSet) { try { navigator.mediaSession.metadata = null; } catch (e) {} }
  }
  /* Lock Screen Now Playing (Media Session). */
  media() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    try {
      if (!this.mediaSet) {
        this.mediaSet = true;
        if (window.MediaMetadata) ms.metadata = new MediaMetadata({ title: this.o.title || 'Brief', artist: this.o.artist || '', artwork: [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
        ms.setActionHandler('play', () => this.play());
        ms.setActionHandler('pause', () => this.pause());
        ms.setActionHandler('seekbackward', () => this.skip(-15));
        ms.setActionHandler('seekforward', () => this.skip(15));
        try { ms.setActionHandler('seekto', e => this.to(e.seekTime || 0)); } catch (e) {}
      }
      ms.playbackState = this.state === 'playing' ? 'playing' : 'paused';
    } catch (e) {}
  }
  positionState() {
    try { navigator.mediaSession && navigator.mediaSession.setPositionState && navigator.mediaSession.setPositionState({ duration: Math.max(this.total(), 0.1), position: Math.min(this.pos(), this.total()), playbackRate: 1 }); } catch (e) {}
  }
}
