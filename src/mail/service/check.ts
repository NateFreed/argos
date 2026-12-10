// Checks the accounts file: for each account (or just the one named), log in, find the folders,
// log out. Reads no message and changes nothing. Prints one line per account; never a password.
//
//   bun src/mail/service/check.ts [id]

import { accountsFilePath, loadAccounts } from "./creds";
import { checkImapLogin } from "./imap";

const only = process.argv[2];
let failed = false;
try {
  const accounts = loadAccounts(accountsFilePath(), m => { failed = true; console.log(m); });
  const todo = only ? accounts.filter(a => a.id === only) : accounts;
  if (!todo.length) { console.log(only ? `no account "${only}"` : "no accounts in the file"); process.exit(1); }
  for (const acct of todo) {
    try {
      console.log(`${acct.id}: ok: ${await checkImapLogin(acct)}`);
    } catch (e) {
      failed = true;
      const msg = (e as { responseText?: string }).responseText || (e as Error).message || String(e);
      console.log(`${acct.id}: failed: ${msg.replace(/\s+/g, " ").slice(0, 300)}`);
    }
  }
} catch (e) {
  console.log((e as Error).message);
  failed = true;
}
process.exit(failed ? 1 : 0);
