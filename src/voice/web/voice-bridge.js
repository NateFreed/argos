/* voice-bridge.js: the real voice loop for the review prototypes, served by the hub at
   /review/voice-bridge.js. Contract: design/shared/voice-bridge.md (window.NucVoice).

     your speech -> the speech recognizer on the box (/api/voice/stt)
     the reply   -> the local model on the box (/api/voice/reply, streamed)
     spoken by   -> the box's voice (the narrator, or Kokoro if it's down) (/api/voice/speak, a sentence at a time)

   The bridge does the mic, speech detection (Silero VAD in the browser, from /review/vendor/),
   end of turn (1 s without likely speech, however loud the room), "send now", talking over a
   reply, "stop" on its own, sentence-by-sentence speech at the chosen speed, the agent's tools
   (add_task and the speed here, note_request and ask_claude on the hub), the wake lock and
   iPhone audio. Pages only call NucVoice.start / NucVoice.ask and draw what the callbacks say.

   The pure parts (turn-taking, the detectors, resampling, sentence splitting, WAV) are also
   exported for `bun test` when this file is loaded with require(). */
(function () {
  'use strict';

  /* ======================= pure parts (tested with bun test) ======================= */

  const TUNING = {
    rate: 16000,           // what Whisper and Silero want
    frameSamples: 512,     // 32 ms, Silero's frame at 16 kHz
    endSilenceMs: 1000,    // a turn ends 1 s after the last frame that was likely speech, however loud the room
    minSpeechMs: 300,      // shorter turns are ignored (coughs, clicks, "mm")
    minSpeechFrames: 4,    //   as are turns with fewer likely-speech frames than this
    preRollMs: 320,        // audio kept from before the speech started
    trailMs: 300,          // audio kept after the last word
    maxTurnMs: 45000,      // a turn is cut here
    pStart: 0.5,           // speech probability that counts as speech
    pKeep: 0.35,           // the softer level that still counts as the tail of a word (kept in the audio)
    startFrames: 3,        // 96 ms of likely speech opens a turn...
    startDb: 6,            //   if it is also this much above the room's noise
    minStartDbfs: -55,     //   and at least this loud (far-off voices and murmurs don't start a turn)
    keepDb: 3,             // likely speech this far above the room's noise keeps a turn open
    pBarge: 0.7,           // talking over a reply needs likelier speech,
    bargeDb: 12,           //   this much louder than the room (the reply's own echo isn't),
    minBargeDbfs: -40,
    bargeMs: 250,          //   for this long
    bargeGapFrames: 2,     //   (dips this short don't reset the count)
    pFloor: 0.2,           // frames less likely than this teach the room's noise level
    keepListenMs: 15000,   // audio kept while listening, for endTurn() when nothing was detected
  };

  function frameDb(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    return Math.max(-100, 10 * Math.log10(sum / frame.length + 1e-10));
  }

  /** Turn-taking from per-frame speech probabilities (Silero, or EnergyProb as a fallback).
      push(frame, p) takes 32 ms frames of 16 kHz audio and returns events:
        {type:'start'}                              likely speech began
        {type:'turn', audio, speechMs, silenceMs}   a turn ended (send it)
        {type:'short', speechMs}                    a turn too short to count (ignored)
        {type:'barge'}                              talking over a reply; a new turn has begun
      Loudness alone never opens or holds a turn: a fan or the air conditioning is not speech. */
  class Turns {
    constructor(tuning) {
      this.t = Object.assign({}, TUNING, tuning || {});
      this.frameMs = this.t.frameSamples / this.t.rate * 1000;
      this.ringMax = this.frames(this.t.preRollMs + this.t.bargeMs + 600);
      this.listenMax = this.frames(this.t.keepListenMs);
      this.mode = 'listen';
      this.floor = null;
      this.ring = [];
      this.listenBuf = [];
      this.frameNo = 0;
      this.lastDb = -100; this.lastP = 0;
      this.resetTurn();
    }
    frames(ms) { return Math.round(ms / this.frameMs); }
    ms(n) { return n * this.frameMs; }
    resetTurn() {
      this.inTurn = false; this.turn = []; this.run = 0;
      this.firstPos = -1; this.lastPos = -1; this.lastKeep = -1; this.positives = 0;
      this.bargeRun = 0; this.bargeGap = 0; this.bargeOnset = 0;
    }
    /** 'listen': turns end on silence. 'barge': a reply is on its way or playing, and only clear,
        loud speech counts. 'off': nothing is detected. */
    setMode(mode) {
      if (mode === this.mode) return;
      this.mode = mode;
      this.resetTurn();
      this.listenBuf = [];
    }
    thresholds() {
      const t = this.t, f = this.floor == null ? -70 : this.floor;
      return { floor: f, start: Math.max(f + t.startDb, t.minStartDbfs), keep: f + t.keepDb, barge: Math.max(f + t.bargeDb, t.minBargeDbfs), pStart: t.pStart, pBarge: t.pBarge };
    }
    updateFloor(db, p) {
      if (p >= this.t.pFloor) return;
      if (this.floor == null) { this.floor = db; return; }
      const k = db < this.floor ? 0.2 : 0.02;
      this.floor = Math.min(-10, Math.max(-100, this.floor + k * (db - this.floor)));
    }
    push(frame, p) {
      const t = this.t, ev = [];
      const db = frameDb(frame);
      const idx = this.frameNo++;        // this frame's number; ring[k] is frame frameNo - ring.length + k
      this.lastDb = db; this.lastP = p;
      this.ring.push(frame);
      if (this.ring.length > this.ringMax) this.ring.shift();
      const th = this.thresholds();      // against the floor before this frame
      this.updateFloor(db, p);
      if (this.mode === 'off') return ev;

      if (this.mode === 'barge') {
        if (p >= t.pBarge && db >= th.barge) {
          if (!this.bargeRun) this.bargeOnset = idx;
          this.bargeRun++; this.bargeGap = 0;
        } else if (this.bargeRun && ++this.bargeGap > t.bargeGapFrames) { this.bargeRun = 0; this.bargeGap = 0; }
        if (this.ms(this.bargeRun) >= t.bargeMs) {
          const from = Math.max(0, this.bargeOnset - this.frames(t.preRollMs) - (this.frameNo - this.ring.length));
          const onset = this.bargeOnset, run = this.bargeRun;
          this.mode = 'listen';
          this.resetTurn();
          this.listenBuf = [];
          this.inTurn = true; this.turn = this.ring.slice(from);
          this.firstPos = onset; this.lastPos = idx; this.lastKeep = idx; this.positives = run;
          ev.push({ type: 'barge' });
        }
        return ev;
      }

      if (!this.inTurn) {
        this.listenBuf.push(frame);
        if (this.listenBuf.length > this.listenMax) this.listenBuf.shift();
        this.run = p >= t.pStart && db >= th.start ? this.run + 1 : 0;
        if (this.run >= t.startFrames) {
          this.inTurn = true;
          this.turn = this.ring.slice(-(this.frames(t.preRollMs) + this.run));
          this.firstPos = idx - this.run + 1; this.lastPos = idx; this.lastKeep = idx; this.positives = this.run;
          this.run = 0;
          ev.push({ type: 'start' });
        }
        return ev;
      }

      this.turn.push(frame);
      if (p >= t.pStart && db >= th.keep) { this.lastPos = idx; this.positives++; }
      if (p >= t.pKeep) this.lastKeep = idx;
      // The hard rule: 1 s with no likely speech ends the turn, whatever the loudness.
      if (this.ms(idx - this.lastPos) >= t.endSilenceMs || this.ms(this.turn.length) >= t.maxTurnMs) ev.push(this.finish(false));
      return ev;
    }
    finish(forced) {
      const t = this.t, idx = this.frameNo - 1;
      const speechMs = this.lastPos >= 0 ? this.ms(this.lastPos - this.firstPos + 1) : 0;
      const keepTo = Math.min(idx, Math.max(this.lastPos, this.lastKeep) + this.frames(t.trailMs));
      const frames = this.turn.slice(0, this.turn.length - (idx - keepTo));
      const silenceMs = this.lastPos >= 0 ? this.ms(idx - this.lastPos) : 0;
      const positives = this.positives;
      this.resetTurn();
      this.listenBuf = [];
      if (!forced && (speechMs < t.minSpeechMs || positives < t.minSpeechFrames)) return { type: 'short', speechMs };
      return { type: 'turn', audio: concat(frames), speechMs, silenceMs, forced: !!forced };
    }
    /** "Send now": ends the turn at once. With no turn detected, sends what was heard while listening. */
    endTurn() {
      if (this.mode !== 'listen') return null;
      if (this.inTurn) return this.finish(true);
      if (!this.listenBuf.length) return null;
      const audio = concat(this.listenBuf);
      this.listenBuf = []; this.run = 0;
      return { type: 'turn', audio, speechMs: 0, silenceMs: 0, forced: true };
    }
  }

  /** A stand-in for Silero when it can't load: loudness over an adaptive floor, as a probability.
      It can't tell a fan from a voice; Silero can. */
  class EnergyProb {
    constructor() { this.floor = null; this.kind = 'energy'; }
    prob(frame) {
      const db = frameDb(frame);
      if (this.floor == null) this.floor = Math.min(db, -30);
      const p = Math.max(0, Math.min(1, (db - this.floor - 6) / 8));
      const k = db < this.floor ? 0.2 : p >= 0.5 ? 0.0005 : 0.02;
      this.floor = Math.min(-20, Math.max(-95, this.floor + k * (db - this.floor)));
      return p;
    }
  }

  /** Silero VAD (v5/v6 interface) on onnxruntime-web: the probability that a 512-sample frame is
      speech. Each frame carries the last 64 samples of the one before, as silero-vad's own wrapper does. */
  class Silero {
    constructor(ort, session) {
      this.ort = ort; this.session = session; this.kind = 'silero';
      this.sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(16000)]), []);
      this.reset();
    }
    static async create(ort, modelBytes) {
      const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] });
      return new Silero(ort, session);
    }
    reset() {
      this.state = new this.ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
      this.context = new Float32Array(64);
    }
    async prob(frame) {
      const x = new Float32Array(64 + frame.length);
      x.set(this.context); x.set(frame, 64);
      this.context = frame.slice(-64);
      const out = await this.session.run({ input: new this.ort.Tensor('float32', x, [1, x.length]), state: this.state, sr: this.sr });
      this.state = out.stateN;
      return out.output.data[0];
    }
  }

  /** Speaking speed for Kokoro: 0.8 to 1.4 in steps of 0.05; null if v isn't a number. */
  const RATE = { min: 0.8, max: 1.4, normal: 1.1 };
  function clampRate(v) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    if (!isFinite(n)) return null;
    return Math.round(Math.min(RATE.max, Math.max(RATE.min, n)) * 20) / 20;
  }

  function concat(chunks) {
    let n = 0;
    for (const c of chunks) n += c.length;
    const out = new Float32Array(n);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  /** Streaming resampler (e.g. 48 kHz mic -> 16 kHz): a moving-average low-pass, then linear
      interpolation. Plenty for speech recognition. */
  class Resampler {
    constructor(inRate, outRate) {
      this.ratio = inRate / outRate;
      this.taps = Math.max(1, Math.round(this.ratio));
      this.hist = new Float32Array(this.taps - 1);
      this.buf = new Float32Array(0);
      this.pos = 0;
    }
    push(input) {
      if (this.ratio === 1) return Float32Array.from(input);
      const all = concat([this.hist, input]);
      const lp = new Float32Array(input.length);
      let acc = 0;
      for (let i = 0; i < this.taps - 1; i++) acc += all[i];
      for (let i = 0; i < input.length; i++) {
        acc += all[i + this.taps - 1];
        lp[i] = acc / this.taps;
        acc -= all[i];
      }
      this.hist = all.slice(all.length - (this.taps - 1));
      const buf = concat([this.buf, lp]);
      const out = [];
      let p = this.pos;
      while (p + 1 < buf.length) {
        const i = Math.floor(p), f = p - i;
        out.push(buf[i] * (1 - f) + buf[i + 1] * f);
        p += this.ratio;
      }
      const drop = Math.min(Math.floor(p), buf.length);
      this.buf = buf.slice(drop);
      this.pos = p - drop;
      return Float32Array.from(out);
    }
  }

  /** Cuts a stream of samples into fixed frames. */
  class Framer {
    constructor(size) { this.size = size; this.buf = new Float32Array(0); }
    push(samples) {
      const all = this.buf.length ? concat([this.buf, samples]) : samples;
      const frames = [];
      let at = 0;
      for (; at + this.size <= all.length; at += this.size) frames.push(all.slice(at, at + this.size));
      this.buf = all.slice(at);
      return frames;
    }
  }

  /** 16-bit PCM mono WAV from float samples. */
  function encodeWav(samples, rate) {
    const out = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(out);
    const put = (at, s) => { for (let i = 0; i < 4; i++) v.setUint8(at + i, s.charCodeAt(i)); };
    put(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); put(8, 'WAVE');
    put(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    put(36, 'data'); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Uint8Array(out);
  }

  /** Reads 16-bit PCM WAV into {rate, samples: Float32Array}; null for anything else. */
  function decodeWav(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const s4 = at => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
    if (b.length < 44 || s4(0) !== 'RIFF' || s4(8) !== 'WAVE') return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 12, fmt = null;
    while (at + 8 <= b.length) {
      const id = s4(at);
      let size = v.getUint32(at + 4, true);
      const start = at + 8;
      if (id === 'fmt ') fmt = { format: v.getUint16(start, true), channels: v.getUint16(start + 2, true), rate: v.getUint32(start + 4, true), bits: v.getUint16(start + 14, true) };
      else if (id === 'data') {
        if (!fmt || fmt.format !== 1 || fmt.bits !== 16) return null;
        size = Math.min(size, b.length - start);
        const n = Math.floor(size / 2 / fmt.channels);
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) out[i] = v.getInt16(start + i * 2 * fmt.channels, true) / 32768;
        return { rate: fmt.rate, samples: out };
      }
      at = start + size + (size & 1);
    }
    return null;
  }

  const ABBREV = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'no', 'approx', 'dept', 'est',
    'fig', 'gen', 'gov', 'lt', 'col', 'capt', 'sgt', 'rev', 'hon', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug',
    'sep', 'sept', 'oct', 'nov', 'dec', 'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'sat', 'sun']);

  /** Splits streamed text into sentences for speech. A sentence is only cut once the next
      character is seen, so "3.5" and "e.g. this" stay whole. */
  class SentenceSplitter {
    constructor(opts) { this.maxLen = (opts && opts.maxLen) || 220; this.buf = ''; this.first = true; }
    push(text) {
      this.buf += text;
      const out = [];
      for (;;) {
        const cut = this.findCut();
        if (cut < 0) break;
        const s = this.buf.slice(0, cut).trim();
        this.buf = this.buf.slice(cut);
        if (/[\p{L}\p{N}]/u.test(s)) { out.push(s); this.first = false; }
      }
      return out;
    }
    flush() {
      const out = [];
      while (this.buf.length > this.maxLen) {
        const at = this.longCut();
        const s = this.buf.slice(0, at).trim();
        this.buf = this.buf.slice(at);
        if (/[\p{L}\p{N}]/u.test(s)) out.push(s);
      }
      const s = this.buf.trim();
      this.buf = '';
      if (/[\p{L}\p{N}]/u.test(s)) out.push(s);
      return out;
    }
    findCut() {
      const cut = this.sentenceCut();
      if (this.first) {
        // The first piece is spoken while the rest is still being written, and Kokoro takes about
        // a second per 30 characters, so it is cut at the first pause once it has a few words.
        const early = this.earlyCut();
        if (early > 0 && (cut < 0 || early < cut)) return early;
      }
      return cut >= 0 ? cut : this.buf.length > this.maxLen ? this.longCut() : -1;
    }
    earlyCut() {
      const b = this.buf;
      const m = /^[\s\S]{24,}?(?:,|;| –| —)(?=\s)/u.exec(b);
      if (m && m[0].length <= 140) return m[0].length;
      if (b.length >= 90) {
        const c = /\s(?:and|but|so|because|which|or|then|while|since)\s/.exec(b.slice(30));
        if (c && c.index < 60) return 30 + c.index + 1;
      }
      return -1;
    }
    sentenceCut() {
      const b = this.buf;
      for (let i = 0; i < b.length; i++) {
        const ch = b[i];
        if (ch === '\n') { if (b.slice(0, i).trim()) return i + 1; continue; }
        if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…' && ch !== ';' && ch !== ':') continue;
        if ((ch === ';' || ch === ':') && i < 60) continue; // only to break up long sentences
        let j = i + 1;
        while (j < b.length && /[.!?…"'”’)\]]/.test(b[j])) j++;
        if (j >= b.length) break;            // need to see what comes next
        if (!/\s/.test(b[j])) { i = j - 1; continue; }
        if (ch === '.' && this.isAbbrev(b, i)) continue;
        return j;
      }
      return -1;
    }
    /** Where to break a sentence that is too long to wait for: a comma or dash, else a space. */
    longCut() {
      const head = this.buf.slice(0, this.maxLen);
      let at = Math.max(head.lastIndexOf(', '), head.lastIndexOf(' – '), head.lastIndexOf(' — '));
      if (at < 60) at = head.lastIndexOf(' ');
      return at > 0 ? at + 1 : this.maxLen;
    }
    isAbbrev(b, i) {
      const m = /([\p{L}.]+)$/u.exec(b.slice(Math.max(0, i - 12), i));
      if (!m) return false;
      const word = m[1].toLowerCase();
      if (ABBREV.has(word)) return true;
      if (/^\p{L}$/u.test(word) && /\p{Lu}/u.test(m[1])) return true;          // an initial: "J. Smith"
      if (word.includes('.')) {                                                  // "e.g." "a.m." "U.S."
        const next = /\S/.exec(b.slice(i + 1));
        return !(next && /\p{Lu}/u.test(next[0]));
      }
      return false;
    }
  }

  /** What Kokoro should say: no markdown, links or emoji. */
  function speakable(text) {
    return String(text)
      .replace(/https?:\/\/\S+/g, 'a link')
      .replace(/[*_#`>~|]+/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\p{Extended_Pictographic}️?/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isStopWord(text) {
    return String(text).toLowerCase().replace(/[^a-z]/g, '') === 'stop';
  }

  /** Server-sent events from a fetch body: calls onEvent(name, data) for each. */
  async function readEvents(body, onEvent) {
    const reader = body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let at;
      while ((at = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let name = 'message', data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch (e) { continue; }
        onEvent(name, parsed);
      }
    }
  }

  const internals = { TUNING, Turns, EnergyProb, Silero, RATE, clampRate, Resampler, Framer, SentenceSplitter, encodeWav, decodeWav, speakable, isStopWord, frameDb, readEvents, concat };
  if (typeof module === 'object' && module && module.exports) module.exports = internals;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.NucVoice && window.NucVoice.__bridge) return; // loaded twice

  /* ============================== the browser side ============================== */

  const API = '/api/voice/';
  const MAX_AHEAD = 3;          // sentences fetched or being fetched ahead of the one playing
  const SENTENCE_GAP_S = 0.08;
  const MAX_ROUNDS = 4;         // reply requests in one turn (the page's tools run in between)
  const MAX_QUEUE = 320;        // frames (about 10 s) held while the speech detector loads
  const DETECTOR_WAIT_MS = 8000;
  const ASK_WAIT_MS = 6000;     // how long ask() waits for the first health check
  const DOWN = "The box's model isn't answering right now";
  const ASKING = 'Let me ask Claude.';
  const RATE_KEY = 'nucvoice.rate';
  const HERE = (document.currentScript && document.currentScript.src) || (location.origin + '/review/voice-bridge.js');
  const VENDOR = {
    ort: new URL('vendor/ort-1.22.0/', HERE).href,
    model: new URL('vendor/silero-vad-v6/silero_vad_v6.onnx', HERE).href,
  };

  class VoiceError extends Error {}
  const say = (m) => new VoiceError(m);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function networkError(e) {
    if (e && e.name === 'AbortError') return e;
    if (e instanceof VoiceError) return e;
    return say("Can't reach the hub");
  }

  function httpError(status, service) {
    if (status === 403) return say('The hub refused the request');
    if (status === 413) return say('That was too long to send');
    if (status === 429) return say('The hub is busy. Try again');
    if (status >= 500) return say({ stt: "Speech recognition isn't answering on the box", llm: "The model isn't answering on the box", tts: "The voice isn't answering on the box" }[service] || "The box isn't answering");
    return say('Something went wrong on the box');
  }

  async function post(path, body, type, signal, service) {
    let r;
    try {
      r = await fetch(API + path, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'Content-Type': type },
        body: type === 'application/json' ? JSON.stringify(body) : body,
      });
    } catch (e) { throw networkError(e); }
    if (!r.ok) { r.body && r.body.cancel().catch(() => {}); throw httpError(r.status, service); }
    return r;
  }

  const textOf = (v) => {
    try { return typeof v === 'function' ? String(v() ?? '') : typeof v === 'string' ? v : ''; } catch (e) { return ''; }
  };
  const turnsOf = (v) => {
    try {
      const h = typeof v === 'function' ? v() : v;
      return Array.isArray(h) ? h.filter(t => t && (t.role === 'user' || t.role === 'assistant') && typeof t.text === 'string') : [];
    } catch (e) { return []; }
  };
  function safe(o, name, ...args) {
    try { return o && typeof o[name] === 'function' ? o[name](...args) : undefined; } catch (e) { console.error('NucVoice ' + name + ' callback failed', e); }
  }

  /* ---------- speaking speed: Kokoro's speed, kept on this device ---------- */
  let memRate = null;
  function getRate() {
    let v = null;
    try { v = clampRate(localStorage.getItem(RATE_KEY)); } catch (e) { v = memRate; }
    return v === null ? RATE.normal : v;
  }
  function setRate(r) {
    const v = clampRate(r);
    if (v === null) return getRate();
    memRate = v;
    try { localStorage.setItem(RATE_KEY, String(v)); } catch (e) {}
    return v;
  }

  /* ---------- the agent's tools that run here: add_task (the page) and set_speech_rate ---------- */
  function toolsFor(o) {
    const t = ['set_speech_rate', 'note_request', 'ask_claude'];
    if (typeof o.onAction === 'function') t.unshift('add_task');
    return Array.isArray(o.tools) ? t.filter((n) => o.tools.indexOf(n) >= 0) : t;
  }

  async function runTool(call, o) {
    const a = call.args || {};
    if (call.name === 'set_speech_rate') {
      const value = setRate(a.value);
      safe(o, 'onAction', { type: 'rate', value });
      return { ok: true };
    }
    if (call.name === 'add_task') {
      if (typeof o.onAction !== 'function') return { ok: false, reason: "this screen can't add to-dos" };
      const action = { type: 'add_task', title: String(a.title || ''), urgent: a.urgent === true, note: a.note ? String(a.note) : '', id: String(call.id) };
      // "Sometime in the next two weeks": a window instead of a day; the app's planner finds the time.
      if (a.within_days && !a.when) action.within_days = Number(a.within_days); else action.when = String(a.when || 'today');
      if (Array.isArray(a.needs) && a.needs.length) action.needs = a.needs.map(String);
      if (a.duration_min) action.duration_min = Number(a.duration_min);
      let r;
      try {
        r = await Promise.race([
          Promise.resolve().then(() => o.onAction(action)),
          sleep(5000).then(() => ({ ok: false, reason: "the page didn't answer" })),
        ]);
      } catch (e) {
        console.error('NucVoice onAction callback failed', e);
        return { ok: false, reason: "the page couldn't add it" };
      }
      // Only a clear {ok:true} counts: the agent must not say it's done when it isn't.
      if (r && r.ok === true) return { ok: true };
      return { ok: false, reason: String((r && r.reason) || "the page didn't confirm it").slice(0, 200) };
    }
    return { ok: false, reason: "this screen can't do that" };
  }

  /** Words for a turn where the agent used tools and then said nothing. */
  function summary(steps) {
    const s = steps[steps.length - 1];
    if (!s.result.ok) return "That didn't work" + (s.result.reason ? ': ' + s.result.reason + '.' : '.');
    return { add_task: 'Added.', set_speech_rate: 'Is this better?', note_request: 'Saved for the builders.' }[s.call.name] || 'Done.';
  }

  /** One reply, tools included. Posts /reply; when the agent calls a tool that runs here, runs it
      and posts again with what happened, so its next words match. Resolves with {text, by}, where
      by is 'claude' when the reply is Claude's answer.
      h: { signal, onText(textSoFar, by, piece), onBreak(), onEscalate(state) } */
  async function converse(base, o, h) {
    const steps = [];
    let text = '', by = 'agent';
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const pending = [];
      let failed = null, done = null, sep = text ? ' ' : '';
      if (round) h.onBreak && h.onBreak();
      const r = await post('reply', Object.assign({}, base, { steps, rate: getRate() }), 'application/json', h.signal, 'llm');
      try {
        await readEvents(r.body, (name, data) => {
          if (name === 'delta' && typeof data.text === 'string') {
            const src = data.by === 'claude' ? 'claude' : 'agent';
            if (src !== by) {
              h.onBreak && h.onBreak();
              by = src;
              if (src === 'claude') { text = ''; sep = ''; } else sep = text ? ' ' : '';
            }
            let piece = data.text;
            if (sep) { piece = sep + piece.replace(/^\s+/, ''); sep = ''; }
            text += piece;
            h.onText(text, by, piece);
          } else if (name === 'tool' && data.call && typeof data.call.name === 'string') {
            if (data.result) {
              steps.push({ call: data.call, result: data.result });
              if (data.call.name === 'note_request' && data.result.ok) {
                safe(o, 'onAction', { type: 'request', text: String((data.call.args && data.call.args.text) || ''), id: data.call.args && data.call.args.id });
              }
            } else pending.push(data.call);
          } else if (name === 'claude' && typeof data.state === 'string') {
            h.onEscalate && h.onEscalate(data.state);
          } else if (name === 'done') done = data;
          else if (name === 'error') failed = data.error === 'llm_unavailable' ? httpError(502, 'llm') : say("The box couldn't answer");
        });
      } catch (e) { throw networkError(e); }
      if (failed) throw failed;
      if (!done) {
        if (h.signal && h.signal.aborted) return { text, by };
        throw say("Can't reach the hub");
      }
      if (!pending.length) break;
      for (const call of pending) steps.push({ call, result: await runTool(call, o) });
      if (h.signal && h.signal.aborted) return { text, by };
    }
    if (!text.trim() && steps.length) { text = summary(steps); h.onText(text, by, text); }
    return { text, by };
  }

  /* ---------- the speech detector: Silero VAD on onnxruntime-web, loaded once ---------- */
  let detector = null, prefetched = false;

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => rej(new Error('could not load ' + src));
      document.head.appendChild(s);
    });
  }

  function loadDetector() {
    if (detector) return detector;
    const p = (async () => {
      if (typeof WebAssembly !== 'object') throw new Error('no WebAssembly');
      if (!window.ort) await loadScript(VENDOR.ort + 'ort.wasm.min.js');
      const ort = window.ort;
      ort.env.wasm.numThreads = 1;          // no cross-origin isolation here; one thread is plenty
      ort.env.wasm.wasmPaths = VENDOR.ort;
      ort.env.logLevel = 'error';
      const r = await fetch(VENDOR.model);
      if (!r.ok) throw new Error('model ' + r.status);
      const session = await ort.InferenceSession.create(new Uint8Array(await r.arrayBuffer()), { executionProviders: ['wasm'] });
      return { ort, session };
    })();
    detector = p;
    p.catch((e) => { console.warn('NucVoice: speech detector unavailable', e); if (detector === p) detector = null; });
    return p;
  }

  /** Loads the detector in the background once the box answers, so the first tap doesn't wait. */
  function prefetch() {
    if (prefetched) return;
    prefetched = true;
    setTimeout(() => { loadDetector().catch(() => {}); }, 1000);
  }

  /* ---------- audio: one AudioContext, the iPhone audio session, the wake lock ---------- */
  let ctx = null, workletReady = null, wakeLock = null, prevSession = null;

  function audioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!ctx || ctx.state === 'closed') { ctx = new AC({ latencyHint: 'interactive' }); workletReady = null; }
    return ctx;
  }

  /** From the tap, before any await: iOS only lets audio start inside the user's gesture. */
  function unlockAudio(c) {
    try { if (c.state !== 'running') c.resume(); } catch (e) {}
    try {
      const b = c.createBuffer(1, 1, c.sampleRate), s = c.createBufferSource();
      s.buffer = b; s.connect(c.destination); s.start(0);
    } catch (e) {}
    unlockOut();
  }

  /* Replies play through one HTMLAudioElement, not Web Audio: on iPhone a media element plays in
     Silent mode (Web Audio in the default "ambient" session is muted by the switch) and keeps
     playing with the screen locked. iOS lets an element play later only once it has played inside
     a tap, so unlockOut() plays a short silent clip on it from the tap that starts voice mode. */
  let outEl = null, silentUrl = null;
  function out() {
    if (!outEl && typeof Audio === 'function') {
      outEl = new Audio();
      outEl.preload = 'auto';
      try { outEl.setAttribute('playsinline', ''); } catch (e) {}
    }
    return outEl;
  }
  function silentClip() {
    if (!silentUrl) silentUrl = URL.createObjectURL(new Blob([encodeWav(new Float32Array(800), 16000)], { type: 'audio/wav' }));
    return silentUrl;
  }
  function unlockOut() {
    const a = out();
    if (!a || a.dataset.unlocked) return;
    try {
      a.src = silentClip();
      const p = a.play();
      if (p && p.then) p.then(() => { a.dataset.unlocked = '1'; }, () => {});
    } catch (e) {}
  }

  function setAudioSession() {
    // iPhone/iPad (Safari 16.4+): play-and-record plays in Silent mode and keeps the mic on.
    try {
      const s = navigator.audioSession;
      if (s && s.type !== 'play-and-record') { prevSession = s.type; s.type = 'play-and-record'; }
    } catch (e) {}
  }
  function restoreAudioSession() {
    try { if (prevSession && navigator.audioSession) navigator.audioSession.type = prevSession; } catch (e) {}
    prevSession = null;
  }

  async function keepAwake() {
    try { if (!wakeLock && navigator.wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (e) {}
  }
  function letSleep() { try { wakeLock && wakeLock.release(); } catch (e) {} wakeLock = null; }

  const WORKLET = `
class NucVoiceCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(2048); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('nuc-voice-capture', NucVoiceCapture);`;

  /** Mic -> onSamples(Float32Array at c.sampleRate). AudioWorklet, else ScriptProcessor. */
  async function openCapture(c, stream, onSamples) {
    const src = c.createMediaStreamSource(stream);
    const sink = c.createGain();
    sink.gain.value = 0; // capture nodes must reach the destination to run; this keeps them silent
    sink.connect(c.destination);
    let node = null;
    if (c.audioWorklet && window.AudioWorkletNode) {
      try {
        if (!workletReady) {
          const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
          workletReady = c.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
        }
        await workletReady;
        node = new AudioWorkletNode(c, 'nuc-voice-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        node.port.onmessage = (e) => onSamples(e.data);
      } catch (e) { workletReady = null; node = null; }
    }
    if (!node) {
      node = c.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (e) => onSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    src.connect(node);
    node.connect(sink);
    return () => {
      try { src.disconnect(); } catch (e) {}
      try { node.disconnect(); if (node.port) node.port.onmessage = null; else node.onaudioprocess = null; } catch (e) {}
      try { sink.disconnect(); } catch (e) {}
    };
  }

  function micMessage(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') return 'Mic permission denied';
    if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError') return 'No microphone found';
    if (n === 'NotReadableError' || n === 'AbortError') return 'The mic is in use by another app';
    return "Couldn't start the mic";
  }

  /* ---------- speaking: fetch each sentence in order, play them back to back ---------- */
  class Speaker {
    constructor(c, signal, voice, hooks) {
      this.c = c; this.signal = signal; this.voice = voice; this.hooks = hooks;
      this.items = []; this.closed = false; this.stopped = false; this.fetching = false;
      this.playing = null; this.started = false; this.gap = null;
      this.el = out();
      this.done = new Promise((res) => { this.resolveDone = res; });
    }
    say(text) {
      const t = speakable(text);
      if (!t || this.stopped) return;
      this.items.push({ text: t, url: null, state: 'waiting' });
      this.pump();
    }
    close() { this.closed = true; this.check(); }
    stop() {
      this.stopped = true;
      clearTimeout(this.gap);
      if (this.el && this.playing) { try { this.el.onended = null; this.el.onerror = null; this.el.pause(); } catch (e) {} }
      if (this.playing && this.playing.url) URL.revokeObjectURL(this.playing.url);
      for (const i of this.items) if (i.url) URL.revokeObjectURL(i.url);
      this.playing = null;
      this.items = [];
      this.resolveDone();
    }
    /** Sentences fetched (or being fetched) and not yet playing. */
    ahead() { return this.items.filter(i => i.state === 'fetching' || i.state === 'ready').length; }
    async pump() {
      if (this.fetching || this.stopped) return;
      const next = this.items.find(i => i.state === 'waiting');
      if (!next || this.ahead() >= MAX_AHEAD) return;
      this.fetching = true; next.state = 'fetching';
      try {
        // The speed is read for each sentence, so set_speech_rate is heard from the next one.
        const r = await post('speak', { text: next.text, voice: this.voice, speed: getRate() }, 'application/json', this.signal, 'tts');
        const blob = new Blob([await r.arrayBuffer()], { type: (r.headers && r.headers.get('content-type')) || 'audio/wav' });
        if (this.stopped) { this.fetching = false; return; }
        next.url = URL.createObjectURL(blob);
        next.state = 'ready';
      } catch (e) {
        if (this.stopped || (e && e.name === 'AbortError')) { this.fetching = false; return; }
        next.state = 'failed';            // skip this sentence; its text is still on screen
        this.hooks.onError && this.hooks.onError(e);
      }
      this.fetching = false;
      this.schedule();
      this.pump();
    }
    schedule() {
      // One sentence at a time on the media element; the next starts when this one ends.
      while (!this.stopped && !this.playing && this.items.length && this.items[0].state === 'failed') this.items.shift();
      if (this.stopped || this.playing || !this.items.length || this.items[0].state !== 'ready') { this.check(); this.pump(); return; }
      const item = this.items.shift();
      const a = this.el;
      if (!a) { this.stop(); return; }
      this.playing = item;
      const t0 = performance.now();
      const next = () => {
        if (this.playing !== item) return;
        a.onended = null; a.onerror = null;
        URL.revokeObjectURL(item.url);
        this.playing = null;
        this.gap = setTimeout(() => { this.schedule(); this.check(); }, SENTENCE_GAP_S * 1000);
      };
      a.onended = next;
      a.onerror = next;
      a.src = item.url;
      const p = a.play();
      const first = () => { if (!this.started) { this.started = true; this.hooks.onFirstAudio && this.hooks.onFirstAudio((performance.now() - t0) / 1000); } };
      if (p && p.then) p.then(first, () => next()); else first();
      this.pump();
    }
    check() {
      if (this.closed && !this.fetching && !this.items.length && !this.playing) this.resolveDone();
    }
  }

  /* ---------- a hands-free session ---------- */
  let active = null;

  function start(opts) {
    opts = opts || {};
    if (active) active.end('user');
    const s = new Session(opts);
    active = s;
    s.begin();
    return { end: () => s.end('user'), endTurn: () => s.endTurn() };
  }

  class Session {
    constructor(o) {
      this.o = o;
      this.agent = o.agent || {};
      this.voice = o.voice || undefined;
      this.history = turnsOf(o.history).map(t => (t.by === 'claude' ? { role: t.role, text: t.text, by: 'claude' } : { role: t.role, text: t.text }));
      this.state = null; this.ended = false; this.turnCtl = null; this.speaker = null;
      this.carry = null;           // audio of a turn talked over before it was transcribed
      this.failures = 0;
      this.cleanups = [];
      this.metrics = null;
      this.queue = []; this.prob = null; this.detector = null; this.draining = false; this.wantEnd = false;
    }
    call(name, ...args) { return safe(this.o, name, ...args); }
    setState(st) { if (st !== this.state && !this.ended) { this.state = st; this.call('onState', st); } }
    error(msg) { this.call('onError', msg); }

    begin() {
      // Everything here up to getUserMedia runs inside the tap.
      setAudioSession();
      const c = audioContext();
      if (!c) { this.fail("This browser can't play audio"); return; }
      this.c = c;
      unlockAudio(c);
      keepAwake();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { this.fail("This browser can't use the mic here"); return; }
      const onHide = () => { if (document.visibilityState === 'hidden') this.end('user'); };
      const onPageHide = () => this.end('user');
      document.addEventListener('visibilitychange', onHide);
      window.addEventListener('pagehide', onPageHide);
      this.cleanups.push(() => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', onPageHide); });
      const onCtxState = () => {
        if (this.ended || c.state === 'running') return;
        try { c.resume(); } catch (e) {}
        setTimeout(() => { if (!this.ended && c.state !== 'running') { this.error('Audio was interrupted'); this.end('error'); } }, 2000);
      };
      c.addEventListener('statechange', onCtxState);
      this.cleanups.push(() => c.removeEventListener('statechange', onCtxState));

      // The mic opens now; whether the box answers is checked alongside, without holding it up.
      this.checkNuc();
      this.turns = new Turns(this.o.tuning);
      this.resampler = null;
      this.framer = new Framer(TUNING.frameSamples);
      this.useDetector();

      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      }).then(async (stream) => {
        if (this.ended) { stream.getTracks().forEach(t => t.stop()); return; }
        this.stream = stream;
        this.cleanups.push(() => stream.getTracks().forEach(t => t.stop()));
        stream.getAudioTracks().forEach(t => t.addEventListener('ended', () => { if (!this.ended) { this.error('The mic stopped'); this.end('error'); } }));
        if (c.state !== 'running') { try { await c.resume(); } catch (e) {} }
        this.resampler = new Resampler(c.sampleRate, TUNING.rate);
        this.warm();
        const close = await openCapture(c, stream, (x) => this.onSamples(x));
        if (this.ended) { close(); return; }
        this.cleanups.push(close);
        this.setState('listening');
      }).catch((e) => this.fail(micMessage(e)));
    }

    /** Lets the local model read the system prompt while the owner is still talking (fire and forget). */
    warm() {
      const body = { agent: this.agent, context: textOf(this.o.context), history: this.history.slice(), tools: toolsFor(this.o), rate: getRate() };
      post('warm', body, 'application/json', undefined, 'llm').then((r) => r.body && r.body.cancel().catch(() => {}), () => {});
    }

    async checkNuc() {
      let ok = health === null ? await ready : health;
      if (ok === false && !this.ended) ok = await check();   // it may be back
      if (ok === false && !this.ended) this.fail(DOWN);
    }

    /** Silero when it loads (it usually already has); the loudness stand-in if it can't. */
    useDetector() {
      const timer = setTimeout(() => this.fallback('is slow to load'), DETECTOR_WAIT_MS);
      loadDetector().then((d) => {
        clearTimeout(timer);
        if (this.ended || this.prob) return;
        const s = new Silero(d.ort, d.session);
        this.detector = 'silero';
        this.prob = (f) => s.prob(f);
        this.drain();
      }, () => { clearTimeout(timer); this.fallback("didn't load"); });
    }
    fallback(why) {
      if (this.ended || this.prob) return;
      const e = new EnergyProb();
      this.detector = 'energy';
      this.prob = (f) => e.prob(f);
      console.warn('NucVoice: the speech detector ' + why + '; using loudness instead');
      this.drain();
    }

    onSamples(x) {
      if (this.ended || !this.resampler) return;
      for (const f of this.framer.push(this.resampler.push(x))) this.queue.push(f);
      if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
      this.drain();
    }

    /** Runs queued frames through the detector in order, then the turn logic. */
    async drain() {
      if (this.draining || !this.prob) return;
      this.draining = true;
      try {
        while (this.queue.length && !this.ended) {
          const frame = this.queue.shift();
          let p = 0;
          try { p = await this.prob(frame); } catch (e) {
            if (this.detector === 'silero') { this.prob = null; this.fallback('stopped working'); }
          }
          if (this.ended) break;
          for (const ev of this.turns.push(frame, p)) this.onVad(ev);
          if (this.o.onLevel) {
            const th = this.turns.thresholds();
            this.call('onLevel', { db: this.turns.lastDb, p, floor: th.floor, start: th.start, barge: th.barge, mode: this.turns.mode, detector: this.detector });
          }
        }
        if (this.wantEnd && !this.ended) { this.wantEnd = false; this.sendNow(); }
      } finally { this.draining = false; }
    }

    /** "Send now": ends the owner's turn at once, for a noisy room. Only while listening. */
    endTurn() {
      if (this.ended || this.state !== 'listening' || !this.turns) return false;
      if (!this.prob) {                       // the detector is still loading: send what was heard
        for (const f of this.queue.splice(0)) this.turns.push(f, 0);
        return this.sendNow();
      }
      this.wantEnd = true;
      this.drain();
      return true;
    }
    sendNow() {
      const ev = this.turns.endTurn();
      if (ev && ev.type === 'turn') { this.onVad(ev); return true; }
      return false;
    }

    onVad(ev) {
      if (ev.type === 'turn') {
        let audio = ev.audio;
        if (this.carry) { audio = concat([this.carry, new Float32Array(TUNING.rate / 5), audio]); this.carry = null; }
        const now = performance.now();
        this.metrics = { speechEnd: now - ev.silenceMs, sent: now, speechMs: ev.speechMs, forced: !!ev.forced };
        this.runTurn(audio);
      } else if (ev.type === 'barge') {
        this.interrupt();
      }
    }

    /** The owner talked over the reply: stop it at once and listen (the detector already holds their new turn). */
    interrupt() {
      const t = this.turn;
      if (t) {
        if (!t.heard && t.audio) this.carry = t.audio; // not transcribed yet: keep their words
        if (t.text && !t.closed) {
          t.closed = true;
          this.remember(t.text + ' …', t.by);
          this.call('onReply', t.text, true, { by: t.by });
        }
      }
      this.cancelTurn();
      this.call('onInterrupt');
      this.setState('listening');
    }

    remember(text, by) {
      if (text) this.history.push(by === 'claude' ? { role: 'assistant', text, by: 'claude' } : { role: 'assistant', text });
    }

    cancelTurn() {
      if (this.turnCtl) this.turnCtl.abort();
      if (this.speaker) this.speaker.stop();
      this.turnCtl = null; this.speaker = null; this.turn = null;
    }

    backToListening() {
      if (this.ended) return;
      this.turnCtl = null; this.speaker = null; this.turn = null;
      if (this.turns) this.turns.setMode('listen');
      this.setState('listening');
    }

    async runTurn(audio) {
      const ctl = new AbortController();
      this.turnCtl = ctl;
      const turn = { audio, heard: false, text: '', by: 'agent', closed: false };
      this.turn = turn;
      const m = this.metrics;
      this.turns.setMode('barge');
      this.setState('thinking');
      let text;
      try {
        const r = await post('stt', encodeWav(audio, TUNING.rate), 'audio/wav', ctl.signal, 'stt');
        text = ((await r.json()).text || '').trim();
      } catch (e) {
        if (ctl.signal.aborted) return;
        return this.turnFailed(e);
      }
      if (ctl.signal.aborted || this.ended) return;
      if (m) m.heard = performance.now();
      turn.heard = true; turn.audio = null;
      if (!text) return this.backToListening();
      if (isStopWord(text)) return this.end('stop-word');
      this.call('onHeard', text);
      const payload = { agent: this.agent, context: textOf(this.o.context), history: this.history.slice(), text, tools: toolsFor(this.o) };
      this.history.push({ role: 'user', text });

      const speaker = new Speaker(this.c, ctl.signal, this.voice, {
        onError: (e) => this.error(e.message || "The voice isn't answering on the box"),
        onFirstAudio: (delay) => {
          if (ctl.signal.aborted) return;
          this.setState('speaking');
          if (m) { m.firstAudio = performance.now() + delay * 1000; this.report(m); }
        },
      });
      this.speaker = speaker;
      const splitter = new SentenceSplitter();
      let sentences = 0;
      const sayAll = (list) => { for (const s of list) { if (m && !sentences++) m.firstSentence = performance.now(); speaker.say(s); } };
      try {
        const res = await converse(payload, this.o, {
          signal: ctl.signal,
          onText: (soFar, by, piece) => {
            if (ctl.signal.aborted) return;
            if (m && !m.firstText) m.firstText = performance.now();
            turn.text = soFar; turn.by = by;
            this.call('onReply', soFar, false, { by });
            sayAll(splitter.push(piece));
          },
          onBreak: () => sayAll(splitter.flush()),
          onEscalate: (state) => {
            if (ctl.signal.aborted) return;
            if (state === 'asking') { sayAll(splitter.flush()); speaker.say(ASKING); }
            this.call('onEscalate', state);
          },
        });
        if (ctl.signal.aborted) return;
        sayAll(splitter.flush());
        turn.text = res.text; turn.by = res.by; turn.closed = true;
        this.remember(res.text, res.by);
        this.call('onReply', res.text, true, { by: res.by });
        this.failures = 0;
        speaker.close();
        await speaker.done;
      } catch (e) {
        if (ctl.signal.aborted) return;
        speaker.stop();
        if (turn.text && !turn.closed) { turn.closed = true; this.remember(turn.text + ' …', turn.by); this.call('onReply', turn.text, true, { by: turn.by }); }
        return this.turnFailed(e);
      }
      if (!ctl.signal.aborted && this.turnCtl === ctl) this.backToListening();
    }

    report(m) {
      const r = (a, b) => (a && b ? Math.round(a - b) : null);
      this.call('onMetrics', {
        speechMs: m.speechMs,
        endOfSpeechToFirstAudioMs: r(m.firstAudio, m.speechEnd),
        sentToFirstAudioMs: r(m.firstAudio, m.sent),
        sttMs: r(m.heard, m.sent),
        firstTextMs: r(m.firstText, m.heard),
        firstSentenceMs: r(m.firstSentence, m.heard),
        ttsMs: r(m.firstAudio, m.firstSentence),
        detector: this.detector,
        sentNow: m.forced,
      });
    }

    turnFailed(e) {
      if (this.ended) return;
      const msg = (e && e.message) || "Can't reach the hub";
      this.error(msg);
      this.failures++;
      if (msg === "Can't reach the hub" || this.failures >= 3) return this.end('error');
      this.backToListening();
    }

    fail(msg) { this.error(msg); this.end('error'); }

    end(reason) {
      if (this.ended) return;
      this.cancelTurn();
      this.setState('idle');
      this.ended = true;
      this.queue = [];
      for (const f of this.cleanups.splice(0)) { try { f(); } catch (e) {} }
      letSleep();
      restoreAudioSession();
      if (active === this) active = null;
      // Let the context sleep between sessions; the next tap resumes it.
      try { if (this.c && this.c.state === 'running') this.c.suspend(); } catch (e) {}
      this.call('onEnd', reason || 'user');
    }
  }

  /** A typed message: a real reply as text, not spoken. Tools work here too. */
  async function ask(opts) {
    opts = opts || {};
    const text = String(opts.text || '').trim();
    if (!text) throw say('Nothing to send');
    if (!(await usable(ASK_WAIT_MS))) { safe(opts, 'onError', DOWN); throw say(DOWN); }
    const payload = { agent: opts.agent || {}, context: textOf(opts.context), history: turnsOf(opts.history), text, tools: toolsFor(opts) };
    const res = await converse(payload, opts, {
      signal: opts.signal,
      onText: (soFar, by) => safe(opts, 'onReply', soFar, false, { by }),
      onEscalate: (state) => safe(opts, 'onEscalate', state),
    });
    return res.text;
  }

  /* ---------- availability ----------
     If this script loaded, the hub is up, so NucVoice is usable at once: available is true and
     nucvoice:ready fires on the next tick. A health check runs behind it and only turns
     available off (firing nucvoice:unavailable) if the speech, model or voice service is down.
     NucVoice.ready resolves with the first check's answer. */
  let health = null, checking = null, retries = 0, retryTimer = null, resolveReady = null;
  const ready = new Promise((r) => { resolveReady = r; });

  let notSetUp = false;   // the box has no voice services configured: no retries, the app hides voice
  async function probe() {
    try {
      const r = await fetch(API + 'health', { cache: 'no-store' });
      const j = r.ok ? await r.json() : null;
      if (j && j.configured === false) {
        notSetUp = true;
        NucVoice.configured = false;
        try { document.documentElement.classList.add('no-voice'); } catch (e) {}
      }
      return !!j && j.ok === true;
    } catch (e) { return false; }
  }

  function emit(name) {
    try { window.dispatchEvent(new CustomEvent(name, { detail: { available: NucVoice.available } })); } catch (e) {}
  }

  function check() {
    if (checking) return checking;
    checking = (async () => {
      let ok = await probe();
      if (!ok && health === null) { await sleep(1000); ok = await probe(); }  // one quick retry at load
      const was = health;
      health = ok;
      NucVoice.available = ok;
      resolveReady(ok);
      if (ok && was === false) emit('nucvoice:ready');
      if (!ok && was !== false) emit('nucvoice:unavailable');
      if (ok) { retries = 0; prefetch(); }
      else if (!retryTimer && !notSetUp && retries < 6) retryTimer = setTimeout(() => { retryTimer = null; check(); }, [3, 10, 30, 60, 120, 300][retries++] * 1000);
      return ok;
    })().finally(() => { checking = null; });
    return checking;
  }

  /** Whether to go ahead: waits up to waitMs for the first check; rechecks if it said down. */
  async function usable(waitMs) {
    let ok = health;
    if (ok === null) ok = await Promise.race([ready, sleep(waitMs).then(() => null)]);
    if (ok === false) ok = await check();
    return ok !== false;
  }

  /* ---------- dictation: speech -> text in the message box, no reply spoken ---------- */
  // Live: the audio is cut at pauses into segments, each sent to the speech recognizer on the box as soon as it
  // ends; while the owner is still talking, the open segment is also sent every couple of seconds for a
  // provisional reading. onText(text) gets the whole transcript so far each time a piece comes back.
  const DICT = {
    pauseMs: 650,        // this much quiet after speech ends a segment
    maxSegS: 25,         // a segment is cut here even without a pause
    interimMs: 1800,     // how often the open segment is read provisionally
    minSpeechMs: 250,    // segments with less speech than this aren't sent
    minInterimMs: 800,   // no provisional reading of the first fraction of a second (Whisper guesses wildly)
  };

  /** dictate({onText?, onLevel?, onError?}) from the tap: listens until stop(), which resolves with
      the final text; cancel() throws it away. */
  function dictate(o) {
    o = o || {};
    if (active) active.end('user');
    setAudioSession();
    const c = audioContext();
    const cleanups = [];
    const parts = [];            // one per finished segment: { text: string|null, p: Promise }
    let seg = [], segN = 0, speechMs = 0, quietMs = 0, noise = 0.004, done = false, failed = null;
    let interim = '', interimBusy = false, lastInterim = 0, segGen = 0;
    const fail = (m) => { if (!failed) { failed = m; safe(o, 'onError', m); } };
    const textNow = () => parts.map(x => x.text || '').concat(interim ? [interim] : []).filter(Boolean).join(' ');
    const emit = () => safe(o, 'onText', textNow());
    const stt = async (audio, final) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await post('stt', encodeWav(audio, TUNING.rate), 'audio/wav', undefined, 'stt');
          return String((await r.json()).text || '').trim();
        } catch (e) {
          // The box's speech recognizer takes a few at a time: a final piece waits its turn, a provisional one is skipped.
          if (final && attempt < 4 && /busy/i.test(String(e && e.message))) { await sleep(400 * (attempt + 1)); continue; }
          if (final) fail(e && e.message || 'Speech recognition failed');
          return null;
        }
      }
    };
    const closeSeg = () => {
      const audio = segN ? concat(seg) : null, spoke = speechMs, prov = interim;
      seg = []; segN = 0; speechMs = 0; quietMs = 0; segGen++; interim = '';
      if (!audio || spoke < DICT.minSpeechMs) { emit(); return; }
      const part = { text: prov || null, p: null };   // the provisional reading stays on screen until the final one is back
      part.p = stt(audio, true).then(t => { part.text = t || ''; emit(); });
      parts.push(part);
    };
    const readInterim = () => {
      if (interimBusy || !segN || speechMs < DICT.minInterimMs) return;
      interimBusy = true; lastInterim = Date.now();
      const gen = segGen, audio = concat(seg);
      stt(audio, false).then(t => { if (gen === segGen && t != null && !done) { interim = t; emit(); } }).finally(() => { interimBusy = false; });
    };
    const close = () => { done = true; while (cleanups.length) { try { cleanups.pop()(); } catch (e) {} } restoreAudioSession(); };
    if (!c || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      fail("This browser can't use the mic here");
      return { stop: async () => { close(); throw say(failed); }, cancel: close };
    }
    try { if (c.state !== 'running') c.resume(); } catch (e) {}
    const opened = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      .then(async (stream) => {
        if (done) { stream.getTracks().forEach(t => t.stop()); return; }
        cleanups.push(() => stream.getTracks().forEach(t => t.stop()));
        if (c.state !== 'running') { try { await c.resume(); } catch (e) {} }
        const resampler = new Resampler(c.sampleRate, TUNING.rate);
        const closeCap = await openCapture(c, stream, (x) => {
          if (done) return;
          const s = resampler.push(x);
          if (!s.length) return;
          let sum = 0, peak = 0;
          for (let i = 0; i < s.length; i++) { const a = Math.abs(s[i]); sum += s[i] * s[i]; if (a > peak) peak = a; }
          const rms = Math.sqrt(sum / s.length), ms = s.length / TUNING.rate * 1000;
          safe(o, 'onLevel', peak);
          const loud = rms > Math.max(0.008, noise * 3);
          if (!loud) noise = noise * 0.95 + rms * 0.05;           // the room's level, followed while quiet
          if (!segN && !loud) return;                              // nothing to keep before speech starts
          seg.push(s); segN += s.length;
          if (loud) { speechMs += ms; quietMs = 0; } else quietMs += ms;
          if ((speechMs && quietMs >= DICT.pauseMs) || segN >= DICT.maxSegS * TUNING.rate) closeSeg();
          else if (loud && Date.now() - lastInterim >= DICT.interimMs) readInterim();
        });
        if (done) closeCap(); else cleanups.push(closeCap);
      }).catch((e) => fail(micMessage(e)));
    return {
      async stop() {
        await opened;
        if (done) return '';
        close(); closeSeg();
        await Promise.all(parts.map(x => x.p));
        const text = textNow();
        if (failed && !text) throw say(failed);
        return text;
      },
      cancel: close,
      /** Start a fresh transcript while still listening (the text so far was sent). */
      restart() { parts.length = 0; interim = ''; segGen++; seg = []; segN = 0; speechMs = 0; quietMs = 0; },
    };
  }

  const NucVoice = {
    __bridge: 2,
    available: true,
    ready,
    start,
    ask,
    dictate,
    check,
    end() { if (active) active.end('user'); },
    /** "Send now" for the running session (also on the handle start() returns). */
    endTurn() { return active ? active.endTurn() : false; },
    /** Speaking speed, 0.8 to 1.4 (1.1 by default), kept on this device. Returns the value set. */
    setRate,
    get rate() { return getRate(); },
    get state() { return active ? active.state : 'idle'; },
  };
  window.NucVoice = NucVoice;
  setTimeout(() => emit('nucvoice:ready'), 0);
  check();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && health === false) { retries = 0; check(); } });
})();
