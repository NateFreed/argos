import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountsFilePath, AccountsFileError, checkAccountsFile, guessServer, loadAccounts, parseAccount, publicInfo, readAccountsRaw, removeAccount, upsertAccount,
} from "../../src/mail/service/creds";
import { buildDraft, checkDraft, encodeHeaderText } from "../../src/mail/service/draft";
import { checkCommand, ForbiddenCommand, guardClient } from "../../src/mail/service/guard";

const isDrafts = (p: string) => p === "Drafts";
const atom = (value: string, extra: Record<string, unknown> = {}) => ({ type: "ATOM", value, ...extra });

describe("command firewall", () => {
  test("lets the read-only commands through", () => {
    for (const c of ["CAPABILITY", "LOGIN", "ID", "LIST", "LSUB", "EXAMINE", "STATUS", "UID SEARCH", "SEARCH", "IDLE", "NOOP", "LOGOUT", "ENABLE", "NAMESPACE", "UNSELECT"]) {
      expect(() => checkCommand(c, [], isDrafts)).not.toThrow();
    }
  });

  test.each(["STORE", "UID STORE", "COPY", "UID COPY", "MOVE", "UID MOVE", "EXPUNGE", "UID EXPUNGE", "DELETE", "CREATE", "RENAME",
    "SUBSCRIBE", "UNSUBSCRIBE", "SELECT", "CLOSE", "GETQUOTAROOT", "XYZZY"])("refuses %s", cmd => {
    expect(() => checkCommand(cmd, [], isDrafts)).toThrow(ForbiddenCommand);
  });

  test("FETCH only with PEEK", () => {
    const seq = { type: "SEQUENCE", value: "1:*" };
    expect(() => checkCommand("UID FETCH", [seq, [atom("UID"), atom("BODY.PEEK", { section: [] }), atom("RFC822.SIZE")]], isDrafts)).not.toThrow();
    expect(() => checkCommand("UID FETCH", [seq, [atom("BODY.PEEK", { section: [atom("HEADER")] })]], isDrafts)).not.toThrow();
    expect(() => checkCommand("UID FETCH", [seq, [atom("BINARY.PEEK", { section: [atom("1")] })]], isDrafts)).not.toThrow();
    expect(() => checkCommand("UID FETCH", [seq, [atom("BODY", { section: [] })]], isDrafts)).toThrow("without PEEK");
    expect(() => checkCommand("FETCH", [seq, [atom("BINARY", { section: [atom("2")] })]], isDrafts)).toThrow("without PEEK");
    expect(() => checkCommand("FETCH", [seq, [atom("RFC822")]], isDrafts)).toThrow("RFC822");
    expect(() => checkCommand("FETCH", [seq, atom("RFC822.TEXT")], isDrafts)).toThrow("RFC822.TEXT");
  });

  test("APPEND only to the Drafts folder, only with \\Draft", () => {
    const lit = { type: "LITERAL", value: Buffer.from("x") };
    expect(() => checkCommand("APPEND", [atom("Drafts"), [atom("\\Draft"), atom("\\Seen")], lit], isDrafts)).not.toThrow();
    expect(() => checkCommand("APPEND", [atom("INBOX"), [atom("\\Draft")], lit], isDrafts)).toThrow("only to the Drafts folder");
    expect(() => checkCommand("APPEND", [atom("Sent"), [atom("\\Draft")], lit], isDrafts)).toThrow("only to the Drafts folder");
    expect(() => checkCommand("APPEND", [atom("Drafts"), [atom("\\Seen")], lit], isDrafts)).toThrow("\\Draft");
    expect(() => checkCommand("APPEND", [atom("Drafts"), lit], isDrafts)).toThrow("\\Draft");
    expect(() => checkCommand("APPEND", [atom("Drafts"), [atom("\\Draft")], lit], () => false)).toThrow("only to the Drafts folder");
  });

  test("guardClient: a blocked command never reaches the inner exec", async () => {
    const sent: string[] = [];
    const client = { exec: async (c: string, _attrs?: unknown) => { sent.push(c); return "ok"; } };
    const blocked: string[] = [];
    guardClient(client, isDrafts, e => blocked.push(e.command));
    expect(await client.exec("NOOP")).toBe("ok");
    await expect(client.exec("UID STORE", [])).rejects.toThrow(ForbiddenCommand);
    await expect(client.exec("EXPUNGE")).rejects.toThrow(ForbiddenCommand);
    expect(sent).toEqual(["NOOP"]);
    expect(blocked).toEqual(["UID STORE", "EXPUNGE"]);
  });
});

