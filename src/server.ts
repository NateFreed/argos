// The hub: serves the app and sends Web Push. Listens on 127.0.0.1 only; `tailscale serve` (or
// another HTTPS reverse proxy) puts it on HUB_ORIGIN for the owner's devices. Optional parts
// (local voice and LLM, mail, Claude Code) are off until their settings are filled in.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app";
import { extractFromEmail, registerCalendar } from "./calendar/index";
import { loadConfig, loadOrCreateVapidKeys } from "./config";
import { registerCore } from "./core/index";
import { openDb, Subscriptions } from "./db";
import { registerBuilder } from "./builder/index";
import { sendVoiceRequest } from "./builder/requests";
import { parseThread } from "./builder/store";
import { notifyDevice } from "./notify";
import { DROP_MAX_REQUEST, guardBodies, registerDrop } from "./drop/index";
import { describeFeatures, features, registerFeatures } from "./features";
import { localAi } from "./localai";
import { connectCalendar, registerMail } from "./mail/index";
import { loadVapid } from "./push/vapid";
import { registerStudy } from "./study/index";
import { LEADS, type LeadId } from "./sectors/defs";
import { registerSectors, type Sectors } from "./sectors/index";
import { registerVoice } from "./voice/index";

const config = loadConfig();
// HUB_BACKGROUND=off: a dev copy for builders. Routes work, but nothing runs on its own:
// no mail socket, no triage, no calendar jobs. Use it with a temp XDG_DATA_HOME,
// XDG_CONFIG_HOME and HUB_PORT so it never touches the live hub's data, mail or pushes.
const background = process.env.HUB_BACKGROUND !== "off";
mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
const db = openDb(join(config.dataDir, "hub.db"));
const vapid = await loadVapid(await loadOrCreateVapidKeys(config.configDir), config.vapidSubject);

const app = createApp({
  store: new Subscriptions(db),
  vapid,
  fetcher: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
  publicDir: join(import.meta.dir, "..", "public"),
  boxName: config.boxName,
});
registerCore(app, db, { jobs: background }); // events, tasks, threads, board, tiles, search, briefs, stats, settings
// note_request: kept in voice_requests, sent to this app's own Builder project (board). ask_claude from a
// lead's voice agent runs that lead with its tools (sectors is set below, before any request can arrive).
let sectors: Sectors | null = null;
const ai = localAi();
registerVoice(app, {
  db, sendRequest: sendVoiceRequest,
  // With HUB_NARRATOR_URL set, the narrator voice speaks and HUB_TTS_VOICE covers for it; otherwise
  // HUB_TTS_VOICE (Kokoro's bm_george when blank).
  ...(ai.narratorUrl ? { voice: "narrator" } : {}),
  leadSectors: LEADS,
  leadClaude: (sector, q, signal) => sectors && (LEADS as readonly string[]).includes(sector) ? sectors.leads.askByVoice(sector as LeadId, q, signal) : null,
  // A Builder project's threads are Claude: voice there talks to that thread's Claude, never the local
  // model. When its Claude can't answer, the owner hears why; the local model never steps in.
  agentClaude: (thread, text, signal) => {
    const t = parseThread(thread);
    if (!t) return null;
    if (!builder) return Promise.resolve({ ok: false, reason: "blocked", error: "The Builder isn't running right now. Try again in a minute." });
    if (!builder.store.agent(t.project, t.agent)) return Promise.resolve({ ok: false, reason: "blocked", error: "That thread isn't open in this project." });
    return builder.runtime.askByVoice(t.project, t.agent, text, signal);
  },
  claudeThread: thread => parseThread(thread) !== null,
});
registerCalendar(app, db, { jobs: background });
registerStudy(app, db, { jobs: background }); // /api/study/*: courses, the planner (study blocks and errands), pace, Quiz me
// Mail (HUB_MAIL=on, off by default): a read-only IMAP watcher as a child process, drafts only, never sends.
registerMail(app, db, { dataDir: config.dataDir, ...(background ? {} : { connect: false, triage: false }) });
let builder: ReturnType<typeof registerBuilder> | null = null;
registerDrop(app, db, { projectDir: id => builder?.projectDir(id) ?? null, notifyDevice }); // Taildrop-style file sending; uploads stream to the Drop folder (HUB_DROP_DIR)
// New mail feeds the calendar: invites and dates found in email.
connectCalendar({ extractFromEmail });
// The sector leads (Secretary, Study): Claude Code woken by the owner's messages and a 30-minute sweep; owns the core's wake hook.
sectors = await registerSectors(app, db, { dataDir: config.dataDir, port: config.port, jobs: background, boxName: config.boxName });

builder = registerBuilder(app, db, {}); // Builder: projects, coordinators and helper agents (routes /api/builder/*)
registerFeatures(app); // GET /api/features: what this box has set up, for the app

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  // Drop uploads (2 GB, streamed to disk) need a big global limit; guardBodies puts the old one back for every
  // other route: over 2 MB (the voice WAV) is refused by Content-Length, and a body with no length is refused.
  maxRequestBodySize: DROP_MAX_REQUEST,
  idleTimeout: 30, // seconds; a voice request can wait several seconds on the local models
  fetch: guardBodies(req => app.handle(req)),
  error(e) {
    console.error("request failed:", e);
    return new Response("Internal error", { status: 500 });
  },
});

if (!background) console.log("HUB_BACKGROUND=off: dev copy, no watchers or jobs");
const on = features();
console.log(`features: ${describeFeatures(on)}`);
if (!on.claude) console.warn("Claude Code not found (HUB_CLAUDE_BIN, or `claude` on PATH): the sector leads and Builder agents won't run. Install it, sign in once with `claude`, then restart the hub.");
console.log(`hub ${app.version} listening on http://${server.hostname}:${server.port} (box "${config.boxName}"${config.origin ? `, served at ${config.origin}` : ""})`);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.stop();
    db.close();
    process.exit(0);
  });
}
