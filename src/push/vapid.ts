// VAPID (RFC 8292): the hub proves to the push service (Apple, Google, Mozilla)
// that it is the server the subscription was made for. ES256 JWT, Web Crypto only.
// Adapted from recipes's push-vapid.ts.
//
// Keys are base64url: public = uncompressed P-256 point (65 bytes, 0x04 || X || Y),
// private = the 32-byte scalar d. Same format as `web-push generate-vapid-keys`.

import { b64urlDecode, b64urlEncode } from "./base64";

export type VapidKeys = { publicKey: string; privateKey: string };
export type Vapid = VapidKeys & { subject: string; signingKey: CryptoKey };

/** JWT lifetime. RFC 8292 allows up to 24 h; 12 h is what the web-push library uses with Apple. */
export const JWT_TTL_S = 12 * 60 * 60;

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = new Uint8Array(65);
  pub[0] = 0x04;
  pub.set(b64urlDecode(jwk.x!), 1);
  pub.set(b64urlDecode(jwk.y!), 33);
  return { publicKey: b64urlEncode(pub), privateKey: jwk.d! };
}

export async function loadVapid(keys: VapidKeys, subject: string): Promise<Vapid> {
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(subject)) throw new Error("vapid_subject_invalid");
  const pub = b64urlDecode(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error("vapid_public_key_invalid");
  const d = b64urlDecode(keys.privateKey);
  if (d.length !== 32) throw new Error("vapid_private_key_invalid");
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33)), d: b64urlEncode(d), ext: false },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return { ...keys, subject, signingKey };
}

/** The JWT audience: scheme and host of the push endpoint (RFC 8292 §2). */
export function audienceOf(endpoint: string): string {
  const u = new URL(endpoint);
  return `${u.protocol}//${u.host}`;
}

export async function vapidJwt(vapid: Vapid, audience: string, nowS = Math.floor(Date.now() / 1000)): Promise<string> {
  const enc = new TextEncoder();
  const head = b64urlEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64urlEncode(enc.encode(JSON.stringify({ aud: audience, exp: nowS + JWT_TTL_S, sub: vapid.subject })));
  const input = `${head}.${claims}`;
  // Web Crypto's ECDSA signature is already r || s (IEEE P1363), which is what ES256 wants.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.signingKey, enc.encode(input));
  return `${input}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** The Authorization header value for one push request (RFC 8292 §3). */
export async function vapidAuthorization(vapid: Vapid, endpoint: string, nowS?: number): Promise<string> {
  return `vapid t=${await vapidJwt(vapid, audienceOf(endpoint), nowS)}, k=${vapid.publicKey}`;
}
