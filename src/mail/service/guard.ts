// A firewall in front of imapflow: every IMAP command imapflow sends goes through its exec(),
// so the service replaces exec() with one that lets only read-only commands through, plus APPEND
// to the Drafts folder with the \Draft flag. STORE, COPY, MOVE, EXPUNGE, DELETE, CREATE, RENAME,
// SELECT (read-write) and CLOSE never reach the server, whatever the code above asks for.
// FETCH must use BODY.PEEK / BINARY.PEEK, so nothing gets marked \Seen.

type Attr = { type?: string; value?: unknown; section?: unknown; partial?: unknown } | Attr[] | string | number | null | undefined;

const ALWAYS = new Set([
  "CAPABILITY", "ID", "LOGIN", "AUTHENTICATE", "ENABLE", "COMPRESS", "NAMESPACE",
  "LIST", "XLIST", "LSUB", "EXAMINE", "STATUS", "SEARCH", "UID SEARCH",
  "IDLE", "NOOP", "LOGOUT", "STARTTLS", "UNSELECT",
]);
const FETCH = new Set(["FETCH", "UID FETCH"]);

export class ForbiddenCommand extends Error {
  constructor(public command: string, why: string) {
    super(`blocked IMAP ${command}: ${why}`);
  }
}

function* atoms(a: Attr): Generator<Exclude<Attr, Attr[]>> {
  if (Array.isArray(a)) for (const x of a) yield* atoms(x);
  else if (a && typeof a === "object") {
    yield a;
    if (Array.isArray(a.value)) yield* atoms(a.value as Attr[]);
  } else yield a;
}

/** Throws unless the command is allowed. `isDrafts` says whether a (wire-encoded) path is the
    one folder APPEND may write to. */
export function checkCommand(command: string, attributes: unknown, isDrafts: (path: string) => boolean): void {
  const cmd = String(command).toUpperCase();
  if (ALWAYS.has(cmd)) return;
  if (FETCH.has(cmd)) {
    for (const a of atoms(attributes as Attr)) {
      if (!a || typeof a !== "object" || Array.isArray(a)) continue;
      const v = typeof a.value === "string" ? a.value.toUpperCase() : "";
      // BODY[...] and BINARY[...] without .PEEK, RFC822 and RFC822.TEXT all set \Seen.
      if ((v === "BODY" || v === "BINARY") && a.section !== undefined) throw new ForbiddenCommand(cmd, `${v}[] without PEEK`);
      if (v === "RFC822" || v === "RFC822.TEXT") throw new ForbiddenCommand(cmd, v);
    }
    return;
  }
  if (cmd === "APPEND") {
    const list = Array.isArray(attributes) ? (attributes as Attr[]) : [];
    const first = list[0] as { value?: unknown } | string | undefined;
    const path = typeof first === "string" ? first : typeof first?.value === "string" ? first.value : null;
    if (path === null || !isDrafts(path)) throw new ForbiddenCommand(cmd, "only to the Drafts folder");
    const flags = list.find(x => Array.isArray(x)) as Attr[] | undefined;
    const names = (flags ?? []).map(f => (typeof f === "object" && f && !Array.isArray(f) ? String(f.value) : String(f)).toUpperCase());
    if (!names.includes("\\DRAFT")) throw new ForbiddenCommand(cmd, "without the \\Draft flag");
    return;
  }
  throw new ForbiddenCommand(cmd, "not on the read-only list");
}

type Execer = { exec: (command: string, attributes?: unknown, options?: unknown) => Promise<unknown> };

/** Wraps a client's exec() so every command passes checkCommand first. */
export function guardClient<T extends Execer>(client: T, isDrafts: (path: string) => boolean, onBlocked?: (e: ForbiddenCommand) => void): T {
  const exec = client.exec.bind(client);
  client.exec = (command: string, attributes?: unknown, options?: unknown) => {
    try {
      checkCommand(command, attributes, isDrafts);
    } catch (e) {
      if (e instanceof ForbiddenCommand) onBlocked?.(e);
      return Promise.reject(e);
    }
    return exec(command, attributes, options);
  };
  return client;
}
