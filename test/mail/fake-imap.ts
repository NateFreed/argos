// An in-process IMAP server for the tests, just big enough for imapflow: LOGIN, LIST, EXAMINE,
// SELECT, UID SEARCH, UID FETCH, IDLE, APPEND, NOOP, LOGOUT, plus STORE/COPY/MOVE/EXPUNGE so a
// test would notice if anything ever sent them. It keeps every command it receives, and a FETCH of
// BODY[] or RFC822 (not PEEK) on a read-write mailbox sets \Seen, as a real server does.

import { createServer, type Server, type Socket } from "node:net";

export type FakeMessage = { uid: number; flags: Set<string>; internalDate: Date; raw: Buffer };
type Box = { name: string; specialUse?: string; uidvalidity: number; uidnext: number; messages: FakeMessage[] };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function imapDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

type Tok = string | Tok[] | { literal: Buffer };

/** Tokenizes one command (with its literals already spliced in as Buffers). */
function tokenize(parts: (string | Buffer)[]): Tok[] {
  const out: Tok[] = [];
  const stack: Tok[][] = [out];
  for (const part of parts) {
    if (Buffer.isBuffer(part)) { stack.at(-1)!.push({ literal: part }); continue; }
    let i = 0;
    const s = part;
    while (i < s.length) {
      const c = s[i]!;
      if (c === " ") { i++; continue; }
      if (c === "(") { const l: Tok[] = []; stack.at(-1)!.push(l); stack.push(l); i++; continue; }
      if (c === ")") { stack.pop(); i++; continue; }
      if (c === '"') {
        let j = i + 1, v = "";
        while (j < s.length && s[j] !== '"') { if (s[j] === "\\") j++; v += s[j]; j++; }
        stack.at(-1)!.push(v);
        i = j + 1;
        continue;
      }
      if (/^\{\d+\+?\}$/.test(s.slice(i))) break; // literal marker at end of line
      let j = i, depth = 0;
      while (j < s.length && (depth > 0 || (s[j] !== " " && s[j] !== ")" && s[j] !== "("))) {
        if (s[j] === "[") depth++;
        if (s[j] === "]") depth--;
        j++;
      }
      stack.at(-1)!.push(s.slice(i, j));
      i = j;
    }
  }
  return out;
}

class Conn {
  buf = Buffer.alloc(0);
  parts: (string | Buffer)[] = [];
  need = 0;
  selected: Box | null = null;
  readOnly = true;
  authed = false;
  idleTag: string | null = null;
  knownExists = 0;
  constructor(readonly sock: Socket) {}
  send(s: string | Buffer) { if (!this.sock.destroyed) this.sock.write(s); }
}

export class FakeImap {
  /** Every command received, without its tag or literal bytes, e.g. "UID FETCH 3 (UID BODY.PEEK[])". */
  log: string[] = [];
  boxes = new Map<string, Box>();
  user = "sam@example.com";
  pass = "app-password";
  private server: Server;
  private conns = new Set<Conn>();
  port = 0;
  private nextValidity = 1000;

  constructor() {
    for (const [name, specialUse] of [["INBOX"], ["Drafts", "\\Drafts"], ["Sent", "\\Sent"], ["Trash", "\\Trash"]] as [string, string?][]) {
      this.boxes.set(name, { name, specialUse, uidvalidity: this.nextValidity++, uidnext: 1, messages: [] });
    }
    this.server = createServer(sock => this.accept(sock));
  }

  listen(): Promise<number> {
    return new Promise(res => this.server.listen(0, "127.0.0.1", () => {
      this.port = (this.server.address() as { port: number }).port;
      res(this.port);
    }));
  }

  close(): Promise<void> {
    for (const c of this.conns) c.sock.destroy();
    return new Promise(res => this.server.close(() => res()));
  }

  /** Cuts every connection, as if the network dropped. */
  dropAll(): void {
    for (const c of this.conns) c.sock.destroy();
  }

  get connections(): number { return this.conns.size; }