describe("accounts file", () => {
  const write = (content: unknown, mode = 0o600) => {
    const file = join(mkdtempSync(join(tmpdir(), "argos-accounts-")), "accounts.json");
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
    chmodSync(file, mode); // the umask may have taken bits off
    return file;
  };

  test("parses an account; the password is kept as is; address defaults to the login", () => {
    const a = parseAccount({ id: "personal", host: "imap.example.com", user: "me@example.com", password: "ab=cd ef#gh \"q\"" }, 0);
    expect(a).toEqual({ kind: "imap", provider: "imap", id: "personal", label: "personal", host: "imap.example.com", port: 993, user: "me@example.com", pass: "ab=cd ef#gh \"q\"", address: "me@example.com", mailboxes: ["INBOX"] });
    expect(publicInfo(a)).toEqual({ id: "personal", kind: "imap", label: "personal", address: "me@example.com" });
    expect(JSON.stringify(publicInfo(a))).not.toContain("ab=cd");
    const b = parseAccount({ id: "work", host: "h", port: 1993, user: "login-name", password: "p", address: "me@work.example", label: "Work", name: "Sam", drafts: "Brouillons", sent: "none", mailboxes: ["INBOX", "Lists"] }, 1);
    expect(b).toMatchObject({ port: 1993, address: "me@work.example", label: "Work", name: "Sam", drafts: "Brouillons", sent: "none", mailboxes: ["INBOX", "Lists"] });
    expect(publicInfo(b).address).toBe("me@work.example");
  });

  test("provider gmail: imap.gmail.com:993 whatever else is given, app password without its spaces", () => {
    const g = parseAccount({ id: "personal", provider: "gmail", user: "me@example.com", password: "abcd efgh ijkl mnop", host: "evil.example", port: 143 }, 0);
    expect(g).toMatchObject({ provider: "gmail", host: "imap.gmail.com", port: 993, pass: "abcdefghijklmnop", address: "me@example.com" });
    expect(() => parseAccount({ id: "x", provider: "pop3", host: "h", user: "u", password: "p" }, 0)).toThrow('provider must be "gmail" or "imap"');
    expect(() => parseAccount({ id: "x", provider: "imap", user: "u@example.com", password: "p" }, 0)).toThrow("missing host");
    expect(() => parseAccount({ id: "x", provider: "gmail", user: "u@example.com", password: "   " }, 0)).toThrow("missing password");
  });

  test("the file can't switch on plain-text IMAP", () => {
    expect(parseAccount({ id: "x", host: "h", user: "u@e.example", password: "p", insecure: true }, 0).insecure).toBeUndefined();
  });

  test("errors name the field, never the value", () => {
    expect(() => parseAccount({ id: "x", host: "h", user: "u@e.example" }, 0)).toThrow("missing password");
    expect(() => parseAccount({ id: "Bad Id", host: "h", user: "u", password: "p" }, 0)).toThrow("id");
    expect(() => parseAccount({ id: "x", host: "h", user: "u", password: "p\nq" }, 0)).toThrow("line break");
    expect(() => parseAccount("nope", 0)).toThrow("not an object");
    try { parseAccount({ id: "x", host: "h", user: "u", password: "hunter2", port: 99999 }, 0); } catch (e) { expect((e as Error).message).not.toContain("hunter2"); }
  });

  test("loadAccounts reads the list and skips bad entries (and a repeated id)", () => {
    const file = write([
      { id: "personal", host: "h", user: "me@example.com", password: "p" },
      { id: "broken", host: "h" },
      { id: "personal", host: "h2", user: "x@example.com", password: "p" },
    ]);
    const logs: string[] = [];
    expect(loadAccounts(file, m => logs.push(m)).map(a => a.host)).toEqual(["h"]);
    expect(logs).toEqual(["skipping an account (broken: missing password)", "skipping an account (personal: id used twice)"]);
  });

  test("refuses a file others can read or write, and says how to fix it", () => {
    for (const mode of [0o644, 0o640, 0o604, 0o620, 0o660]) {
      const file = write([], mode);
      expect(() => checkAccountsFile(file)).toThrow(AccountsFileError);
      expect(() => loadAccounts(file, () => {})).toThrow(`chmod 600 ${file}`);
    }
    expect(() => checkAccountsFile(write([], 0o600))).not.toThrow();
    expect(() => checkAccountsFile(write([], 0o400))).not.toThrow();
  });

  test("a missing file, a directory, bad JSON or not a list: refused, without quoting the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "argos-accounts-"));
    expect(() => loadAccounts(join(dir, "nope.json"), () => {})).toThrow("no accounts file");
    expect(() => checkAccountsFile(dir)).toThrow("not a file");
    const bad = write(`[{"id": "x", "password": "hunter2",}]`);
    let msg = "";
    try { loadAccounts(bad, () => {}); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain("not valid JSON");
    expect(msg).not.toContain("hunter2");
    expect(() => loadAccounts(write({ id: "x" }), () => {})).toThrow("JSON list");
  });

  test("writing (mail-add-account): 0600 in a 0700 folder, replace by id, keep the others, remove", () => {
    const file = join(mkdtempSync(join(tmpdir(), "argos-accounts-")), "mail", "accounts.json");
    expect(readAccountsRaw(file)).toEqual([]);
    expect(upsertAccount(file, { id: "personal", provider: "gmail", user: "me@example.com", password: "p" })).toBe(false);
    expect(upsertAccount(file, { id: "work", provider: "imap", host: "imap.example.com", user: "me@example.com", password: "p" })).toBe(false);
    expect(upsertAccount(file, { id: "personal", provider: "gmail", user: "me2@example.com", password: "q" })).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(file, ".."))).toEqual(["accounts.json"]); // no temp file left
    expect(loadAccounts(file, () => {}).map(a => [a.id, a.user])).toEqual([["personal", "me2@example.com"], ["work", "me@example.com"]]);
    expect(() => upsertAccount(file, { id: "bad", provider: "imap", user: "u@example.com", password: "p" })).toThrow("missing host");
    expect(removeAccount(file, "work")).toBe(true);
    expect(removeAccount(file, "work")).toBe(false);
    expect(readAccountsRaw(file).map(a => a.id)).toEqual(["personal"]);
  });

  test("server guess from the address", () => {
    expect(guessServer("me@gmail.com")).toEqual({ provider: "gmail", host: "imap.gmail.com" });
    expect(guessServer("me@googlemail.com").provider).toBe("gmail");
    expect(guessServer("me@Example.com")).toEqual({ provider: "imap", host: "imap.example.com" });
  });

  test("where the file is: HUB_MAIL_ACCOUNTS, else ~/.config/argos/mail/accounts.json", () => {
    expect(accountsFilePath({ HUB_MAIL_ACCOUNTS: "/x/a.json", HOME: "/home/u" })).toBe("/x/a.json");
    expect(accountsFilePath({ HOME: "/home/u" })).toBe("/home/u/.config/argos/mail/accounts.json");
    expect(accountsFilePath({ HOME: "/home/u", XDG_CONFIG_HOME: "/cfg" })).toBe("/cfg/argos/mail/accounts.json");
  });
});

