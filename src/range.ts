// HTTP byte ranges (RFC 9110 §14) for the files the hub serves: the app (public/), /voice/ and
// /review/. iPhone Safari asks for audio and video with "Range: bytes=0-1" first and won't play
// a file whose server answers that with a plain 200, so every file answers ranges.
//
// One range per request; a multi-range request gets the whole file (allowed by the spec).
// If-Range with a different validator also gets the whole file.

export type ByteRange = { start: number; end: number };   // inclusive

/** The single range a Range header asks for, "unsatisfiable", or null to send the whole file. */
export function parseRange(header: string | null, size: number): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!m) return null;                                  // another unit: ignore it
  const specs = m[1]!.split(",").map(s => s.trim()).filter(Boolean);
  if (specs.length !== 1) return null;                  // multi-range: send it all
  const r = /^(\d*)\s*-\s*(\d*)$/.exec(specs[0]!);
  if (!r || (r[1] === "" && r[2] === "")) return null;
  if (r[1] === "") {                                     // bytes=-N: the last N bytes
    const n = Number(r[2]);
    if (!Number.isSafeInteger(n) || n === 0) return "unsatisfiable";
    return size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(r[1]);
  let end = r[2] === "" ? size - 1 : Number(r[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start >= size) return "unsatisfiable";            // checked first: "bytes=10-" of 10 bytes
  if (end < start) return null;                          // invalid: ignore the header
  if (end >= size) end = size - 1;
  return { start, end };
}

/**
 * A response for a whole file that honours Range and If-Range.
 * headers: the response headers for a 200 (Content-Type, caching, security); etag: the file's
 * strong validator when there is one.
 */
export function fileResponse(req: Request, bytes: Uint8Array, headers: Record<string, string>, etag?: string): Response {
  const size = bytes.byteLength;
  const base: Record<string, string> = { ...headers, "Accept-Ranges": "bytes" };
  if (etag) base.ETag = etag;
  const head = req.method === "HEAD";
  let range = parseRange(req.headers.get("range"), size);
  const ifRange = req.headers.get("if-range");
  if (range && ifRange && (!etag || ifRange.trim() !== etag || etag.startsWith("W/"))) range = null;
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}`, "Content-Length": "0" } });
  }
  if (range) {
    const part = bytes.subarray(range.start, range.end + 1);
    return new Response(head ? null : part, {
      status: 206,
      headers: { ...base, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(part.byteLength) },
    });
  }
  return new Response(head ? null : bytes, { status: 200, headers: { ...base, "Content-Length": String(size) } });
}
