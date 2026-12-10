// `bun run doctor`: what this box has set up, one line per part. Reads the same hub.env the service
// does ($XDG_CONFIG_HOME/argos/hub.env); its values win over the shell's. Prints no keys or secrets:
// only whether each is set and whether each service answers (2-second timeouts).

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.env.HOME || homedir();
const configDir = join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "argos");
const envFile = process.env.HUB_ENV_FILE || join(configDir, "hub.env");

/** systemd EnvironmentFile lines: KEY=value, optional quotes, # comments. */
function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m || line.startsWith("#")) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

const ok = (s: string) => `  ok    ${s}`;
const off = (s: string) => `  off   ${s}`;
const bad = (s: string) => `  FIX   ${s}`;
const lines: string[] = [];
let problems = 0;
const fix = (s: string) => { problems++; lines.push(bad(s)); };

// ---- settings file
if (existsSync(envFile)) {
  const mode = statSync(envFile).mode & 0o777;
  Object.assign(process.env, parseEnv(readFileSync(envFile, "utf8")));
  lines.push(ok(`settings: ${envFile}`));
  if (mode & 0o077) fix(`settings file is readable by others (mode ${mode.toString(8)}): chmod 600 ${envFile}`);
} else {
  fix(`no settings file at ${envFile}: run ./install.sh (or copy .env.example there)`);
}

// Imported after the settings are in process.env, since some modules read it when loaded.
const { loadConfig } = await import("../src/config");
const { localAi } = await import("../src/localai");
const { findClaude } = await import("../src/claude/run");
const { createVoice } = await import("../src/voice/index");
const { health } = await import("../src/voice/services");

// ---- core
try {
  const c = loadConfig();
  if (!c.origin) fix("HUB_ORIGIN isn't set: the address your devices use, e.g. https://box.tailnet.ts.net");
  else if (/example\.(com|org|net)$/i.test(new URL(c.origin).hostname)) fix(`HUB_ORIGIN is still the example (${c.origin})`);
  else lines.push(ok(`origin: ${c.origin}`));
  lines.push(ok(`listens on: http://127.0.0.1:${c.port} (box name "${c.boxName}")`));
  lines.push(existsSync(join(c.configDir, "vapid.json")) ? ok("push keys: created") : off("push keys: created on first start"));
  lines.push(ok(`data: ${c.dataDir}${existsSync(c.dataDir) ? "" : " (created on first start)"}`));
} catch (e) {
  fix(`settings: ${(e as Error).message}`);
}
lines.push(process.env.HUB_OWNER_NAME?.trim() ? ok(`owner: ${process.env.HUB_OWNER_NAME.trim()}`) : off("owner: HUB_OWNER_NAME not set (you can also set it in the app's Settings)"));

// ---- Claude Code
const claude = findClaude();
lines.push(claude ? ok(`Claude Code: ${claude} (sector leads, Builder)`) : off("Claude Code: not found (HUB_CLAUDE_BIN, or `claude` on PATH); the leads and Builder agents won't run"));

// ---- AI services
const ai = localAi();
const keyNote = (id: "llm" | "stt" | "tts" | "narrator") => {
  const k = ai.keys[id];
  if (!k) return "no key";
  if ("value" in k) return "key set";
  try { readFileSync(k.file); return "key from file"; } catch { return `key file not readable: ${k.file}`; }
};
const svc = createVoice({ log: () => {} }).services;
const up = await health(svc);
const narratorUp = ai.narratorUrl ? (await health({ ...svc, ttsUrl: null })).tts : false;
const service = (name: string, url: string | null, alive: boolean, id: "llm" | "stt" | "tts" | "narrator", extra = "") => {
  if (!url) return lines.push(off(`${name}: not set`));
  const what = `${name}: ${url}${extra} (${keyNote(id)})`;
  if (alive) lines.push(ok(`${what}, answering`));
  else fix(`${what}, not answering`);
};
service("LLM", ai.llmUrl, up.llm, "llm", ` model ${ai.llmModel}`);
service("speech to text", ai.sttUrl, up.stt, "stt", ai.sttModel ? ` model ${ai.sttModel}` : "");
service("text to speech", ai.ttsUrl, ai.narratorUrl ? (await health({ ...svc, narratorUrl: null })).tts : up.tts, "tts", ai.ttsVoice ? ` voice ${ai.ttsVoice}` : "");
if (ai.narratorUrl) service("narrator", ai.narratorUrl, narratorUp, "narrator");
lines.push(ai.voice ? ok("voice: on (speech to text, LLM and text to speech are set)") : off("voice: needs HUB_STT_URL, HUB_LLM_URL and HUB_TTS_URL"));

// ---- mail
lines.push(process.env.HUB_MAIL === "on" ? ok("mail: on (see docs/mail.md)") : off("mail: HUB_MAIL is not on"));

console.log("Argos doctor\n");
console.log(lines.join("\n"));
console.log(problems ? `\n${problems} thing${problems === 1 ? "" : "s"} to fix.` : "\nNothing to fix.");
process.exit(problems ? 1 : 0);
