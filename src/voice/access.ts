// Who may call the voice API: the same rule as the rest of the hub (checkPost in app.ts).
// Only the hub's own pages (same origin, which includes the /review/ prototypes and frames
// of them) and programs on the box itself (no Origin or Sec-Fetch-Site, e.g. curl) get in;
// another site's page open in the owner's browser does not. tailscale serve plus the tailnet policy
// decide which devices reach the hub at all.

export type Refusal = { status: number; error: string };

export function sameOriginOnly(req: Request): Refusal | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return { status: 403, error: "cross_site" };
  const origin = req.headers.get("origin");
  if (origin) {
    let o: string;
    try { o = new URL(origin).host; } catch { return { status: 403, error: "bad_origin" }; }
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
    if (!hosts.includes(o)) return { status: 403, error: "cross_origin" };
  }
  return null;
}

/** The access check plus the content type and size a route takes. */
export function checkVoicePost(req: Request, types: string[], maxBytes: number): Refusal | null {
  const bad = sameOriginOnly(req);
  if (bad) return bad;
  const type = (req.headers.get("content-type") || "").toLowerCase().split(";")[0]!.trim();
  if (!types.includes(type)) return { status: 415, error: types[0] === "application/json" ? "json_only" : "wav_only" };
  const len = Number(req.headers.get("content-length") || 0);
  if (len > maxBytes) return { status: 413, error: "too_large" };
  return null;
}

/** Reads the body, refusing more than maxBytes even when no Content-Length was sent. */
export async function readBody(req: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const bytes = new Uint8Array(await req.arrayBuffer());
  return bytes.byteLength > maxBytes ? "too_large" : bytes;
}

export async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown> | "too_large" | null> {
  const bytes = await readBody(req, maxBytes);
  if (bytes === "too_large") return bytes;
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
