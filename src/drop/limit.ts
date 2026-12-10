// Body-size policy for the whole hub once uploads need a big maxRequestBodySize.
//
// Bun.serve has one global limit. Drop uploads need ~2 GB, so the global limit goes up to
// DROP_MAX_REQUEST and this guard puts the old limits back for everything that isn't an upload:
//   - a Content-Length over NON_UPLOAD_MAX is refused before any of the body is read (413)
//   - a body with no Content-Length (chunked) is refused outright (411): every real client of the
//     JSON and voice routes sends a length, and without one a handler's req.text() would buffer
//     as much as the global limit allows.
// A declared length is enforced by the HTTP framing itself (Bun stops at Content-Length bytes), so
// a client that lies about it can't make the handler read more than it declared.
// Uploads (POST /api/drop/upload) are the one exception; the Drop route streams them to disk and
// enforces its own cap while reading.

/** What every non-upload route may receive: the voice route's ~60 s of 16 kHz WAV is the largest. */
export const NON_UPLOAD_MAX = 2 * 1024 * 1024 + 1024;
/** A Drop file (2 GB) plus slack for the framing; this is what Bun.serve's maxRequestBodySize needs. */
export const DROP_MAX_FILE = 2 * 1024 * 1024 * 1024;
export const DROP_MAX_REQUEST = DROP_MAX_FILE + 1024 * 1024;

export const UPLOAD_PATH = "/api/drop/upload";

const refuse = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Connection: "close" } });

/** Returns a refusal, or null when the request may go on. */
export function checkBodySize(req: Request, max = NON_UPLOAD_MAX): Response | null {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return null;
  if (new URL(req.url).pathname === UPLOAD_PATH) return null;
  const len = req.headers.get("content-length");
  if (len !== null) return Number(len) > max ? refuse(413, "too_large") : null;
  if (req.headers.has("transfer-encoding") && req.body) return refuse(411, "length_required");
  return null;
}

export function guardBodies(handler: (req: Request) => Response | Promise<Response>, max = NON_UPLOAD_MAX) {
  return (req: Request) => checkBodySize(req, max) ?? handler(req);
}
