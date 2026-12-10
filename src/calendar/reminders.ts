// Deadline notifications: one the evening before (8 pm; a setting, on by default) and one
// about 3 h before each due time, through the hub's notify() (owned by the mail/notifications
// module). Each reminder is recorded in cal_reminders so it goes out once, even across
// restarts. None go out for work the deadline import shows as submitted or graded, or that the owner
// marked done. Each says where the deadline came from.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dedupe, normTitle } from "./dedupe";
import type { CalStore, EventRow } from "./store";
import { addDays, localDate, localToUtc, parseDate, spokenDay, spokenTime } from "./tz";

export type Notice = { sector: string; kind: string; title: string; body: string; url?: string; dedupeKey?: string };
/** Returns how the notice went out: through notify(), or only into the log (notify not installed). */
export type Notifier = (n: Notice) => Promise<"notify" | "log">;

const NOTIFY_MODULE = new URL("../notify/index.ts", import.meta.url).href;

/** Is src/notify/index.ts there yet? */
export function notifyInstalled(): boolean {
  return existsSync(fileURLToPath(NOTIFY_MODULE));
}

/** notify() from src/notify/index.ts if it exists; otherwise the notice is logged. */
export function hubNotifier(log: (m: string) => void = console.log): Notifier {
  return async n => {
    let mod: { notify?: (n: Notice) => unknown };
    try {
      mod = await import(NOTIFY_MODULE);
    } catch {
      log(`notify not available yet; would send "${n.title}: ${n.body}"`);
      return "log";
    }
    if (typeof mod.notify !== "function") {
      log(`notify() missing; would send "${n.title}: ${n.body}"`);
      return "log";
    }
    await mod.notify(n);
    return "notify";
  };
}

/** "HIST 115-2" -> "HIST 115". */
export function shortCourse(c: string | null): string | null {
  return c ? c.replace(/-\d+$/, "") : null;
}

/** "Essay for HIST 115", or just the title when it already names the course. */
export function whatIsDue(r: Pick<EventRow, "title" | "course">): string {
  const c = shortCourse(r.course);
  if (!c || normTitle(r.title).includes(normTitle(c))) return r.title;
  return `${r.title} for ${c}`;
}

const EVENING_HOUR = 20;
const SOON_MS = 3 * 3_600_000;

type Plan = { type: "evening" | "soon"; at: number; until: number; body: string };

/** When to remind about one deadline, and what to say. */
export function plan(r: EventRow, now: number, tz: string): Plan[] {
  const what = whatIsDue(r);
  if (r.all_day && r.start_date) {
    const d = parseDate(r.start_date)!;
    const morning = localToUtc({ ...d, h: 8, mi: 0, s: 0 }, tz);
    const prev = parseDate(addDays(r.start_date, -1))!;
    const evening = localToUtc({ ...prev, h: EVENING_HOUR, mi: 0, s: 0 }, tz);
    return [
      { type: "evening", at: evening, until: evening + 4 * 3_600_000, body: `${what} due tomorrow` },
      { type: "soon", at: morning, until: localToUtc({ ...d, h: 23, mi: 59, s: 0 }, tz), body: `${what} due today` },
    ];
  }
  const due = r.start;
  const soon = due - SOON_MS;
  const prev = parseDate(addDays(localDate(due, tz), -1))!;
  const evening = localToUtc({ ...prev, h: EVENING_HOUR, mi: 0, s: 0 }, tz);
  const out: Plan[] = [];
  // Skip the evening one when the 3-hour one follows within 2 h (a deadline just after midnight).
  if (soon - evening >= 2 * 3_600_000) {
    out.push({ type: "evening", at: evening, until: Math.min(soon, evening + 4 * 3_600_000), body: `${what} due tomorrow at ${spokenTime(due, tz)}` });
  }
  const day = spokenDay(due, Math.max(now, soon), tz);
  out.push({ type: "soon", at: soon, until: due, body: `${what} due ${day === "today" ? "" : day + " "}at ${spokenTime(due, tz)}` });
  return out;
}

/** Submitted or graded (per the imported deadline), or marked done by the owner. */
export function finished(r: EventRow, store?: CalStore): boolean {
  if (store?.doneAt(r.source, r.source_uid)) return true;
  if (!r.details) return false;
  try {
    const d = JSON.parse(r.details) as { status?: string | null; grade?: string | null };
    return !!d.grade || /done|submitted|graded|complete/i.test(d.status ?? "");
  } catch { return false; }
}

/** Where the deadline came from, for the end of a reminder. */
export function sourceNote(r: Pick<EventRow, "source">): string {
  switch (r.source) {
    case "imported-deadlines": return " · imported deadline";
    case "found-in-email": return " · from an email";
    case "email-invite": return " · from an invite";
    default: return "";
  }
}

/** One pass: sends every reminder that is due now and hasn't gone out. */
export async function sendReminders(store: CalStore, deps: {
  notify: Notifier; now?: () => number; tz: string; log?: (m: string) => void;
  /** Whether a real notify() exists now; reminders that only reached the log are sent again once it does. */
  canNotify?: () => boolean;
  /** The 8 pm evening-before reminder. Default on. */
  evening?: boolean;
}) {
  const now = (deps.now ?? Date.now)();
  const rows = store.range(now - 3_600_000, now + 2 * 86_400_000, ["confirmed"]);
  const deadlines = dedupe(rows).filter(r => r.kind === "deadline" && !finished(r, store) && !(r.optional && store.answer(r.source, r.source_uid)?.answer !== "going"));
  const sent: string[] = [];
  for (const r of deadlines) {
    for (const p of plan(r, now, deps.tz)) {
      if (now < p.at || now >= p.until) continue;
      if (p.type === "evening" && deps.evening === false) continue;
      const key = `deadline:${r.source}:${r.source_uid}:${r.start}:${p.type}`;
      const before = store.reminder(key);
      if (before && (before.via === "notify" || !(deps.canNotify?.() ?? false))) continue;
      const via = await deps.notify({
        sector: "secretary", kind: "deadline", title: "Secretary", body: p.body + sourceNote(r),
        url: `/?view=calendar&event=${r.id}`, dedupeKey: key,
      });
      store.saveReminder(key, r.id, via, now);
      sent.push(p.body + sourceNote(r));
    }
  }
  store.pruneReminders(now - 30 * 86_400_000);
  return sent;
}
