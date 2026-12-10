// The composite calendar (hub step 3). One calendar built from every source: the configured
// ICS feeds (class times, an events calendar, your own calendar; see feeds.ts), imported
// deadlines ($HUB_DEADLINES_SCRIPT, optional), calendar invites and dates found in email (as
// suggestions), study blocks and manual entries. Every event says where it came from.
//
// Events-calendar events and optional invites are choices: they show once the owner says they're
// going (per event, or for a whole series).
//
// Wiring (server.ts):  registerCalendar(app, db)
//   - creates the cal_* tables, serves /api/calendar*, /api/deadlines/*, /api/settings/calendar,
//     /api/jobs, /cal/<token>.ics
//   - registers the jobs (feeds every 15 min; imported deadlines daily at 5:30 am when a script
//     is set; reminders and sign-up questions every 5 min) and starts the job scheduler.
// The mail module calls, for each new message:
//   extractFromEmail(msg)                      invites and dates in it

import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { scheduler as hubScheduler, type Scheduler } from "../jobs/index";
import { publish } from "../events";
import { logEngine } from "../stats";
import { askAboutSignups } from "./answers";
import { extractEmail, type EmailMessage, type ExtractResult } from "./email";
import { FeedToken } from "./export";
import { loadFeeds, pollFeeds, runProcess, syncDeadlines, type FeedConfig, type Runner } from "./feeds";
import { createRoutes } from "./http";
import { localModel, type ChatJson } from "./llm";
import { hubNotifier, notifyInstalled, sendReminders, type Notifier } from "./reminders";
import { prefsSummary } from "./series";
import { CalStore } from "./store";
import { hubTimeZone } from "../hubtz";

export type { EmailMessage, ExtractResult } from "./email";

export type CalendarOptions = {
  /** Where the export token and feeds.json live. Default ~/.config/argos (as config.ts). */
  configDir?: string;
  tz?: string;
  /** The box's name, for "Collected on the box". Default $HUB_BOX_NAME or "Argos". */
  box?: string;
  /** https://<box>.<tailnet>.ts.net, for the export link. Default $HUB_ORIGIN. */
  origin?: string | null;
  now?: () => number;
  log?: (m: string) => void;
  /** The local model for dates in email; null turns that off. */
  chat?: ChatJson | null;
  notify?: Notifier;
  run?: Runner;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The feeds to poll. Default: read fresh each run from $HUB_CALENDAR_FEEDS or <configDir>/feeds.json. */
  feeds?: () => { feeds: FeedConfig[]; problems: string[] };
  /** An executable that prints deadlines as JSON (see feeds.ts). Default $HUB_DEADLINES_SCRIPT;
      unset or empty: no deadline import. */
  deadlinesScript?: string | null;
  /** Senders at these domains count as known (the school). Default $HUB_SCHOOL_DOMAINS, else
      the domains that book most events-calendar events. */
  schoolDomains?: string[];
  /** Register the jobs and start the scheduler. Default true. */
  jobs?: boolean;
  scheduler?: Scheduler;
};

export class Calendar {
  readonly store: CalStore;
  readonly token: FeedToken;
  private readonly fixedTz: string | null;
  get tz(): string { return this.fixedTz ?? hubTimeZone(); }
  readonly box: string;
  readonly origin: string | null;
  readonly now: () => number;
  readonly log: (m: string) => void;
  readonly scheduler: Scheduler;
  readonly route: (req: Request) => Promise<Response | null>;
  private chat: ChatJson | null;
  private notify: Notifier;
  private run: Runner;
  private fetcher: (url: string, init: RequestInit) => Promise<Response>;
  private readFeeds: () => { feeds: FeedConfig[]; problems: string[] };
  readonly deadlinesScript: string | null;
  private schoolDomainsOpt: string[] | null;

