// Web Push payload encryption: "aes128gcm" content coding (RFC 8188) with the
// Web Push key derivation (RFC 8291). Web Crypto only, no dependencies.
// Adapted from recipes's push-encrypt.ts; checked here against the RFC 8291 §5
// example byte for byte, and by a separate receiver-side decryptor in the tests.
//
// Body = salt(16) || rs(4, big-endian) || idlen(1) = 65 || sender public key(65) || ciphertext
//   PRK_key = HKDF-Extract(auth_secret, ECDH(sender_priv, ua_pub))
//   IKM     = HKDF-Expand(PRK_key, "WebPush: info\0" || ua_pub || sender_pub, 32)
//   PRK     = HKDF-Extract(salt, IKM)
//   CEK     = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
//   NONCE   = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
// One record, so the plaintext ends with the 0x02 "last record" delimiter.

import { b64urlDecode, concat } from "./base64";

export const RECORD_SIZE = 4096;
const KEY_LEN = 65;
const TAG_LEN = 16;
const HEADER_LEN = 16 + 4 + 1 + KEY_LEN;
/** The largest plaintext that fits in one 4096-byte record (4096 - 16 tag - 1 delimiter). */
export const MAX_PLAINTEXT = RECORD_SIZE - TAG_LEN - 1;

const enc = new TextEncoder();

export type EncryptSeams = {
  /** Fixed salt, for the RFC test vector only. Normally random. */
  salt?: Uint8Array;
  /** Fixed sender ECDH key pair, for the RFC test vector only. Normally a fresh pair per message. */
  senderKeys?: CryptoKeyPair;
};

/** Checks a subscription's keys: p256dh must be an uncompressed P-256 point on the curve, auth 16 bytes. */
export async function importReceiverKey(p256dh: string): Promise<{ raw: Uint8Array; key: CryptoKey }> {
  const raw = b64urlDecode(p256dh);
  if (raw.length !== KEY_LEN || raw[0] !== 0x04) throw new Error("p256dh_invalid");
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return { raw, key };
  } catch {
    throw new Error("p256dh_not_on_curve");
  }
}

export function decodeAuthSecret(auth: string): Uint8Array {
  const secret = b64urlDecode(auth);
  if (secret.length !== 16) throw new Error("auth_invalid");
  return secret;
}

export async function encryptPayload(
  plaintext: Uint8Array,
  p256dh: string,
  auth: string,
  seams: EncryptSeams = {},
): Promise<Uint8Array> {
  if (plaintext.length > MAX_PLAINTEXT) throw new Error("payload_too_large");
  const ua = await importReceiverKey(p256dh);
  const authSecret = decodeAuthSecret(auth);

  const sender = seams.senderKeys ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const senderPub = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));

  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: ua.key }, sender.privateKey, 256),
  );
  const ikm = await hkdf(ecdh, authSecret, concat(enc.encode("WebPush: info\0"), ua.raw, senderPub), 32);

  const salt = seams.salt ?? crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error("salt_invalid");
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))),
  );

  const header = new Uint8Array(HEADER_LEN);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = KEY_LEN;
  header.set(senderPub, 21);
  return concat(header, ciphertext);
}

/** HKDF-SHA-256, extract and expand in one call. */
export async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}
