// argos-mail: the mail watcher. Watches every account read-only, hands new messages to the hub
// over a Unix socket, and on request returns a message's source, says which messages are read, or
// saves a draft. It has no code to send mail.
//
// Normally the hub starts it as a child process (HUB_MAIL=on; see src/mail/index.ts). It can also
// run on its own, e.g. as a separate locked-down user under a system unit (docs/mail.md):
//
//   HUB_MAIL_ACCOUNTS   the accounts file (default ~/.config/argos/mail/accounts.json, mode 0600)
//   HUB_MAIL_SOCKET     where to listen (default $XDG_RUNTIME_DIR/argos/mail.sock)
//   HUB_MAIL_SOCKET_MODE  the socket's mode, octal (default 600; 660 for a shared group)
//
// Exits with status 78 (EX_CONFIG) when the accounts file is missing, too open or unreadable.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultSocketPath } from "../protocol";
import { accountsFilePath, loadAccounts, type Account } from "./creds";
import { MailService } from "./server";

export const EX_CONFIG = 78;

const log = (m: string) => console.log(m);
const versionFile = join(import.meta.dir, "..", "..", "..", "VERSION");
const version = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "dev";

const env = process.env;
const file = accountsFilePath(env);
let accounts: Account[];
try {
  accounts = loadAccounts(file, log);
} catch (e) {
  console.error(`argos-mail: ${(e as Error).message}`);
  process.exit(EX_CONFIG);
}

const dataDir = join(env.XDG_DATA_HOME || join(env.HOME || "/nonexistent", ".local", "share"), "argos");
const socket = env.HUB_MAIL_SOCKET || defaultSocketPath(env, dataDir);
const mode = env.HUB_MAIL_SOCKET_MODE ? parseInt(env.HUB_MAIL_SOCKET_MODE, 8) : 0o600;
if (!Number.isInteger(mode) || mode & ~0o660) {
  console.error("argos-mail: HUB_MAIL_SOCKET_MODE must be 600 or 660");
  process.exit(EX_CONFIG);
}
// The directory is ours alone unless the socket is meant for a group (then the unit makes it).
if (!env.HUB_MAIL_SOCKET) mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });

const service = new MailService(accounts, { log, version });
await service.listen(socket, mode);
await service.start();
log(`argos-mail ${version}: ${accounts.length} account(s) [${accounts.map(a => a.id).join(", ")}], socket ${socket}`);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    const t = setTimeout(() => process.exit(0), 5_000);
    service.stop().finally(() => { clearTimeout(t); process.exit(0); });
  });
}