  constructor(db: Database, o: CalendarOptions = {}) {
    const env = process.env;
    const home = env.HOME || homedir();
    this.store = new CalStore(db);
    const configDir = o.configDir ?? join(env.XDG_CONFIG_HOME || join(home, ".config"), "argos");
    this.token = new FeedToken(configDir);
    this.fixedTz = o.tz ?? null;
    this.box = (o.box ?? env.HUB_BOX_NAME ?? "Argos").slice(0, 30);
    this.origin = o.origin !== undefined ? o.origin : env.HUB_ORIGIN?.replace(/\/+$/, "") || null;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (m => console.log(m));
    this.scheduler = o.scheduler ?? hubScheduler;
    this.chat = o.chat !== undefined ? o.chat : (() => { try { return localModel(); } catch { return null; } })(); // no model set up: no dates from mail
    this.notify = o.notify ?? hubNotifier(this.log);
    this.run = o.run ?? runProcess;
    this.fetcher = o.fetch ?? ((url, init) => fetch(url, init));
    this.readFeeds = o.feeds ?? (() => loadFeeds(process.env, configDir));
    this.deadlinesScript = (o.deadlinesScript !== undefined ? o.deadlinesScript : env.HUB_DEADLINES_SCRIPT?.trim()) || null;
    const fromEnv = env.HUB_SCHOOL_DOMAINS?.split(",").map(d => d.trim().toLowerCase()).filter(Boolean);
    this.schoolDomainsOpt = o.schoolDomains ?? (fromEnv?.length ? fromEnv : null);
    const route = createRoutes(this);
    this.route = async req => { const res = await route(req); if (res && req.method !== "GET" && res.ok) publish("calendar"); return res; };
  }

  /** The school's mail domains: as configured, else those that book 3+ events-calendar events. */
  schoolDomains(): string[] {
    if (this.schoolDomainsOpt) return this.schoolDomainsOpt;
    const n = new Map<string, number>();
    for (const r of this.store.bySource("feed-events")) {
      const d = r.organizer?.split("@")[1]?.toLowerCase();
      if (d) n.set(d, (n.get(d) ?? 0) + 1);
    }
    return [...n].filter(([, c]) => c >= 3).map(([d]) => d);
  }

  courseCodes(): string[] {
    return this.store.courseCodes();
  }

  /** The configured feeds by name and kind (never their links), and any problems with the config. */
  configuredFeeds(): { feeds: { name: string; kind: string }[]; problems: string[] } {
    try {
      const r = this.readFeeds();
      return { feeds: r.feeds.map(f => ({ name: f.name, kind: f.kind })), problems: r.problems };
    } catch (e) {
      return { feeds: [], problems: [`couldn't read the feed list (${(e as Error).name})`] };
    }
  }

  pollFeeds(signal?: AbortSignal) {
    return this.pollFeedsRaw(signal).then(r => { if (r.some(f => f.added || f.updated || f.removed)) publish("calendar"); return r; });
  }

  private pollFeedsRaw(signal?: AbortSignal) {
    return pollFeeds(this.store, {
      readFeeds: this.readFeeds,
      fetch: this.fetcher, now: this.now, log: m => this.log(`calendar: ${m}`), box: this.box, tz: this.tz, signal,
    });
  }

  /** Runs the deadline script, if one is set. */
  async syncDeadlines(signal?: AbortSignal) {
    if (!this.deadlinesScript) throw new Error("no deadline script is set (HUB_DEADLINES_SCRIPT)");
    const r = await syncDeadlines(this.store, { run: this.run, script: this.deadlinesScript, now: this.now, log: m => this.log(`calendar: ${m}`), box: this.box, tz: this.tz, signal });
    if (r.added || r.updated || r.removed) publish("calendar");
    return r;
  }

  sendReminders() {
    return sendReminders(this.store, { notify: this.notify, now: this.now, tz: this.tz, log: this.log, canNotify: notifyInstalled, evening: this.store.settings().eveningReminder });
  }

  askAboutSignups() {
    return askAboutSignups(this.store, { notify: this.notify, now: this.now(), tz: this.tz, log: this.log });
  }

