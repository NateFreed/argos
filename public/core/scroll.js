/* Chats open at their newest message. toBottom(thread) scrolls a conversation to the bottom once it
   is on screen and laid out (a view is often built before it is attached, when setting scrollTop does
   nothing), and keeps it there for a moment while late layout, cards and images settle, unless the owner
   scrolls up themselves. Use it whenever a chat window opens or reloads at the bottom. */
const pins = new WeakMap();

export function toBottom(el, settleMs = 1500) {
  if (!el) return;
  let p = pins.get(el);
  if (!p) {
    p = { until: 0, last: -1, moved: false };
    pins.set(el, p);
    // Our own scrolling only ever moves down; a move up of more than a few pixels is the owner reading back.
    el.addEventListener('scroll', () => { if (p.last >= 0 && el.scrollTop < p.last - 40) p.moved = true; }, { passive: true });
  }
  p.moved = false;
  p.until = performance.now() + settleMs;
  const go = () => {
    if (p.moved || !el.isConnected) return;
    el.scrollTop = el.scrollHeight;
    p.last = el.scrollTop;
  };
  go();
  const tick = () => { go(); if (!p.moved && performance.now() < p.until) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  // Images that finish loading later make the thread taller: follow them down unless they have scrolled up.
  for (const img of el.querySelectorAll('img')) if (!img.complete) img.addEventListener('load', go, { once: true });
}
