import { describe, expect, test } from "bun:test";
import { openDb, Subscriptions } from "../src/db";
import { b64urlDecode } from "../src/push/base64";
import { isPushServiceUrl, sendToAll, type Fetcher } from "../src/push/send";
import { generateVapidKeys, loadVapid } from "../src/push/vapid";
import { decrypt, newReceiver, type Receiver } from "./receiver";

const APPLE = "https://web.push.apple.com/QAbc-123";
const FCM = "https://fcm.googleapis.com/fcm/send/xyz:APA91b";
const notice = { title: "Secretary", body: "Priority email from Prof. Hale about the essay extension", url: "/?from=notification" };

type Call = { url: string; headers: Record<string, string>; body: Uint8Array };
function fakeFetch(statusFor: (url: string) => number | Error): { fetcher: Fetcher; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: Fetcher = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const s = statusFor(url);
    if (s instanceof Error) throw s;
    return new Response(s >= 300 ? `{"reason":"Status${s}"}` : null, { status: s });
  };
  return { fetcher, calls };
}

async function setup(endpoints: string[]) {
  const store = new Subscriptions(openDb(":memory:"));
  const receivers = new Map<string, Receiver>();
  for (const [i, endpoint] of endpoints.entries()) {
    const r = await newReceiver();
    receivers.set(endpoint, r);
    store.upsert({ endpoint, p256dh: r.p256dh, auth: r.auth, label: `Device ${i + 1}`, userLogin: null });
  }
  const vapid = await loadVapid(await generateVapidKeys(), "https://argos.example.ts.net");
  return { store, receivers, vapid };
}

describe("isPushServiceUrl", () => {
  test.each([
    [APPLE, true], [FCM, true], ["https://updates.push.services.mozilla.com/wpush/v2/x", true],
    ["https://wns2-by3p.notify.windows.com/w/?token=x", true],
    ["http://web.push.apple.com/x", false], ["https://web.push.apple.com:8443/x", false],
    ["https://127.0.0.1/x", false], ["http://127.0.0.1:11505/v1/audio/speech", false], ["https://localhost/x", false],
    ["https://web.push.apple.com.evil.example/x", false], ["https://evilpush.apple.com/x", false],
    ["https://user:pw@web.push.apple.com/x", false], ["not a url", false],
  ])("%s -> %p", (url, ok) => expect(isPushServiceUrl(url)).toBe(ok));
});

describe("sendToAll", () => {
  test("encrypts for each device, signs for each push service, sets the Web Push headers", async () => {
    const { store, receivers, vapid } = await setup([APPLE, FCM]);
    const { fetcher, calls } = fakeFetch(() => 201);
    const results = await sendToAll(store, notice, vapid, fetcher, { ttl: 3600, urgency: "high" });

    expect(results.map(r => [r.service, r.status, r.ok])).toEqual([["Apple", 201, true], ["Google", 201, true]]);
    expect(calls.map(c => c.url).sort()).toEqual([APPLE, FCM].sort());
    for (const c of calls) {
      expect(c.headers["Content-Encoding"]).toBe("aes128gcm");
      expect(c.headers["Content-Type"]).toBe("application/octet-stream");
      expect(c.headers.TTL).toBe("3600");
      expect(c.headers.Urgency).toBe("high");
      const jwt = c.headers.Authorization!.match(/^vapid t=([^,]+), k=(.+)$/)!;
      expect(jwt[2]).toBe(vapid.publicKey);
      const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(jwt[1]!.split(".")[1]!)));
      expect(claims.aud).toBe(new URL(c.url).origin);
      const { plaintext } = await decrypt(c.body, receivers.get(c.url)!);
      expect(JSON.parse(new TextDecoder().decode(plaintext))).toEqual(notice);
    }
    expect(store.all().every(s => s.last_status === 201 && s.last_error === null && s.last_sent_at !== null)).toBe(true);
  });

  test("forgets devices whose subscription is gone (404, 410), keeps and records other failures", async () => {
    const eps = [APPLE + "-gone", APPLE + "-missing", FCM + "-busy", FCM + "-down"];
    const { store, vapid } = await setup(eps);
    const { fetcher } = fakeFetch(url =>
      url.endsWith("-gone") ? 410 : url.endsWith("-missing") ? 404 : url.endsWith("-busy") ? 429 : new Error("ECONNRESET"));
    const results = await sendToAll(store, notice, vapid, fetcher);

    expect(results.filter(r => r.removed).length).toBe(2);
    expect(store.all().map(s => s.endpoint).sort()).toEqual([FCM + "-busy", FCM + "-down"]);
    const busy = store.byEndpoint(FCM + "-busy")!;
    expect(busy.last_status).toBe(429);
    expect(busy.last_error).toContain("Status429");
    expect(store.byEndpoint(FCM + "-down")!.last_status).toBe(0);
    expect(store.byEndpoint(FCM + "-down")!.last_error).toBe("ECONNRESET");
  });

  test("never POSTs to an endpoint outside the push services, even if one got into the database", async () => {
    const { store, vapid } = await setup([]);
    const r = await newReceiver();
    store.upsert({ endpoint: "http://127.0.0.1:11505/v1/audio/speech", p256dh: r.p256dh, auth: r.auth, label: null, userLogin: null });
    const { fetcher, calls } = fakeFetch(() => 201);
    const [res] = await sendToAll(store, notice, vapid, fetcher);
    expect(calls.length).toBe(0);
    expect(res!.ok).toBe(false);
    expect(res!.error).toBe("endpoint_not_allowed");
  });

  test("defaults: 12 h TTL, normal urgency; `only` limits the devices", async () => {
    const { store, vapid } = await setup([APPLE, FCM]);
    const { fetcher, calls } = fakeFetch(() => 201);
    await sendToAll(store, notice, vapid, fetcher, {}, s => s.endpoint === APPLE);
    expect(calls.length).toBe(1);
    expect(calls[0]!.headers.TTL).toBe("43200");
    expect(calls[0]!.headers.Urgency).toBe("normal");
  });
});