describe("draft builder", () => {
  test("From is always the account; no header injection through any field", () => {
    const { raw } = buildDraft({ address: "sam@example.com" }, {
      to: [{ name: "Evil\r\nBcc: victim@example.com", address: "hale@school.example" }],
      subject: "Hi\r\nBcc: victim@example.com",
      text: "body",
    });
    const head = raw.toString().split("\r\n\r\n")[0]!;
    expect(head.split("\r\n").filter(l => /^bcc:/i.test(l))).toEqual([]);
    expect(head).toContain("From: <sam@example.com>");
  });

  test("checks addresses, Message-IDs and sizes", () => {
    const ok = { to: [{ address: "a@b.example" }], subject: "s", text: "t" };
    expect(() => checkDraft(ok)).not.toThrow();
    expect(() => checkDraft({ ...ok, to: [{ address: "a@b.example>\r\nBcc: x@y.example" }] })).not.toThrow(); // caught when built
    expect(() => buildDraft({ address: "n@e.example" }, { ...ok, to: [{ address: "not an address" }] })).toThrow("bad_address");
    expect(() => checkDraft({ ...ok, inReplyTo: "no-brackets" })).toThrow("bad_in_reply_to");
    expect(() => checkDraft({ ...ok, text: "x".repeat(200_001) })).toThrow("bad_text");
    expect(() => checkDraft({ ...ok, to: Array(51).fill({ address: "a@b.example" }) })).toThrow("bad_to");
  });

  test("encodes non-ASCII subjects (RFC 2047) and keeps ASCII as is", () => {
    expect(encodeHeaderText("Plain subject")).toBe("Plain subject");
    const enc = encodeHeaderText("Re: “essay” ✓ — Friday works for the extension, thank you so much");
    expect(enc).toMatch(/^=\?UTF-8\?B\?/);
    const decoded = enc.split("\r\n ").map(w => Buffer.from(w.slice(10, -2), "base64").toString()).join("");
    expect(decoded).toBe("Re: “essay” ✓ — Friday works for the extension, thank you so much");
    for (const w of enc.split("\r\n ")) expect(w.length).toBeLessThanOrEqual(75);
  });
});
