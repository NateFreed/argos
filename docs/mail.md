# Mail

Mail is optional and off by default. When it's on, Argos watches your IMAP accounts, sorts new
mail with a local model, notifies you about priority mail, and can save reply drafts to your
Drafts folder. It never sends mail, and it never changes anything in your mailboxes:

- mailboxes are opened read-only (IMAP `EXAMINE`), and messages are fetched with `BODY.PEEK`, so
  nothing is marked read;
- every IMAP command passes a firewall (`src/mail/service/guard.ts`) that only lets read-only
  commands through, plus `APPEND` to the Drafts folder with the `\Draft` flag;
- there is no code to send mail (no SMTP at all).

## Turning it on

Argos supports two kinds of account: **Gmail** (including Google Workspace) and **any IMAP
server** (Fastmail, iCloud, Outlook.com, your own server...). Add as many as you like.

1. Add an account (no sudo; it asks a few questions, tests the login, and writes
   `~/.config/argos/mail/accounts.json` with mode 0600):

   ```sh
   bun scripts/mail-add-account.ts            # or: bun scripts/mail-add-account.ts personal
   bun scripts/mail-add-account.ts --list
   bun scripts/mail-add-account.ts --remove personal
   ```

2. Set `HUB_MAIL=on` in `~/.config/argos/hub.env` and restart Argos.

Settings → Accounts shows each account's state, or why mail isn't running.
`bun src/mail/service/check.ts [id]` tests the logins again at any time (one line per account,
never a password).

### Gmail

Gmail needs an *app password*: a 16-letter password just for Argos, which you can revoke at any
time without changing your Google password. Google only offers app passwords on accounts with
2-Step Verification.

1. Turn on 2-Step Verification: <https://myaccount.google.com/signinoptions/two-step-verification>.
2. Make an app password: <https://myaccount.google.com/apppasswords>. Name it "Argos" and copy
   the 16 letters (the spaces don't matter).
3. Run `bun scripts/mail-add-account.ts`, answer `gmail`, and paste the app password when asked.

Argos connects to `imap.gmail.com:993` (TLS), watches the inbox and the Sent folder, and saves
drafts to `[Gmail]/Drafts`. IMAP is always on for personal Gmail accounts; on a Google Workspace
account the administrator may have to allow IMAP and app passwords. If the login is refused,
check that you used the app password, not your Google password.

### Other IMAP servers

You need the IMAP server name (usually `imap.<your domain>`; your provider's help pages list it),
the port (993 for TLS; Argos doesn't do unencrypted IMAP) and a password. Use an app password if
your provider has them (Fastmail, iCloud, Yahoo and Outlook.com do).

### The accounts file

`mail-add-account.ts` writes it for you; you can also edit it by hand:

```json
[
  { "id": "personal", "provider": "gmail", "user": "me@example.com", "password": "abcd efgh ijkl mnop" },
  { "id": "work", "provider": "imap", "host": "imap.example.com", "port": 993,
    "user": "me@example.com", "password": "app-password", "address": "me@example.com" }
]
```

```sh
chmod 600 ~/.config/argos/mail/accounts.json
```

Argos refuses to start the watcher if the file can be read by group or others, or belongs to
another user. `id` is lowercase letters, digits and dashes. Optional fields per account: `label`
(shown in the app), `name` (your name on drafts), `address` (the From address on drafts; default
the login), `mailboxes` (default `["INBOX"]`), `drafts` and `sent` (folder names, found by their
special-use flags when not set; `"sent": "none"` turns off reply tracking). For `gmail`, host and
port are fixed.

## Settings (hub.env)

| Variable | Default | |
|---|---|---|
| `HUB_MAIL` | `off` | `on` turns mail on |
| `HUB_MAIL_ACCOUNTS` | `~/.config/argos/mail/accounts.json` | the accounts file (also used by `mail-add-account.ts`) |
| `HUB_MAIL_SOCKET` | unset | connect to a watcher run elsewhere (advanced, below) |
| `HUB_MAIL_SCHOOL_DOMAINS` | none | comma-separated domains of your school or workplace: mail from them that asks for something by a date is always priority |
| `HUB_TRIAGE_URL` | `HUB_LLM_URL` | OpenAI-compatible chat completions URL (or its `/v1` base) of the model that sorts mail |
| `HUB_TRIAGE_MODEL` | `HUB_LLM_MODEL` | model name to send, if the server needs one |
| `HUB_TRIAGE_KEY_FILE` | `HUB_LLM_KEY_FILE` | file holding the API key, if the server needs one |

With no model configured, mail is still listed, just not sorted. The owner's "about" text from
setup is given to the model as background (it helps it tell what matters to you).

## How it runs

The watcher is its own process, `bun src/mail/service/main.ts` (`argos-mail`). Argos starts it as
a child, as your user, and restarts it if it exits. They talk over a Unix socket at
`$XDG_RUNTIME_DIR/argos/mail.sock` (or `~/.local/share/argos/mail.sock`), mode 0600 in a 0700
directory. The watcher holds the passwords and talks IMAP; the hub only ever sees account ids,
labels and addresses, and parses the messages itself.

## Advanced: the watcher as its own user

In the default setup anything running as your user (Argos, and any agent it runs) could read
`accounts.json`. If you'd rather it couldn't, run the watcher as a separate system user and let
Argos only talk to its socket:

1. Create a system user and a group for the socket, e.g. `argos-mail`, and add your own user to
   the group (log out and in again, or restart your user services, for it to take effect).
2. Install a copy of the code the watcher runs somewhere your user can't write, e.g.
   `/opt/argos-mail` owned by root, with its one dependency (`imapflow`) installed from the
   lockfile.
3. Put the accounts file where only that user can read it, e.g.
   `/etc/argos-mail/accounts.json`, owner `argos-mail`, mode 0600.
4. A system unit along these lines:

   ```ini
   [Unit]
   Description=argos-mail: read-only mail watcher and draft saver
   Wants=network-online.target
   After=network-online.target

   [Service]
   User=argos-mail
   Group=argos-mail
   ExecStart=/usr/bin/bun /opt/argos-mail/src/mail/service/main.ts
   Environment=HUB_MAIL_ACCOUNTS=/etc/argos-mail/accounts.json
   Environment=HUB_MAIL_SOCKET=/run/argos-mail/mail.sock
   Environment=HUB_MAIL_SOCKET_MODE=660
   RuntimeDirectory=argos-mail
   RuntimeDirectoryMode=0750
   UMask=0007
   Restart=always
   RestartSec=10
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   PrivateTmp=yes
   PrivateDevices=yes
   RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
   SystemCallFilter=@system-service

   [Install]
   WantedBy=multi-user.target
   ```

5. In `hub.env`: `HUB_MAIL=on` and `HUB_MAIL_SOCKET=/run/argos-mail/mail.sock`. With
   `HUB_MAIL_SOCKET` set, Argos starts no watcher of its own; it only connects.