  /** Delivers a message; IDLEing clients on that mailbox hear about it at once. */
  add(raw: string | Buffer, opts: { box?: string; internalDate?: Date; flags?: string[] } = {}): number {
    const box = this.boxes.get(opts.box ?? "INBOX")!;
    const uid = box.uidnext++;
    box.messages.push({ uid, flags: new Set(opts.flags ?? []), internalDate: opts.internalDate ?? new Date(), raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw) });
    for (const c of this.conns) {
      if (c.selected === box && c.idleTag) { c.send(`* ${box.messages.length} EXISTS\r\n`); c.knownExists = box.messages.length; }
    }
    return uid;
  }

  /** As if the mailbox were rebuilt: new UIDVALIDITY, UIDs from 1 again. */
  renumber(boxName = "INBOX"): void {
    const box = this.boxes.get(boxName)!;
    box.uidvalidity = this.nextValidity++;
    box.uidnext = 1;
    for (const m of box.messages) m.uid = box.uidnext++;
  }

  flags(boxName = "INBOX"): Record<number, string[]> {
    return Object.fromEntries(this.boxes.get(boxName)!.messages.map(m => [m.uid, [...m.flags].sort()]));
  }

  private accept(sock: Socket) {
    const c = new Conn(sock);
    this.conns.add(c);
    sock.on("close", () => this.conns.delete(c));
    sock.on("error", () => {});
    sock.on("data", (d: Buffer) => this.onData(c, d));
    c.send("* OK [CAPABILITY IMAP4rev1 IDLE UIDPLUS SPECIAL-USE ID] fake server ready\r\n");
  }

  private onData(c: Conn, chunk: Buffer) {
    c.buf = Buffer.concat([c.buf, chunk]);
    for (;;) {
      if (c.need > 0) {
        if (c.buf.length < c.need) return;
        c.parts.push(c.buf.subarray(0, c.need));
        c.buf = c.buf.subarray(c.need);
        c.need = 0;
        continue;
      }
      const idx = c.buf.indexOf("\r\n");
      if (idx < 0) return;
      const line = c.buf.subarray(0, idx).toString("utf8");
      c.buf = c.buf.subarray(idx + 2);
      const lit = line.match(/\{(\d+)(\+?)\}$/);
      if (lit) {
        c.parts.push(line);
        c.need = Number(lit[1]);
        if (!lit[2]) c.send("+ Ready for literal data\r\n");
        continue;
      }
      c.parts.push(line);
      const parts = c.parts;
      c.parts = [];
      try { this.command(c, parts); } catch (e) { c.send(`* BAD ${(e as Error).message}\r\n`); }
    }
  }

  private command(c: Conn, parts: (string | Buffer)[]) {
    if (c.idleTag) {
      if (String(parts[0]).trim().toUpperCase() === "DONE") { c.send(`${c.idleTag} OK IDLE terminated\r\n`); c.idleTag = null; }
      return;
    }
    const toks = tokenize(parts);
    const tag = String(toks.shift());
    let cmd = String(toks.shift() ?? "").toUpperCase();
    let uid = false;
    if (cmd === "UID") { uid = true; cmd = String(toks.shift() ?? "").toUpperCase(); }
    const text = parts.map(p => (Buffer.isBuffer(p) ? `<${p.length} bytes>` : p)).join("");
    this.log.push(text.slice(text.indexOf(" ") + 1));
    const ok = (m = "done") => c.send(`${tag} OK ${m}\r\n`);
    const no = (m: string) => c.send(`${tag} NO ${m}\r\n`);
    const str = (t: Tok | undefined) => (typeof t === "string" ? t : t && !Array.isArray(t) ? t.literal.toString() : "");

    switch (cmd) {
      case "CAPABILITY": c.send("* CAPABILITY IMAP4rev1 IDLE UIDPLUS SPECIAL-USE ID\r\n"); return ok();
      case "ID": c.send('* ID ("name" "fake")\r\n'); return ok();
      case "NOOP": this.flushExists(c); return ok();
      case "LOGIN":
        if (str(toks[0]) === this.user && str(toks[1]) === this.pass) { c.authed = true; return ok("[CAPABILITY IMAP4rev1 IDLE UIDPLUS SPECIAL-USE ID] logged in"); }
        return no("[AUTHENTICATIONFAILED] Invalid credentials");
      case "LOGOUT": c.send("* BYE logging out\r\n"); ok(); c.sock.end(); return;
      case "ENABLE": return ok();
      case "LIST": case "LSUB": case "XLIST": {
        const pattern = str(toks.find(t => typeof t === "string" && t !== "" && !String(t).startsWith("(")) as Tok) || "*";
        if (toks.length >= 2 && str(toks[1]) === "") { c.send('* LIST (\\Noselect) "/" ""\r\n'); return ok(); }
        for (const b of this.boxes.values()) {
          if (pattern !== "*" && pattern !== "%" && pattern !== b.name) continue;
          c.send(`* ${cmd} (\\HasNoChildren${b.specialUse ? " " + b.specialUse : ""}) "/" "${b.name}"\r\n`);
        }
        return ok();
      }
      case "STATUS": {
        const b = this.boxes.get(str(toks[0]));
        if (!b) return no("no such mailbox");
        c.send(`* STATUS "${b.name}" (MESSAGES ${b.messages.length} UIDNEXT ${b.uidnext} UIDVALIDITY ${b.uidvalidity} UNSEEN ${b.messages.filter(m => !m.flags.has("\\Seen")).length})\r\n`);
        return ok();
      }
      case "SELECT": case "EXAMINE": {
        const b = this.boxes.get(str(toks[0]));
        if (!b) return no("no such mailbox");
        c.selected = b;
        c.readOnly = cmd === "EXAMINE";
        c.knownExists = b.messages.length;
        c.send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n");
        c.send(`* OK [PERMANENTFLAGS (${c.readOnly ? "" : "\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*"})] flags\r\n`);
        c.send(`* ${b.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
        c.send(`* OK [UIDVALIDITY ${b.uidvalidity}] UIDs valid\r\n* OK [UIDNEXT ${b.uidnext}] next\r\n`);
        return ok(`[${c.readOnly ? "READ-ONLY" : "READ-WRITE"}] ${cmd} completed`);
      }
      case "UNSELECT": c.selected = null; return ok();
      case "CLOSE": {
        if (c.selected && !c.readOnly) c.selected.messages = c.selected.messages.filter(m => !m.flags.has("\\Deleted"));
        c.selected = null;
        return ok();
      }
      case "IDLE":
        c.idleTag = tag;
        c.send("+ idling\r\n");
        this.flushExists(c);
        return;
      case "SEARCH": {
        const b = c.selected;
        if (!b) return no("select first");
        let set = b.messages.map((m, i) => ({ m, seq: i + 1 }));
        for (let i = 0; i < toks.length; i++) {
          const t = str(toks[i]).toUpperCase();
          if (t === "UID") { const range = str(toks[++i]); const max = b.messages.at(-1)?.uid ?? 0; set = set.filter(x => inSet(x.m.uid, range, max)); }
          else if (t === "SINCE") { const d = parseSearchDate(str(toks[++i])); set = set.filter(x => x.m.internalDate.getTime() >= d); }
          else if (t === "ALL") { /* everything */ }
          else return c.send(`${tag} BAD unsupported search key ${t}\r\n`);
        }
        c.send(`* SEARCH${set.map(x => " " + (uid ? x.m.uid : x.seq)).join("")}\r\n`);
        return ok();
      }
      case "FETCH": {
        const b = c.selected;
        if (!b) return no("select first");
        const range = str(toks[0]);
        const items = (Array.isArray(toks[1]) ? toks[1] : [toks[1]]).map(t => str(t as Tok).toUpperCase());
        const maxUid = b.messages.at(-1)?.uid ?? 0;
        b.messages.forEach((m, i) => {
          if (!(uid ? inSet(m.uid, range, maxUid) : inSet(i + 1, range, b.messages.length))) return;
          const out: (string | Buffer)[] = [`* ${i + 1} FETCH (UID ${m.uid}`];
          let seen = false;
          for (const it of items) {
            if (it === "UID") continue;
            if (it === "FLAGS") continue; // added at the end, after any \Seen change
            if (it === "INTERNALDATE") out.push(` INTERNALDATE "${imapDate(m.internalDate)}"`);
            else if (it === "RFC822.SIZE") out.push(` RFC822.SIZE ${m.raw.length}`);
            else if (it === "BODY.PEEK[]" || it === "BODY[]" || it === "RFC822" || it === "BINARY.PEEK[]") {
              if (!it.includes("PEEK")) seen = true;
              const name = it === "RFC822" ? "RFC822" : it.replace(".PEEK", "");
              out.push(` ${name} {${m.raw.length}}\r\n`, m.raw);
            } else if (it === "BODY.PEEK[HEADER]" || it === "BODY[HEADER]") {
              if (!it.includes("PEEK")) seen = true;
              const end = m.raw.indexOf("\r\n\r\n");
              const h = end >= 0 ? m.raw.subarray(0, end + 4) : m.raw;
              out.push(` BODY[HEADER] {${h.length}}\r\n`, h);
            }
          }
          if (seen && !c.readOnly) m.flags.add("\\Seen");
          if (items.includes("FLAGS") || seen) out.push(` FLAGS (${[...m.flags].join(" ")})`);
          out.push(")\r\n");
          for (const o of out) c.send(o);
        });
        return ok();
      }
      case "APPEND": {
        const b = this.boxes.get(str(toks[0]));
        if (!b) return no("[TRYCREATE] no such mailbox");
        const flags = (toks.find(t => Array.isArray(t)) as Tok[] | undefined)?.map(t => str(t)) ?? [];
        const lit = toks.find(t => t && typeof t === "object" && !Array.isArray(t)) as { literal: Buffer } | undefined;
        if (!lit) return c.send(`${tag} BAD no literal\r\n`);
        const u = this.add(Buffer.from(lit.literal), { box: b.name, flags });
        if (c.selected === b) this.flushExists(c);
        return ok(`[APPENDUID ${b.uidvalidity} ${u}] APPEND completed`);
      }
      case "STORE": {
        const b = c.selected;
        if (!b || c.readOnly) return no("read-only");
        const range = str(toks[0]); const op = str(toks[1]).toUpperCase(); const fl = (Array.isArray(toks[2]) ? toks[2] : [toks[2]]).map(t => str(t as Tok));
        for (const m of b.messages) if (inSet(m.uid, range, b.messages.at(-1)?.uid ?? 0)) {
          if (op.startsWith("+")) fl.forEach(f => m.flags.add(f));
          else if (op.startsWith("-")) fl.forEach(f => m.flags.delete(f));
          else m.flags = new Set(fl);
        }
        return ok();
      }
      case "EXPUNGE": {
        if (!c.selected || c.readOnly) return no("read-only");
        c.selected.messages = c.selected.messages.filter(m => !m.flags.has("\\Deleted"));
        return ok();
      }
      case "COPY": case "MOVE": case "CREATE": case "DELETE": case "RENAME": case "SUBSCRIBE": case "UNSUBSCRIBE":
        return ok(`${cmd} pretended`);
      default:
        return c.send(`${tag} BAD unknown command ${cmd}\r\n`);
    }
  }

  private flushExists(c: Conn) {
    if (c.selected && c.selected.messages.length !== c.knownExists) {
      c.knownExists = c.selected.messages.length;
      c.send(`* ${c.knownExists} EXISTS\r\n`);
    }
  }
}

function inSet(n: number, set: string, max: number): boolean {
  return set.split(",").some(part => {
    const [a, b] = part.split(":");
    const lo = a === "*" ? max : Number(a);
    if (b === undefined) return n === lo;
    const hi = b === "*" ? max : Number(b);
    return n >= Math.min(lo, hi) && n <= Math.max(lo, hi);
  });
}

function parseSearchDate(s: string): number {
  const m = s.match(/^(\d{1,2})-(\w{3})-(\d{4})$/);
  if (!m) return 0;
  return Date.UTC(Number(m[3]), MONTHS.indexOf(m[2]!), Number(m[1]));
}

/** A small RFC 5322 message. */
export function rfc822(o: { from?: string; to?: string; subject?: string; body?: string; messageId?: string; date?: Date; headers?: string[] } = {}): string {
  return [
    `From: ${o.from ?? "Prof. Hale <hale@school.example>"}`,
    `To: ${o.to ?? "Sam <sam@example.com>"}`,
    `Subject: ${o.subject ?? "Essay extension"}`,
    `Date: ${(o.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${o.messageId ?? `<${Math.random().toString(36).slice(2)}@school.example>`}`,
    ...(o.headers ?? []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    o.body ?? "Hi the owner, I can give you until Friday for the essay. Let me know if that works.",
    "",
  ].join("\r\n");
}