  extract(msg: EmailMessage): Promise<ExtractResult> {
    return this.extractRaw(msg).then(r => {
      if (r.invites || r.cancelled || r.suggested) publish("calendar");
      return r;
    });
  }

  private extractRaw(msg: EmailMessage): Promise<ExtractResult> {
    return extractEmail(this.store, msg, {
      chat: this.chat && (async req => { const out = await this.chat!(req); logEngine("secretary", "nuc", "calendar extraction"); return out; }),
      now: this.now, box: this.box, tz: this.tz, log: this.log,
      notify: this.notify, schoolDomains: this.schoolDomains(), courseCodes: this.courseCodes(),
    });
  }

  /** Stops timers this object started (tests). Nothing at the moment. */
  stop(): void {}

  registerJobs(): void {
    const s = this.scheduler;
    if (!s.has("calendar.feeds")) s.register({
      name: "calendar.feeds", every: "15m", engine: "none", firstRunDelayMs: 5_000, timeoutMs: 3 * 60_000,
      description: "The configured iCal feeds (HUB_CALENDAR_FEEDS or feeds.json): class times, events, your calendar",
      run: async ({ signal, log }) => {
        const r = await this.pollFeeds(signal);
        if (r.length) log(r.map(f => `${f.name}: ${f.status}${f.events !== undefined ? ` (${f.events})` : ""}${f.added || f.removed ? ` +${f.added ?? 0} -${f.removed ?? 0}` : ""}`).join("; "));
      },
    });
    if (this.deadlinesScript && !s.has("calendar.deadlines")) s.register({
      name: "calendar.deadlines", cron: "30 5 * * *", tz: this.fixedTz ?? undefined, catchUp: true, engine: "none", firstRunDelayMs: 60_000, timeoutMs: 15 * 60_000,
      description: "Due dates from the deadline script (HUB_DEADLINES_SCRIPT), daily",
      run: async ({ signal, log }) => {
        const r = await this.syncDeadlines(signal);
        log(`${r.assignments} due dates from ${r.courses} courses (+${r.added} ~${r.updated} -${r.removed})`);
      },
    });
    if (!s.has("calendar.deadline-reminders")) s.register({
      name: "calendar.deadline-reminders", every: "5m", engine: "none", firstRunDelayMs: 30_000, timeoutMs: 2 * 60_000,
      description: "Deadline notifications (the evening before and about 3 hours before) and sign-up questions",
      run: async ({ log }) => {
        const sent = await this.sendReminders();
        const asked = await this.askAboutSignups();
        if (sent.length || asked) log(`sent ${sent.length} reminder(s), ${asked} sign-up question(s)`);
      },
    });
  }
}

let active: Calendar | null = null;

type HubApp = { handle: (req: Request) => Promise<Response> };

/** Adds the calendar to the hub: tables, routes, jobs. Call once, after createApp and before Bun.serve. */
export function registerCalendar(app: HubApp, db: Database, opts: CalendarOptions = {}): Calendar {
  const cal = new Calendar(db, opts);
  const inner = app.handle;
  app.handle = async req => (await cal.route(req)) ?? inner(req);
  if (opts.jobs !== false) {
    cal.registerJobs();
    cal.scheduler.start(db);
  } else {
    cal.scheduler.attach(db);
  }
  active = cal;
  return cal;
}

/** For the mail module: reads calendar invites and dates in one new message. Email is
    untrusted: invites are classified (required ones go on the calendar, unclear ones become a
    question for the owner), dates found in the text only become suggestions. */
export function extractFromEmail(msg: EmailMessage): Promise<ExtractResult> {
  if (!active) return Promise.reject(new Error("the calendar isn't registered yet"));
  return active.extract(msg);
}

/** The owner's events-calendar preferences in one plain paragraph, for their notes file. */
export function calendarPreferencesSummary(): string {
  if (!active) throw new Error("the calendar isn't registered yet");
  return prefsSummary(active.store);
}
