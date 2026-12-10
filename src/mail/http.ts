// A small router for the routes mail and notify add to the hub. registerMail(app, db) wraps
// app.handle, so step 1's app.ts stays as it was. Every route gets the same checks step 1 gives
// the push API, plus two more:
//   - writes (POST/PUT/DELETE): same-origin JSON only (Sec-Fetch-Site, Origin vs Host), size cap
//   - reads: refused when the browser says the request is cross-site
//   - Host must be loopback or the hub's own name (HUB_ORIGIN): stops a page on another site
//     reaching the hub through DNS rebinding from a browser on the box itself
// The hub listens on 127.0.0.1 only; the tailnet reaches it through `tailscale serve`, which adds
// Tailscale-User-Login. Handlers get that login as `user` (recorded, e.g. on saved drafts).

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
    "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
export const fail = (status: number, error: string) => json({ error }, status);

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Ctx = { url: URL; params: Record<string, string>; body: Record<string, unknown>; user: string | null };
export type Handler = (req: Request, ctx: Ctx) => Response | Promise<Response>;

const DEFAULT_MAX_BODY = 8 * 1024;

export function checkRead(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return fail(403, "cross_site");
  return null;
}

/** Step 1's checkPost, for any method with a body. */
export function checkWrite(req: Request, maxBody: number): Response | null {
  const bad = checkRead(req);
  if (bad) return bad;
  const origin = req.headers.get("origin");
  if (origin) {
    let o: string;
    try { o = new URL(origin).host; } catch { return fail(403, "bad_origin"); }
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")].filter(Boolean);
    if (!hosts.includes(o)) return fail(403, "cross_origin");
  }
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail(415, "json_only");
  if (Number(req.headers.get("content-length") || 0) > maxBody) return fail(413, "too_large");
  return null;
}

export function checkHost(req: Request, allowed: string[]): Response | null {
  // Bun.serve builds req.url from the Host header; a hand-made Request may have only the URL.
  const host = (req.headers.get("host") || new URL(req.url).host).toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
  if (name === "127.0.0.1" || name === "localhost" || name === "[::1]") return null;
  if (allowed.some(a => a.toLowerCase() === host || a.toLowerCase() === name)) return null;
  return fail(403, "bad_host");
}

/** Host names from HUB_ORIGIN (e.g. https://box.tailnet.ts.net). */
export function hostsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  try { return env.HUB_ORIGIN ? [new URL(env.HUB_ORIGIN).host] : []; } catch { return []; }
}

export class Router {
  private routes: { method: Method; parts: string[]; handler: Handler; maxBody: number }[] = [];
  constructor(private allowedHosts: string[], private log: (m: string) => void = console.error) {}

  add(method: Method, pattern: string, handler: Handler, opts: { maxBody?: number } = {}): this {
    this.routes.push({ method, parts: pattern.split("/"), handler, maxBody: opts.maxBody ?? DEFAULT_MAX_BODY });
    return this;
  }

  /** The response, or null when no route matches (the request goes on to step 1's handler). */
  async handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return null;
    const segs = url.pathname.split("/");
    let pathMatched = false;
    for (const r of this.routes) {
      if (r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length && ok; i++) {
        const p = r.parts[i]!;
        if (p.startsWith(":")) {
          try { params[p.slice(1)] = decodeURIComponent(segs[i]!); } catch { ok = false; }
          if (ok && !params[p.slice(1)]) ok = false;
        } else ok = p === segs[i];
      }
      if (!ok) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      const bad = checkHost(req, this.allowedHosts) ?? (req.method === "GET" ? checkRead(req) : checkWrite(req, r.maxBody));
      if (bad) return bad;
      let body: Record<string, unknown> = {};
      if (req.method !== "GET") {
        const text = await req.text();
        if (text.length > r.maxBody) return fail(413, "too_large");
        try {
          const v = JSON.parse(text || "{}");
          if (!v || typeof v !== "object" || Array.isArray(v)) return fail(400, "bad_json");
          body = v;
        } catch { return fail(400, "bad_json"); }
      }
      try {
        const res = await r.handler(req, { url, params, body, user: req.headers.get("tailscale-user-login")?.slice(0, 120) || null });
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!res.headers.has(k)) res.headers.set(k, v);
        return res;
      } catch (e) {
        this.log(`${req.method} ${url.pathname} failed: ${(e as Error).message}`);
        return fail(500, "internal_error");
      }
    }
    return pathMatched ? fail(405, "method_not_allowed") : null;
  }

  /** Puts this router in front of an app's handler (step 1's createApp result). */
  mount(app: { handle: (req: Request) => Promise<Response> }): void {
    const inner = app.handle;
    app.handle = async (req: Request) => (await this.handle(req)) ?? inner(req);
  }
}
