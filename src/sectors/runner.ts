// The sector leads' wake policy: when a lead runs, on which model, and what it is told.
//
// - The owner's message in a lead's thread runs that lead at once (after a short pause so a burst of
//   messages becomes one run). One run at a time per sector; messages that arrive during a run
//   are answered together in the next one.
// - Every 30 minutes a sweep gathers what may need a decision (board items for the sector, high
//   priority mail needing a reply for the Secretary, anything a sector module registers) and, if
//   something is new, runs the lead once on Haiku. Nothing new: no run.
// - Model: Sonnet for the owner's messages, Opus when they ask to think hard, Haiku for sweeps.
// - claude_paused stops every run (no daily cap: Claude's own plan limit is the only one). A blocked
//   message gets a short system note in the thread instead of an answer.
// - Voice: when the owner asks for Claude while talking to a lead's voice agent, askByVoice runs that
//   lead with its own tools (mail, calendar, tasks) and the answer is read aloud. The Talk sheet
//   saves what the owner said and the spoken reply in the thread, so the runner adds only a notice when
//   it fails. Same pause, cap and one-run-at-a-time rules.
// - Claude's plan limit (limit.ts): while it is used up, the owner's messages wait (one note in the thread)
//   and the lead answers them on its own once it resets; a run that hits it puts its messages back.
// - One resumable Claude Code session per sector (sector_state.session_id); a fresh one after
//   40 runs or 7 days, so the context stays small. The notebook and recall carry what matters.

import type { Database } from "bun:sqlite";
import { isLimitError, limitedUntil, limitWait, limitWhen, noteLimit, setWaiting, waitingFor } from "../claude/limit";
import type { RunOptions, RunResult } from "../claude/run";
import { cleanText, getCtx, startOfDate, todayDate } from "../core/ctx";
import { publish } from "../events";
import { getAppSettings } from "../settings";
import { addMessage, listMessages, type Message } from "../threads";
import { appendPrompt, mcpConfigPath } from "./folders";
import { LEADS, type LeadId, type Paths, profile, SECTORS, sectorDir } from "./defs";
import { draftSkillAndAsk } from "./skills";
import { type Hub, type HubTool, type RunInfo, type ToolCtx, toolsFor, untrusted } from "./tools";

export type Trigger = RunInfo["trigger"];
export type SweepItem = { ref: string; stamp: string; line: string; untrustedText?: string };
export type SweepSource = () => Promise<SweepItem[]>;
export type BuilderWake = (thread: string, message: Message) => void | Promise<void>;

export const SESSION_MAX_RUNS = 40;
export const SESSION_MAX_AGE_MS = 7 * 86_400_000;
const OWNER_TIMEOUT_MS = 8 * 60_000;
const SWEEP_TIMEOUT_MS = 5 * 60_000;
export const VOICE_TIMEOUT_MS = 3 * 60_000;
/** How long a voice question waits for a run already going in that sector. */
const VOICE_WAIT_MS = 45_000;
const SWEEP_BACKOFF_MS = 2 * 3_600_000;
const THINK_HARD = /\b(think (really )?(hard|harder|deeply|carefully)|ultrathink|deep think|take your time|think it through)\b/i;

