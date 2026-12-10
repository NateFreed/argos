// Whisper's phantom lines. On near-silent or noisy audio Whisper often "hears" text that was
// never said: YouTube outros ("Thank you for watching"), "you", subtitle credits, and tags
// like [BLANK_AUDIO] or ♪. Those must not become turns.

/** Dropped whenever they are the whole transcript. Compared after normalize(). */
const PHANTOM = new Set([
  "you", "thank you for watching", "thanks for watching", "thank you so much for watching",
  "thank you very much for watching", "thank you for watching and see you next time",
  "thanks for watching and see you next time", "thank you for watching please subscribe",
  "please subscribe", "subscribe", "like and subscribe", "please like and subscribe",
  "dont forget to like and subscribe", "subscribe to my channel", "please subscribe to my channel",
  "see you in the next video", "ill see you in the next video", "see you next time",
  "thank you for listening", "thanks for listening",
  "um", "uh", "hmm", "mm", "mhm", "ah", "oh", "so",
]);

/** Dropped when the clip had little speech in it: real words, but Whisper's favourite inventions. */
const PHANTOM_IF_SHORT = new Set([
  "thank you", "thanks", "thank you very much", "thank you so much", "bye", "bye bye", "goodbye", "the end",
]);
const SHORT_MS = 1000;

const PHANTOM_PATTERNS = [
  /\bamara\s*\.?\s*org\b/i,
  /^(subtitles?|captions?|transcript|transcription|transcribed|translated|translation)\s+(by|from)\b/i,
  /^(english\s+)?subtitles?$/i,
  /\bcastingwords\b/i,
];

/** Sound tags Whisper writes instead of words: [BLANK_AUDIO], [Music], (upbeat music), *laughs*, ♪. */
const TAGS = [
  /\[[^\]]{0,60}\]/g,
  /\((?:[^)]{0,40}\b)?(?:music|silence|blank|blank_audio|inaudible|applause|laugh\w*|noise|static|sigh\w*|cough\w*|breath\w*|wind|bird\w*|beep\w*|clap\w*|chim\w*|ring\w*|footsteps|indistinct\w*|muffled|speaking \w+|foreign language)\b[^)]{0,40}\)/gi,
  /\*[^*\n]{1,40}\*/g,
  /[♪♫♬♩🎵🎶]+/gu,
];

export function normalize(s: string): string {
  return s.toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Collapses Whisper's loops ("Okay. Okay. Okay. Okay.") to one sentence. */
function collapseRepeats(text: string): string {
  const parts = text.split(/(?<=[.!?…])\s+/);
  const out: string[] = [];
  for (let i = 0; i < parts.length;) {
    let j = i + 1;
    while (j < parts.length && normalize(parts[j]!) === normalize(parts[i]!)) j++;
    // Three or more of the same sentence in a row is a loop: keep one. Twice may be real ("No. No.").
    out.push(...(j - i >= 3 ? [parts[i]!] : parts.slice(i, j)));
    i = j;
  }
  return out.join(" ");
}

export type Filtered = { text: string; dropped?: "empty" | "phantom" };

/** Cleans one transcript. activeMs: how much of the clip was above speech level (see loudness()). */
export function filterTranscript(raw: string, opts: { activeMs?: number } = {}): Filtered {
  let text = raw.replace(/\s+/g, " ");
  for (const t of TAGS) text = text.replace(t, " ");
  text = text.replace(/\s+/g, " ").replace(/^[\s\-–—>"“”]+|[\s\-–—"“”]+$/g, "").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return { text: "", dropped: "empty" };
  text = collapseRepeats(text);
  const n = normalize(text);
  if (PHANTOM.has(n) || PHANTOM_PATTERNS.some(p => p.test(text))) return { text: "", dropped: "phantom" };
  if (PHANTOM_IF_SHORT.has(n) && (opts.activeMs ?? 0) < SHORT_MS) return { text: "", dropped: "phantom" };
  return { text };
}
