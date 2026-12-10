import { describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { b64urlDecode, b64urlEncode } from "../src/push/base64";
import { audienceOf, generateVapidKeys, JWT_TTL_S, loadVapid, vapidAuthorization, vapidJwt } from "../src/push/vapid";

const APPLE = "https://web.push.apple.com/QGuQyavXutnMH-4IlWpGZd1fcGEUbJwSZnEe-z6QnjZlfvh5rG8hKTrzGJ79rZJ9WMcuWTE0bdW5jhXFLW2xwzXqJmqsrQPtZq1CgM0ToJhqN5V8hmAaO8Df6AsYAlpGoO9zKS8vRkZoQX1C3tL8ebRmc-o9MYWGMXI_EMIRzeA";
const decodeJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlDecode(s)));

describe("VAPID", () => {
  test("generated keys have the web-push shapes", async () => {
    const k = await generateVapidKeys();
    const pub = b64urlDecode(k.publicKey);
    expect(pub.length).toBe(65);
    expect(pub[0]).toBe(4);
    expect(b64urlDecode(k.privateKey).length).toBe(32);
  });

  test("the JWT is ES256 with the right claims, and verifies with the public key (checked by node:crypto too)", async () => {
    const keys = await generateVapidKeys();
    const vapid = await loadVapid(keys, "https://argos.example.ts.net");
    const now = 1_765_000_000;
    const jwt = await vapidJwt(vapid, audienceOf(APPLE), now);
    const [h, c, s] = jwt.split(".");
    expect(decodeJson(h!)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(decodeJson(c!)).toEqual({ aud: "https://web.push.apple.com", exp: now + JWT_TTL_S, sub: "https://argos.example.ts.net" });
    expect(JWT_TTL_S).toBeLessThanOrEqual(24 * 3600);
    const sig = b64urlDecode(s!);
    expect(sig.length).toBe(64); // r || s, not DER

    const data = new TextEncoder().encode(`${h}.${c}`);
    const pubKey = await crypto.subtle.importKey("raw", b64urlDecode(keys.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pubKey, sig, data)).toBe(true);

    const raw = b64urlDecode(keys.publicKey);
    const nodeKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64urlEncode(raw.slice(1, 33)), y: b64urlEncode(raw.slice(33)) }, format: "jwk" });
    expect(verify("sha256", data, { key: nodeKey, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);

    const forged = new TextEncoder().encode(`${h}.${b64urlEncode(new TextEncoder().encode(JSON.stringify({ aud: "https://evil.example", exp: now, sub: "x" })))}`);
    expect(verify("sha256", forged, { key: nodeKey, dsaEncoding: "ieee-p1363" }, sig)).toBe(false);
  });

  test("Authorization header is `vapid t=<jwt>, k=<public key>` with the endpoint's origin as audience", async () => {
    const vapid = await loadVapid(await generateVapidKeys(), "mailto:hub@example.com");
    const fcm = "https://fcm.googleapis.com/fcm/send/abc:def";
    const header = await vapidAuthorization(vapid, fcm);
    const m = header.match(/^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/);
    expect(m).not.toBeNull();
    expect(m![2]).toBe(vapid.publicKey);
    expect(decodeJson(m![1]!.split(".")[1]!).aud).toBe("https://fcm.googleapis.com");
  });

  test("refuses a bad subject or bad keys", async () => {
    const keys = await generateVapidKeys();
    await expect(loadVapid(keys, "argos.example")).rejects.toThrow("vapid_subject_invalid");
    await expect(loadVapid(keys, "mailto: hub@example.com")).rejects.toThrow("vapid_subject_invalid");
    await expect(loadVapid({ ...keys, publicKey: keys.privateKey }, "https://a.example")).rejects.toThrow("vapid_public_key_invalid");
    await expect(loadVapid({ ...keys, privateKey: keys.publicKey }, "https://a.example")).rejects.toThrow("vapid_private_key_invalid");
  });
});