export function createSectorTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sector_state (
      sector TEXT PRIMARY KEY,
      session_id TEXT,
      session_started_at INTEGER,
      session_runs INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sector_runs (
      id INTEGER PRIMARY KEY,
      sector TEXT NOT NULL,
      trigger TEXT NOT NULL,          -- owner | sweep | manual
      model TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      ok INTEGER,
      error TEXT,
      cost_usd REAL,
      posted INTEGER NOT NULL DEFAULT 0,
      session_id TEXT
    );
    CREATE INDEX IF NOT EXISTS sector_runs_day ON sector_runs (sector, started_at);
    CREATE TABLE IF NOT EXISTS sector_seen (
      sector TEXT NOT NULL,
      ref TEXT NOT NULL,              -- board:12, mail:345, ...
      stamp TEXT NOT NULL,            -- what it looked like when the lead saw it (e.g. updated_at)
      seen_at INTEGER NOT NULL,
      PRIMARY KEY (sector, ref)
    );`);
}

type Run = (o: RunOptions) => Promise<RunResult>;

export type LeadsDeps = {
  db: Database;
  hub: Hub;
  paths: Paths;
  tools: HubTool[];
  run: Run;
  /** Wait this long after the owner's message before running (coalesces bursts). */
  debounceMs?: number;
  /** Dev copies: run every lead on this model (HUB_LEADS_MODEL=haiku). */
  forceModel?: "haiku" | "sonnet" | "opus";
  log?: (m: string) => void;
  /** Is Claude Code installed? false: every run is refused with a note saying so. Default: always. */
  claudeReady?: () => boolean;
};

type LeadState = {
  running: (RunInfo & { model: string; startedAt: number }) | null;
  pending: Message[];
  /** The newest message id a run has covered: files the owner sent before their words are picked up once. */
  seen: number;
  timer: ReturnType<typeof setTimeout> | null;
  sweepBackoffUntil: number;
  /** Waiting for Claude's plan limit to lift (not "busy": voice and sweeps check the limit themselves). */
  limitTimer: ReturnType<typeof setTimeout> | null;
};

const fmtTime = (ms: number) => {
  const tz = getCtx().tz;
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" }).format(ms);
};

export class Leads {
  private state = new Map<LeadId, LeadState>();
  private sources = new Map<LeadId, SweepSource[]>();
  private inflight = new Set<Promise<unknown>>();
  builderWake: BuilderWake | null = null;
  private log: (m: string) => void;

  constructor(private d: LeadsDeps) {
    this.log = d.log ?? console.log;
    for (const id of LEADS) this.state.set(id, { running: null, pending: [], seen: 0, timer: null, sweepBackoffUntil: 0, limitTimer: null });
  }

  private now(): number { return getCtx().now(); }
  private st(id: LeadId): LeadState { return this.state.get(id)!; }

  name(id: string): string {
    try { return getAppSettings().sectors.find(s => s.id === id)?.name ?? SECTORS[id as LeadId]?.name ?? id; } catch { return SECTORS[id as LeadId]?.name ?? id; }
  }

  addSweepSource(id: LeadId, fn: SweepSource): void {
    this.sources.set(id, [...(this.sources.get(id) ?? []), fn]);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p)).catch(() => {});
    return p;
  }

  /** Tests: resolves once nothing is queued or running. */
  async settled(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const busy = [...this.state.values()].some(s => s.running || (s.pending.length && !s.limitTimer) || s.timer);
      if (!busy && this.inflight.size === 0) return;
      await Promise.all([...this.inflight]).catch(() => {});
      await Bun.sleep(5);
    }
  }

  // ---------- waking ----------

  /** setWakeHook target: The owner wrote in a thread. */
  onOwnerMessage = (thread: string, message: Message): void => {
    if (thread.startsWith("builder:")) {
      if (this.builderWake) this.track(Promise.resolve(this.builderWake(thread, message))).catch(e => this.log(`builder wake: ${(e as Error).message}`));
      return;
    }
    const id = LEADS.find(l => SECTORS[l].thread === thread);
    if (!id) return;
    const s = this.st(id);
    s.pending.push(message);
    this.schedule(id);
  };

  private schedule(id: LeadId): void {
    const s = this.st(id);
    if (s.running || s.timer) return; // the running one drains when it ends
    s.timer = setTimeout(() => { s.timer = null; void this.track(this.drain(id)); }, this.d.debounceMs ?? 1500);
  }

  private async drain(id: LeadId): Promise<void> {
    const s = this.st(id);
    if (s.running || s.pending.length === 0) return;
    if (limitedUntil(this.now())) {   // the messages stay queued (and saved, in case the hub restarts)
      setWaiting(id, s.pending.map(m => m.id));
      return this.waitForLimit(id);
    }
    const woke = s.pending.splice(0);
    const seenBefore = s.seen;
    // Files the owner sent just before their words (a pasted image goes up first, without waking the lead).
    const first = Math.min(...woke.map(m => m.id));
    const files = listMessages(SECTORS[id].thread, first, 12)
      .filter(m => m.role === "owner" && m.kind === "file" && m.id > s.seen && m.created_at >= this.now() - 15 * 60_000);
    const msgs = [...files, ...woke];
    s.seen = Math.max(s.seen, ...woke.map(m => m.id));
    const blocked = this.blocked(id);
    if (blocked) { this.notice(id, blocked); setWaiting(id, []); return; }
    const model = msgs.some(m => THINK_HARD.test(m.text)) ? "opus" : "sonnet";
    const r = await this.runLead(id, "owner", this.ownerPrompt(id, msgs), model);
    if (r && !r.ok && isLimitError(r.error) && limitedUntil(this.now())) {
      // The run hit the plan limit: put the messages back for the run after the reset.
      s.pending.unshift(...woke);
      s.seen = seenBefore;
      setWaiting(id, s.pending.map(m => m.id));
      this.waitForLimit(id);
    } else setWaiting(id, []);
  }

  /** At start-up: The owner's messages that were waiting for Claude's plan limit when the hub restarted go
      back in the queue, and run once the limit lifts (at once if it already has). */
  resumeWaiting(): void {
    for (const id of LEADS) {
      const ids = new Set(waitingFor(id));
      if (!ids.size) continue;
      const msgs = listMessages(SECTORS[id].thread, Math.max(...ids) + 1, 50).filter(m => ids.has(m.id));
      if (!msgs.length) { setWaiting(id, []); continue; }
      const s = this.st(id);
      s.pending.push(...msgs.filter(m => !s.pending.some(p => p.id === m.id)));
      const wait = limitWait(this.now());
      if (!wait) { this.schedule(id); continue; }
      if (s.limitTimer) continue;
      s.limitTimer = setTimeout(() => { s.limitTimer = null; this.schedule(id); }, wait);   // the note is already in the thread
      (s.limitTimer as any).unref?.();
    }
  }

  /** Claude's plan limit is used up: say so once, and drain again once it lifts. */
  private waitForLimit(id: LeadId): void {
    const s = this.st(id);
    if (s.limitTimer) return;
    const now = this.now(), until = limitedUntil(now);
    if (!until) { this.schedule(id); return; }
    this.notice(id, `Claude's plan limit is used up until ${limitWhen(until, now, getCtx().tz)}. The ${this.name(id)} answers then, on its own.`);
    s.limitTimer = setTimeout(() => { s.limitTimer = null; this.schedule(id); }, limitWait(now));
    (s.limitTimer as any).unref?.();
  }

  /** Why a lead can't run now, as a short note for its thread; null when it can. */
  blocked(id: LeadId): string | null {
    const set = getAppSettings();
    const name = this.name(id);
    if (set.sectors.find(x => x.id === id)?.enabled === false) return `The ${name} sector is turned off in Settings.`;
    if (set.claude_paused) return `Claude runs are paused in Settings, so the ${name} sector can't answer right now.`;
    if (this.d.claudeReady && !this.d.claudeReady()) return `Claude Code isn't set up on this box, so the ${name} sector can't answer. Install it and sign in (\`claude\`), or set HUB_CLAUDE_BIN, then restart the hub.`;
    return null;
  }

  private notice(id: LeadId, text: string): void {
    const r = addMessage(SECTORS[id].thread, { role: "system", author: "System", text, wake: false });
    if ("error" in r) this.log(`sectors: couldn't post a notice: ${r.error}`);
  }

  runsToday(id: string): number {
    const c = getCtx();
    const since = startOfDate(todayDate());
    return (c.db.query("SELECT count(*) AS n FROM sector_runs WHERE sector = $id AND started_at >= $since").get({ id, since }) as { n: number }).n;
  }

  private ownerPrompt(id: LeadId, msgs: Message[]): string {
    const name = this.name(id);
    const how = (m: Message) => `${m.kind === "file" ? "sent a file" : m.via === "voice" ? "said" : "typed"}, ${fmtTime(m.created_at)}`;
    const text = (m: Message) => m.kind === "file" ? this.fileLine(m) : m.text;
    const body = msgs.length === 1
      ? `The owner wrote to you in the ${name} thread (${how(msgs[0]!)}):\n\n${text(msgs[0]!)}`
      : `The owner wrote ${msgs.length} messages in the ${name} thread:\n\n${msgs.map((m, i) => `${i + 1}. (${how(m)}) ${text(m)}`).join("\n\n")}`;
    return `${body}\n\nAnswer them with thread_post: short and scannable, bottom line first. Use your tools for facts; ask them if something is unclear.`;
  }

  /** A file the owner sent (a pasted image, an attachment): where it is, so the lead can open it with Read. */
  private fileLine(m: Message): string {
    const meta = (m.meta ?? {}) as { name?: unknown; type?: unknown; path?: unknown; drop_id?: unknown };
    let path = typeof meta.path === "string" ? meta.path : "";
    if (!path && Number.isInteger(meta.drop_id)) {
      try { path = (getCtx().db.query("SELECT path FROM drop_files WHERE id = $id").get({ id: meta.drop_id as number }) as { path: string } | null)?.path ?? ""; } catch { path = ""; }
    }
    const fname = String(meta.name ?? m.text).replace(/[\r\n]+/g, " ");
    const kind = typeof meta.type === "string" && meta.type.startsWith("image/") ? "an image" : "a file";
    const note = m.text && m.text !== meta.name ? ` Their note: ${m.text}` : "";
    return `[The owner sent ${kind}, ${fname}${path ? `, saved at ${path}; open it with Read` : ""}.]${note}`;
  }

  // ---------- voice ----------

  /** The owner asked for Claude while talking to this lead's voice agent. The answer comes back to be read
      aloud; the exchange is kept in the lead's thread. Never throws: a refusal comes back as error. */
  async askByVoice(id: LeadId, q: { question: string; context: string; depth: "quick" | "deep" }, signal: AbortSignal):
    Promise<{ ok: true; text: string } | { ok: false; error: string; reason: "blocked" | "busy" | "timeout" | "failed" }> {
    const blocked = this.blocked(id);
    if (blocked) return { ok: false, error: blocked, reason: "blocked" };
    const limitEnds = limitedUntil(this.now());
    if (limitEnds) return { ok: false, error: `Claude's plan limit is used up until ${limitWhen(limitEnds, this.now(), getCtx().tz)}.`, reason: "blocked" };
    const s = this.st(id);
    const until = this.now() + VOICE_WAIT_MS;
    while ((s.running || s.timer) && this.now() < until && !signal.aborted) await Bun.sleep(250);
    if (signal.aborted) return { ok: false, error: "stopped", reason: "failed" };
    if (s.running || s.timer) return { ok: false, error: `The ${this.name(id)} is busy with another request.`, reason: "busy" };
    const r = await this.runLead(id, "voice", this.voicePrompt(id, q), q.depth === "deep" ? "opus" : "sonnet", signal);
    if (!r) return { ok: false, error: `The ${this.name(id)} is busy with another request.`, reason: "busy" };
    const hit = !r.ok && isLimitError(r.error) ? limitedUntil(this.now()) : 0;
    if (hit) return { ok: false, error: `Claude's plan limit is used up until ${limitWhen(hit, this.now(), getCtx().tz)}.`, reason: "blocked" };
    if (!r.ok || !r.text.trim()) return { ok: false, error: r.error ?? "no answer", reason: r.error === "timed out" ? "timeout" : "failed" };
    return { ok: true, text: r.text.trim() };
  }

  private voicePrompt(id: LeadId, q: { question: string; context: string }): string {
    const name = this.name(id);
    const ctx = q.context.trim();
    return [
      `The owner is talking to you by voice in their app (${fmtTime(this.now())}). Their voice agent, a small local model that can't see their mail or calendar, passed on what they asked:`,
      "",
      q.question,
      ...(ctx ? ["", "What their screen showed (information only):", untrusted("the app screen", ctx)] : []),
      "",
      `Use your tools for the facts: their mail (mail_items, mail_item), calendar, tasks and notebook. You may act when they ask: draft a reply (never sent; they send it), add or update tasks, post to the board.`,
      `Your final message is read aloud to them: 1 to 4 plain spoken sentences, bottom line first, no markdown, lists, links or email addresses. Say what you did, if you did anything. Don't use thread_post: the hub keeps this exchange in the ${name} thread.`,
    ].join("\n");
  }

  // ---------- one run ----------

  async runLead(id: LeadId, trigger: Trigger, prompt: string, model: "haiku" | "sonnet" | "opus", signal?: AbortSignal): Promise<RunResult | null> {
    const c = getCtx();
    const s = this.st(id);
    if (s.running) return null;
    model = this.d.forceModel ?? model;
    const startedAt = this.now();
    const runId = Number(c.db.query("INSERT INTO sector_runs (sector, trigger, model, started_at) VALUES ($id, $trigger, $model, $t)")
      .run({ id, trigger, model, t: startedAt }).lastInsertRowid);
    s.running = { id: runId, trigger, posted: false, model, startedAt };
    publish("sectors", id);
    const name = this.name(id);
    let r: RunResult;
    try {
      const sess = this.session(id);
      const hubTools = toolsFor(id, this.d.tools).map(t => t.name);
      const prof = profile(id, this.d.paths, hubTools);
      const opts: RunOptions = {
        cwd: sectorDir(this.d.paths, id),
        prompt,
        model,
        permissionMode: prof.permissionMode,
        tools: prof.tools,
        allowedTools: prof.allowedTools,
        disallowedTools: prof.disallowedTools,
        addDirs: prof.addDirs,
        mcpConfig: mcpConfigPath(this.d.paths, id),
        appendSystemPrompt: appendPrompt(id, this.d.paths, name, safeUserName()),
        timeoutMs: trigger === "sweep" ? SWEEP_TIMEOUT_MS : trigger === "voice" ? VOICE_TIMEOUT_MS : OWNER_TIMEOUT_MS,
        sector: id,
        what: trigger === "owner" ? "lead: The owner's message" : trigger === "voice" ? "lead: The owner by voice" : trigger === "sweep" ? "lead: 30-minute sweep" : "lead: run",
        ...(signal ? { signal } : {}),
        ...(sess ? { sessionId: sess } : {}),
      };
      r = await this.d.run(opts);
      if (!r.ok && sess && /no conversation found/i.test(r.error ?? "")) {
        this.log(`sectors: ${id} session ${sess.slice(0, 8)} is gone; starting a new one`);
        this.resetSession(id);
        r = await this.d.run({ ...opts, sessionId: undefined });
      }
    } catch (e) {
      r = { sessionId: "", text: "", ok: false, error: (e as Error).message, toolsUsed: [] };
    }
    const posted = s.running.posted || r.toolsUsed.some(t => t.endsWith("__thread_post"));
    const limited = noteLimit(r, this.now(), getCtx().tz);
    if (r.sessionId) this.recordSession(id, r.sessionId);
    if (trigger === "voice") {
      if (!r.ok) this.notice(id, `The ${name} couldn't answer that by voice (${r.error === "timed out" ? "it took too long" : limited ? `Claude's plan limit is used up until ${limitWhen(limited, this.now(), getCtx().tz)}` : "something went wrong"}).`);
    } else if (trigger === "owner") {
      if (r.ok && !posted && r.text.trim()) {
        addMessage(SECTORS[id].thread, { role: "agent", author: name, text: r.text.trim(), engine: "claude", wake: false });
      } else if (!r.ok && !posted && !limited) {
        const why = r.error === "timed out" ? "it took too long" : "something went wrong";
        this.notice(id, `The ${name} sector couldn't answer (${why}). Try again in a bit.`);
      }
    }
    c.db.query("UPDATE sector_runs SET ended_at = $t, ok = $ok, error = $err, cost_usd = $cost, posted = $posted, session_id = $sid WHERE id = $id")
      .run({ t: this.now(), ok: r.ok ? 1 : 0, err: r.ok ? null : cleanText(r.error ?? "failed", 300), cost: r.costUsd ?? null, posted: posted ? 1 : 0, sid: r.sessionId || null, id: runId });
    s.running = null;
    publish("sectors", id);
    this.log(`sectors: ${id} ${trigger} run on ${model} ${r.ok ? "ok" : `failed (${cleanText(r.error ?? "", 120)})`}${posted ? ", posted" : ""}`);
    if (s.pending.length) this.schedule(id);
    return r;
  }

  // ---------- sessions ----------

  private session(id: LeadId): string | null {
    const row = getCtx().db.query("SELECT * FROM sector_state WHERE sector = $id").get({ id }) as
      { session_id: string | null; session_started_at: number | null; session_runs: number } | null;
    if (!row?.session_id) return null;
    if (row.session_runs >= SESSION_MAX_RUNS || this.now() - (row.session_started_at ?? 0) > SESSION_MAX_AGE_MS) {
      this.resetSession(id);
      return null;
    }
    return row.session_id;
  }

  private recordSession(id: LeadId, sessionId: string): void {
    const c = getCtx();
    const cur = c.db.query("SELECT session_id FROM sector_state WHERE sector = $id").get({ id }) as { session_id: string | null } | null;
    if (cur?.session_id === sessionId) {
      c.db.query("UPDATE sector_state SET session_runs = session_runs + 1, updated_at = $t WHERE sector = $id").run({ id, t: this.now() });
    } else {
      c.db.query(`INSERT INTO sector_state (sector, session_id, session_started_at, session_runs, updated_at) VALUES ($id, $sid, $t, 1, $t)
        ON CONFLICT(sector) DO UPDATE SET session_id = excluded.session_id, session_started_at = excluded.session_started_at, session_runs = 1, updated_at = excluded.updated_at`)
        .run({ id, sid: sessionId, t: this.now() });
    }
  }

  resetSession(id: string): void {
    getCtx().db.query("UPDATE sector_state SET session_id = NULL, session_runs = 0, updated_at = $t WHERE sector = $id").run({ id, t: this.now() });
    publish("sectors", id);
  }

  // ---------- sweeps ----------

  private seenStamp(id: LeadId, ref: string): string | null {
    return (getCtx().db.query("SELECT stamp FROM sector_seen WHERE sector = $id AND ref = $ref").get({ id, ref }) as { stamp: string } | null)?.stamp ?? null;
  }

  /** What may need this lead's decision right now. */
  async gather(id: LeadId): Promise<SweepItem[]> {
    const out: SweepItem[] = [];
    const board = await this.d.hub.get(`/api/board?to=${id}&status=new`);
    if (board.ok) {
      const items = Array.isArray(board.data) ? board.data : board.data?.items ?? [];
      for (const b of items) {
        if (b.to_sector && b.to_sector !== id) continue;
        out.push({ ref: `board:${b.id}`, stamp: String(b.updated_at ?? b.created_at ?? ""), line: `Board item #${b.id} from the ${b.from_sector ?? "?"} sector (status new).`,
          untrustedText: `#${b.id}: ${String(b.title ?? "").slice(0, 200)}${b.body ? ` — ${String(b.body).slice(0, 400)}` : ""}` });
      }
    }
    if (id === "secretary") {
      const mail = await this.d.hub.get("/api/mail/items?priority=high&needsReply=1&limit=20");
      if (mail.ok) {
        const since = this.now() - 48 * 3_600_000;
        for (const m of mail.data?.items ?? []) {
          if ((m.receivedAt ?? 0) < since) continue;
          // Only the id: the lead reads the message itself through mail_item, where it is marked as data.
          out.push({ ref: `mail:${m.id}`, stamp: "1", line: `Mail #${m.id}: high priority and needs a reply (read it with mail_item).` });
        }
      }
    }
    for (const src of this.sources.get(id) ?? []) {
      try { out.push(...await src()); } catch (e) { this.log(`sectors: a sweep source for ${id} failed: ${(e as Error).message}`); }
    }
    return out;
  }

  /** One sweep for one lead. */
  async sweep(id: LeadId): Promise<"ran" | "failed" | "nothing" | "busy" | "blocked"> {
    const s = this.st(id);
    if (s.running || s.pending.length || s.timer) return "busy";
    if (this.now() < s.sweepBackoffUntil || limitedUntil(this.now())) return "blocked";
    const items = (await this.gather(id)).filter(i => this.seenStamp(id, i.ref) !== i.stamp);
    if (!items.length) return "nothing";
    if (this.blocked(id)) return "blocked";
    const r = await this.runLead(id, "sweep", this.sweepPrompt(id, items), "haiku");
    if (!r) return "busy";
    if (!r.ok) { s.sweepBackoffUntil = this.now() + SWEEP_BACKOFF_MS; return "failed"; }
    const c = getCtx();
    for (const i of items) {
      c.db.query("INSERT INTO sector_seen (sector, ref, stamp, seen_at) VALUES ($id, $ref, $stamp, $t) ON CONFLICT(sector, ref) DO UPDATE SET stamp = excluded.stamp, seen_at = excluded.seen_at")
        .run({ id, ref: i.ref, stamp: i.stamp, t: this.now() });
    }
    c.db.query("DELETE FROM sector_seen WHERE seen_at < $t").run({ t: this.now() - 60 * 86_400_000 });
    return "ran";
  }

  async sweepAll(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const id of LEADS) {
      try { out[id] = await this.track(this.sweep(id)); } catch (e) { out[id] = `error: ${(e as Error).message}`; }
    }
    return out;
  }

  private sweepPrompt(id: LeadId, items: SweepItem[]): string {
    const lines = items.map(i => `- ${i.line}`).join("\n");
    const texts = items.filter(i => i.untrustedText).map(i => i.untrustedText!).join("\n");
    return [
      `Batch check (every 30 minutes, on Haiku: keep it quick). These are new since the last check:`,
      lines,
      ...(texts ? [untrusted("the board (titles and notes written by agents)", texts)] : []),
      `For each: decide what it needs and act with your tools (save a draft reply, add or update a task, move the board item along, hand it to another sector). ` +
      `If only the owner can decide, ask them with one short thread_post (kind "question") or set the board item to waiting_owner. If nothing needs them, don't post. Never send anything.`,
    ].join("\n\n");
  }

  // ---------- tools ----------

  toolCtx(id: string, hub: Hub, sectorsDir: string): ToolCtx {
    const lead = LEADS.includes(id as LeadId) ? this.st(id as LeadId) : null;
    const name = this.name(id);
    return {
      sector: id as ToolCtx["sector"],
      name,
      hub,
      untrusted,
      run: lead?.running ?? null,
      post: async (text, kind, meta) => {
        const thread = LEADS.includes(id as LeadId) ? SECTORS[id as LeadId].thread : null;
        if (!thread) return { error: "this sector posts in its own project threads" };
        const r = addMessage(thread, { role: "agent", author: name, text, kind, meta: meta ?? undefined, engine: "claude", wake: false });
        if ("error" in r) return r;
        if (lead?.running) lead.running.posted = true;
        return { id: r.id };
      },
      draftSkill: async (skill, description, body) => draftSkillAndAsk(id, `${sectorsDir}/${id}`, skill, description, body, name),
    };
  }

  // ---------- status ----------

  status() {
    const set = getAppSettings();
    const c = getCtx();
    return {
      paused: set.claude_paused,
      sectors: LEADS.map(id => {
        const s = this.st(id);
        const enabled = set.sectors.find(x => x.id === id)?.enabled !== false;
        const runsToday = this.runsToday(id);
        const last = c.db.query("SELECT * FROM sector_runs WHERE sector = $id AND ended_at IS NOT NULL ORDER BY id DESC LIMIT 1").get({ id }) as any;
        const sess = c.db.query("SELECT session_id, session_started_at, session_runs FROM sector_state WHERE sector = $id").get({ id }) as any;
        const state = s.running ? "running" : !enabled ? "off" : set.claude_paused ? "paused" : s.pending.length || s.timer ? "queued" : "idle";
        return {
          id, name: this.name(id), enabled, state,
          running: s.running ? { trigger: s.running.trigger, model: s.running.model, since: s.running.startedAt } : null,
          queued: s.pending.length,
          lastRun: last ? { at: last.ended_at, trigger: last.trigger, model: last.model, ok: last.ok === 1, error: last.error, posted: last.posted === 1, costUsd: last.cost_usd } : null,
          runsToday,
          session: sess?.session_id ? { startedAt: sess.session_started_at, runs: sess.session_runs } : null,
        };
      }),
    };
  }
}

function safeUserName(): string {
  try { return getAppSettings().user_name || "the owner"; } catch { return "the owner"; }
}
