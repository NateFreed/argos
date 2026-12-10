import { describe, expect, test } from "bun:test";
import { b64urlDecode, b64urlEncode } from "../src/push/base64";
import { encryptPayload, MAX_PLAINTEXT, RECORD_SIZE } from "../src/push/encrypt";
import { decrypt, importReceiver, newReceiver } from "./receiver";

// RFC 8291 §5 and Appendix A: "When I grow up, I want to be a watermelon".
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

async function rfcSenderKeys(): Promise<CryptoKeyPair> {
  const pub = b64urlDecode(RFC.asPublic);
  const jwk = { kty: "EC", crv: "P-256", x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33)) };
  return {
    privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d: RFC.asPrivate }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("raw", pub, { name: "ECDH", namedCurve: "P-256" }, true, []),
  };
}

describe("encryptPayload", () => {
  test("matches the RFC 8291 §5 example byte for byte", async () => {
    const body = await encryptPayload(new TextEncoder().encode(RFC.plaintext), RFC.uaPublic, RFC.auth, {
      salt: b64urlDecode(RFC.salt),
      senderKeys: await rfcSenderKeys(),
    });
    expect(b64urlEncode(body)).toBe(RFC.body);
  });

  test("the test decryptor reads the RFC example (so the round trips below mean something)", async () => {
    const ua = await importReceiver(RFC.uaPrivate, RFC.uaPublic, RFC.auth);
    const { plaintext, rs } = await decrypt(b64urlDecode(RFC.body), ua);
    expect(new TextDecoder().decode(plaintext)).toBe(RFC.plaintext);
    expect(rs).toBe(4096);
  });

  test("round trip: a browser-side decrypt gets the notification back", async () => {
    const ua = await newReceiver();
    const notice = JSON.stringify({ title: "Secretary", body: "Priority email from Prof. Hale about the essay extension", url: "/?from=notification" });
    const body = await encryptPayload(new TextEncoder().encode(notice), ua.p256dh, ua.auth);
    const out = await decrypt(body, ua);
    expect(new TextDecoder().decode(out.plaintext)).toBe(notice);
    expect(out.rs).toBe(RECORD_SIZE);
    expect(out.senderPublic.length).toBe(65);
    expect(body.length).toBe(86 + notice.length + 1 + 16);
  });

  test("round trip at the largest size that fits one record, and UTF-8", async () => {
    const ua = await newReceiver();
    const big = new Uint8Array(MAX_PLAINTEXT).fill(0x61);
    expect(new TextDecoder().decode((await decrypt(await encryptPayload(big, ua.p256dh, ua.auth), ua)).plaintext)).toBe("a".repeat(MAX_PLAINTEXT));
    const text = "Prof. Hale — “essay” ✓ 📬";
    expect(new TextDecoder().decode((await decrypt(await encryptPayload(new TextEncoder().encode(text), ua.p256dh, ua.auth), ua)).plaintext)).toBe(text);
  });

  test("every message uses a fresh salt and sender key", async () => {
    const ua = await newReceiver();
    const pt = new TextEncoder().encode("same");
    const a = await encryptPayload(pt, ua.p256dh, ua.auth);
    const b = await encryptPayload(pt, ua.p256dh, ua.auth);
    expect(b64urlEncode(a.slice(0, 16))).not.toBe(b64urlEncode(b.slice(0, 16)));
    expect(b64urlEncode(a.slice(21, 86))).not.toBe(b64urlEncode(b.slice(21, 86)));
  });

  test("a different auth secret can't decrypt it", async () => {
    const ua = await newReceiver();
    const body = await encryptPayload(new TextEncoder().encode("secret"), ua.p256dh, ua.auth);
    const wrong = { ...ua, authSecret: crypto.getRandomValues(new Uint8Array(16)) };
    await expect(decrypt(body, wrong)).rejects.toThrow();
  });

  test("refuses bad keys and oversize payloads", async () => {
    const ua = await newReceiver();
    await expect(encryptPayload(new Uint8Array(MAX_PLAINTEXT + 1), ua.p256dh, ua.auth)).rejects.toThrow("payload_too_large");
    await expect(encryptPayload(new Uint8Array(1), b64urlEncode(new Uint8Array(33).fill(4)), ua.auth)).rejects.toThrow("p256dh_invalid");
    const offCurve = new Uint8Array(65).fill(7); offCurve[0] = 4;
    await expect(encryptPayload(new Uint8Array(1), b64urlEncode(offCurve), ua.auth)).rejects.toThrow("p256dh_not_on_curve");
    await expect(encryptPayload(new Uint8Array(1), ua.p256dh, b64urlEncode(new Uint8Array(8)))).rejects.toThrow("auth_invalid");
    await expect(encryptPayload(new Uint8Array(1), ua.p256dh, "not base64!")).rejects.toThrow("base64url_invalid");
  });
});
