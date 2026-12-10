// Server-sent events: GET /api/events. Anything that changes data calls publish(kind, id?) and
// every open app refetches that part. A comment line goes out every 10 s (Bun closes idle
// connections at 30 s).

import type { Router } from "../mail/http";

export const EVENT_KINDS = ["tasks", "threads", "board", "tiles", "briefs", "mail", "calendar", "settings", "study", "builder", "drop", "sectors"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

type Sub = { send: (chunk: string) => void; close: () => void };
const subs = new Set<Sub>();
const MAX_SUBS = 100;
export const PING_MS = 10_000;
let pingMs = PING_MS;
const enc = new TextEncoder();

/** Tells every open app that something changed. Unknown kinds are ignored. Never throws. */
export function publish(kind: EventKind | string, id: number | string | null = null): boolean {
  if (!(EVENT_KINDS as readonly string[]).includes(kind)) return false;
  const chunk = `event: change\ndata: ${JSON.stringify({ type: kind, id: id ?? null })}\n\n`;
  for (const s of [...subs]) { try { s.send(chunk); } catch { subs.delete(s); } }
  return true;
}

export function subscriberCount(): number { return subs.size; }
/** Tests: a shorter ping. */
export function setPingMsForTests(ms: number): void { pingMs = ms; }

export function eventsResponse(signal?: AbortSignal): Response {
  if (subs.size >= MAX_SUBS) return new Response(JSON.stringify({ error: "too_many_streams" }), { status: 503, headers: { "Content-Type": "application/json" } });
  let sub: Sub | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => { if (timer) clearInterval(timer); timer = null; if (sub) subs.delete(sub); sub = null; };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (c: string) => controller.enqueue(enc.encode(c));
      sub = { send, close: () => { stop(); try { controller.close(); } catch {} } };
      subs.add(sub);
      send("retry: 3000\n: connected\n\n");
      timer = setInterval(() => { try { send(": ping\n\n"); } catch { stop(); } }, pingMs);
      (timer as { unref?: () => void }).unref?.();
      signal?.addEventListener("abort", stop);
    },
    cancel: stop,
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}

export function eventRoutes(router: Router): void {
  router.add("GET", "/api/events", req => eventsResponse(req.signal));
}

/** Tests: drop every stream. */
export function closeAllStreams(): void { for (const s of [...subs]) s.close(); }
