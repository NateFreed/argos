// Sends a notification to every subscribed device: encrypt per device (RFC 8291),
// sign with VAPID (RFC 8292), POST to the device's push service (RFC 8030),
// and forget devices whose subscription is gone (404 or 410).
// Adapted from recipes's push-dispatch.ts.

import type { Subscription, Subscriptions } from "../db";
import { encryptPayload } from "./encrypt";
import { vapidAuthorization, type Vapid } from "./vapid";

/** What the service worker receives. Keep it small: the Lock Screen shows title and body only. */
export type Notice = {
  title: string;
  body: string;
  /** Where tapping the notification opens the app (same origin, starts with "/"). */
  url: string;
  /** Notifications with the same tag replace each other. */
  tag?: string;
  /** No sound or vibration (the service worker passes it to showNotification). */
  silent?: boolean;
};

export type SendOptions = {
  /** Seconds the push service keeps the message for a device that's offline. */
  ttl?: number;
  /** RFC 8030 §5.3. "high" wakes a phone in Low Power Mode; use it for things worth interrupting for. */
  urgency?: "very-low" | "low" | "normal" | "high";
};

export type SendResult = {
  id: number;
  label: string | null;
  service: string;
  status: number;
  ok: boolean;
  removed: boolean;
  error?: string;
};

export type Fetcher = (url: string, init: { method: "POST"; headers: Record<string, string>; body: Uint8Array }) => Promise<Response>;

/** Push services the hub will talk to. A subscription pointing anywhere else is refused,
    so the hub can't be made to POST to its own loopback services. */
export function isPushServiceUrl(endpoint: string): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return (
    h === "web.push.apple.com" || h.endsWith(".push.apple.com") ||     // Safari: iPhone, iPad, Mac
    h === "fcm.googleapis.com" || h === "android.googleapis.com" ||    // Chrome, Chromium-based browsers
    h.endsWith(".push.services.mozilla.com") ||                        // Firefox
    h.endsWith(".notify.windows.com")                                  // Edge on Windows
  );
}

export function serviceName(endpoint: string): string {
  const h = new URL(endpoint).hostname;
  if (h.endsWith("apple.com")) return "Apple";
  if (h.endsWith("googleapis.com")) return "Google";
  if (h.endsWith("mozilla.com")) return "Mozilla";
  if (h.endsWith("windows.com")) return "Microsoft";
  return h;
}

export async function sendToOne(
  sub: Pick<Subscription, "endpoint" | "p256dh" | "auth">,
  notice: Notice,
  vapid: Vapid,
  fetcher: Fetcher,
  opts: SendOptions = {},
): Promise<{ status: number; error?: string }> {
  if (!isPushServiceUrl(sub.endpoint)) return { status: 0, error: "endpoint_not_allowed" };
  try {
    const body = await encryptPayload(new TextEncoder().encode(JSON.stringify(notice)), sub.p256dh, sub.auth);
    const res = await fetcher(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidAuthorization(vapid, sub.endpoint),
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: String(opts.ttl ?? 12 * 60 * 60),
        Urgency: opts.urgency ?? "normal",
      },
      body,
    });
    if (res.ok) return { status: res.status };
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return { status: res.status, error: text || res.statusText || "push_service_error" };
  } catch (e) {
    return { status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function sendToAll(
  store: Subscriptions,
  notice: Notice,
  vapid: Vapid,
  fetcher: Fetcher,
  opts: SendOptions = {},
  only?: (s: Subscription) => boolean,
): Promise<SendResult[]> {
  const subs = store.all().filter(only ?? (() => true));
  return Promise.all(
    subs.map(async (s): Promise<SendResult> => {
      const r = await sendToOne(s, notice, vapid, fetcher, opts);
      const ok = r.status >= 200 && r.status < 300;
      // 404 and 410: the browser dropped this subscription (app deleted, permission
      // turned off, or keys rotated). It will never work again, so forget it.
      const removed = r.status === 404 || r.status === 410;
      if (removed) store.remove(s.endpoint);
      else store.recordResult(s.endpoint, r.status, ok ? null : (r.error ?? null));
      return { id: s.id, label: s.label, service: serviceName(s.endpoint), status: r.status, ok, removed, ...(r.error ? { error: r.error } : {}) };
    }),
  );
}
