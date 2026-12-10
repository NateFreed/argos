// Adds, replaces, lists or removes a mail account in ~/.config/argos/mail/accounts.json (or
// $HUB_MAIL_ACCOUNTS). No sudo: it runs as you and writes the file mode 0600 in a 0700 folder.
//
//   bun scripts/mail-add-account.ts [id]        add (or replace) an account; asks for the rest
//   bun scripts/mail-add-account.ts --list
//   bun scripts/mail-add-account.ts --remove <id>
//
// The password is typed without echo and checked by logging in (read-only: it lists the folders,
// reads no message, changes nothing) before it's saved. It never appears on screen, in a command
// line or in the environment. Then set HUB_MAIL=on in hub.env and restart Argos (docs/mail.md).

import { ACCOUNT_ID } from "../src/mail/protocol";
import {
  accountsFilePath, GMAIL, guessServer, parseAccount, readAccountsRaw, removeAccount, upsertAccount, type Provider,
} from "../src/mail/service/creds";
import { checkImapLogin } from "../src/mail/service/imap";

const file = accountsFilePath();
const die = (m: string): never => { console.error(`mail-add-account: ${m}`); process.exit(1); };

function ask(q: string, dflt = ""): string {
  const r = prompt(`${q}${dflt ? ` [${dflt}]` : ""}:`);
  if (r === null) return dflt;
  return r.trim() || dflt;
}

/** Reads a line without echo when stdin is a terminal (stty -echo around Bun's prompt()). */
function askHidden(q: string): string {
  const tty = !!process.stdin.isTTY;
  const stty = (a: string) => Bun.spawnSync(["stty", a], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
  if (tty) stty("-echo");
  try {
    return prompt(`${q}${tty ? " (not shown)" : ""}:`) ?? "";
  } finally {
    if (tty) { stty("echo"); process.stdout.write("\n"); }
  }
}

const yes = (q: string) => /^y(es)?$/i.test(ask(`${q} [y/N]`));

const arg = process.argv[2];
if (arg === "-h" || arg === "--help") {
  console.log("bun scripts/mail-add-account.ts [id] | --list | --remove <id>\nWrites " + file + " (mode 0600).");
  process.exit(0);
}
if (arg === "--list") {
  const list = readAccountsRaw(file);
  if (!list.length) console.log(`no accounts in ${file}`);
  for (const a of list) console.log(`${String(a.id).padEnd(16)} ${a.provider ?? "imap"}  ${a.address ?? a.user ?? ""}`);
  process.exit(0);
}
if (arg === "--remove") {
  const id = process.argv[3] ?? die("which account? --remove <id>");
  if (!(yes(`Remove account ${id} from Argos (the mailbox itself is untouched)?`))) die("stopped");
  console.log(removeAccount(file, id) ? `Removed ${id}. Restart Argos to stop watching it.` : `No account ${id}.`);
  process.exit(0);
}
if (arg?.startsWith("-")) die(`unknown option ${arg} (see --help)`);

console.log("Argos only reads mail and saves drafts; it can't send, and it never marks anything read.");
const id = arg ?? ask("Account id (lowercase letters, digits, dashes)", "personal");
if (!ACCOUNT_ID.test(id)) die(`account id "${id}": lowercase letters, digits and dashes`);
if (readAccountsRaw(file).some(a => a.id === id) && !(yes(`Account ${id} exists. Replace it?`))) die("stopped");

const user = ask("Address you log in with");
if (!user.includes("@")) die("that doesn't look like an email address");
const guess = guessServer(user);
const providerAns = (ask("Gmail (incl. Google Workspace) or other IMAP? gmail/imap", guess.provider)).toLowerCase();
if (providerAns !== "gmail" && providerAns !== "imap") die('answer "gmail" or "imap"');
const provider = providerAns as Provider;

const entry: Record<string, unknown> = { id, provider };
if (provider === "imap") {
  entry.host = ask("IMAP server", guess.host);
  const port = Number(ask("Port (TLS)", "993"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) die("bad port");
  entry.port = port;
}
entry.user = user;
const address = ask("Your address on drafts", user);
if (address !== user) entry.address = address;
const label = ask("Label in the app", id);
if (label !== id) entry.label = label;
const name = ask("Your name on drafts (optional)");
if (name) entry.name = name;

if (provider === "gmail") {
  console.log("Gmail needs an app password: turn on 2-Step Verification, then make one at");
  console.log("https://myaccount.google.com/apppasswords (see docs/mail.md). Spaces don't matter.");
} else {
  console.log("Use an app password if your provider offers them.");
}
entry.password = askHidden("Password");
if (!entry.password) die("no password");

let acct;
try { acct = parseAccount(entry, 0); } catch (e) { die((e as Error).message); }
console.log(`Checking the login to ${acct!.host}:${acct!.port}...`);
try {
  console.log(`ok: ${await checkImapLogin(acct!)}`);
} catch (e) {
  const msg = (e as { responseText?: string }).responseText || (e as Error).message || String(e);
  console.log(`The login didn't work: ${msg.replace(/\s+/g, " ").slice(0, 300)}`);
  if (provider === "gmail" && acct!.host === GMAIL.host) console.log("For Gmail, check that IMAP is allowed and that you used an app password, not your Google password.");
  if (!(yes("Save it anyway?"))) die("not saved");
}
const replaced = upsertAccount(file, entry);
console.log(`${replaced ? "Replaced" : "Saved"} ${id} in ${file} (mode 0600).`);
console.log("Set HUB_MAIL=on in ~/.config/argos/hub.env if you haven't, and restart Argos.");
process.exit(0);
