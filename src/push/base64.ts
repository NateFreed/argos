// base64url (RFC 4648 §5, no padding): how Web Push carries keys and how JWTs are encoded.

export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

export function b64urlDecode(str: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(str)) throw new Error("base64url_invalid");
  return new Uint8Array(Buffer.from(str, "base64url"));
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
