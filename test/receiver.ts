// The browser's side of Web Push, written separately from src/push so the tests don't check
// the hub's code against itself: HKDF here is HMAC from node:crypto, not Web Crypto's HKDF.

import { createHmac } from "node:crypto";
import { b64urlDecode, b64urlEncode, concat } from "../src/push/base64";

const hmac = (key: Uint8Array, data: Uint8Array) => new Uint8Array(createHmac("sha256", key).update(data).digest());
/** RFC 5869 with output ≤ 32 bytes: one HMAC block is enough. */
function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  const prk = hmac(salt, ikm);
  return hmac(prk, concat(info, new Uint8Array([1]))).slice(0, len);
}

export type Receiver = { p256dh: string; auth: string; privateKey: CryptoKey; publicRaw: Uint8Array; authSecret: Uint8Array };

/** A browser-like subscription: a fresh P-256 key pair and a 16-byte auth secret. */
export async function newReceiver(): Promise<Receiver> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return { p256dh: b64urlEncode(publicRaw), auth: b64urlEncode(authSecret), privateKey: pair.privateKey, publicRaw, authSecret };
}

export async function importReceiver(privB64: string, pubB64: string, authB64: string): Promise<Receiver> {
  const publicRaw = b64urlDecode(pubB64);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: privB64, x: b64urlEncode(publicRaw.slice(1, 33)), y: b64urlEncode(publicRaw.slice(33)) },
    { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"],
  );
  return { p256dh: pubB64, auth: authB64, privateKey, publicRaw, authSecret: b64urlDecode(authB64) };
}

/** Decrypts an aes128gcm Web Push body the way a browser does (RFC 8291 §3.4, RFC 8188 §2). */
export async function decrypt(body: Uint8Array, r: Receiver): Promise<{ plaintext: Uint8Array; rs: number; senderPublic: Uint8Array }> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false);
  const idlen = body[20]!;
  const senderPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  if (ciphertext.length > rs) throw new Error("more than one record");

  const senderKey = await crypto.subtle.importKey("raw", senderPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: senderKey }, r.privateKey, 256));
  const enc = new TextEncoder();
  const ikm = hkdf(r.authSecret, ecdh, concat(enc.encode("WebPush: info\0"), r.publicRaw, senderPublic), 32);
  const cek = hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, ciphertext));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error("bad padding delimiter (want 0x02 for the last record)");
  return { plaintext: padded.slice(0, end), rs, senderPublic };
}
