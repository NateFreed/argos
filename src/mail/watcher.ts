// Runs the mail watcher (src/mail/service/main.ts) as a child process of the hub, as the same
// user, and restarts it if it stops. It talks to the hub only over its Unix socket (mode 0600 in a
// 0700 directory), the same protocol a watcher run by a separate user would use (docs/mail.md).
// The hub never reads the passwords: it checks the accounts file's permissions and hands the
// child its path.

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { AccountsFileError, checkAccountsFile } from "./service/creds";

const MAIN = join(import.meta.dir, "service", "main.ts");
/** main.ts exits with this when the accounts file is missing, too open or not valid. */
const EX_CONFIG = 78;

export type WatcherOptions = {
  socketPath: string;
  accountsFile: string;
  log: (m: string) => void;
  restartMinMs?: number;
  restartMaxMs?: number;
  /** Tests: run something else. */
  cmd?: string[];
};

/** The environment the child gets: enough to run, and where its file and socket are. */
function childEnv(o: WatcherOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "TZ", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  env.HUB_MAIL_ACCOUNTS = o.accountsFile;
  env.HUB_MAIL_SOCKET = o.socketPath;
  return env;
}

// The hub's signal handlers end with process.exit(): take the children along.
const live = new Set<WatcherProcess>();
let exitHook = false;

export class WatcherProcess {
  /** Why the watcher isn't running, for the app; null while it runs (or is restarting). */
  error: string | null = null;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private stopped = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastErr = "";

  constructor(private o: WatcherOptions) {}

  get running(): boolean { return this.proc !== null; }

  /** Starts the child unless the accounts file is missing or open to others (then `error` says
      why, and nothing is started). Returns whether it started. */
  start(): boolean {
    this.stopped = false;
    try {
      checkAccountsFile(this.o.accountsFile);
    } catch (e) {
      if (!(e instanceof AccountsFileError)) throw e;
      this.error = e.message;
      this.o.log(`mail: not starting the watcher: ${e.message}`);
      return false;
    }
    mkdirSync(dirname(this.o.socketPath), { recursive: true, mode: 0o700 });
    live.add(this);
    if (!exitHook) { exitHook = true; process.on("exit", () => { for (const w of live) w.stop(); }); }
    this.spawn();
    return true;
  }

  private spawn() {
    if (this.stopped) return;
    const started = Date.now();
    this.lastErr = "";
    const pipes: Promise<void>[] = [];
    const proc = Bun.spawn(this.o.cmd ?? [process.execPath, MAIN], {
      env: childEnv(this.o),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Its last words (on stderr) may still be in the pipe: read them before deciding.
      onExit: (_p, code, signal) => void Promise.all(pipes).then(() => {
        if (this.proc === proc) this.proc = null;
        if (this.stopped) return;
        if (code === EX_CONFIG) {
          this.error = this.lastErr || "the mail watcher refused its accounts file";
          this.o.log(`mail: the watcher stopped: ${this.error}`);
          return;
        }
        if (Date.now() - started > 60_000) this.failures = 0;
        const min = this.o.restartMinMs ?? 2_000, max = this.o.restartMaxMs ?? 5 * 60_000;
        const delay = Math.min(max, min * 2 ** Math.min(this.failures++, 10));
        this.o.log(`mail: the watcher exited (${signal ?? `status ${code}`}); restarting in ${Math.round(delay / 1000)} s`);
        this.timer = setTimeout(() => { this.timer = null; this.spawn(); }, delay);
      }),
    });
    this.proc = proc;
    this.error = null;
    pipes.push(this.pipe(proc.stdout as ReadableStream<Uint8Array>, false), this.pipe(proc.stderr as ReadableStream<Uint8Array>, true));
  }

  private async pipe(stream: ReadableStream<Uint8Array>, isErr: boolean) {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of stream) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trimEnd();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          if (isErr) this.lastErr = line.replace(/^argos-mail: /, "").slice(0, 300);
          this.o.log(line.startsWith("argos-mail") ? line : `argos-mail: ${line}`);
        }
      }
    } catch { /* the child is gone */ }
  }

  stop(): void {
    live.delete(this);
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.proc?.kill("SIGTERM");
    this.proc = null;
  }
}
