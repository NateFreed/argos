// The script half of a brief: gathers calendar, tasks, deadlines, triaged mail and the board into
// the approved sections (bottom line first, then the owner's sections). No model here: items are facts
// from the database. The model only writes the bottom-line sentence and the spoken script.
//
//   Morning: Bottom line · Needs a decision · Must do · Recommended today · Today's schedule · Handled quietly
//   Evening: Bottom line · Needs you (unanswered mail, open decisions) · Tomorrow (big items only)
// The standing rules for both are in RULES.md.

import { addDays, dateOf, getCtx, startOfDate } from "../core/ctx";

export type BriefKind = "morning" | "evening";
export type Item = { text: string; detail?: string; link?: string; urgent?: boolean; progress?: { done: number; total: number; unit: string | null }; est?: string };
export type Section = { id: string; title: string; items: Item[]; note?: string };
export type BottomLine = { id: "bottom_line"; title: string; label: string; text: string; work_min: number; free_min: number; urgent: Item[] };
export type Gathered = { kind: BriefKind; date: string; bottom: Omit<BottomLine, "text">; sections: Section[]; counts: Record<string, number> };

type TaskRow = {
  id: number; title: string; due_date: string | null; due_time: string | null; priority: string; units_total: number | null; units_done: number | null; unit: string | null;
  est_min_low: number | null; est_min_high: number | null; duration_min: number | null; course: string | null; scheduled_start: number | null; done_at: number | null;
  window_start: string | null; window_end: string | null; created_at: number;
};
type EvRow = { title: string; start: number; end: number; all_day: number; kind: string; course: string | null; location: string | null; id: number };

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const hm = (ms: number, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(ms));
const dayName = (date: string, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(new Date(startOfDate(date, tz) + 12 * 3_600_000));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const mid = (t: TaskRow) => t.duration_min ?? (t.est_min_low != null && t.est_min_high != null ? Math.round((t.est_min_low + t.est_min_high) / 2) : t.est_min_high ?? t.est_min_low ?? 30);

function safe<T>(f: () => T, fallback: T): T {
  try { return f(); } catch { return fallback; } // a table that isn't there (calendar or mail not registered)
}

/** Important or time-sensitive mail the owner hasn't dealt with: high priority, or needs a reply; not done, not archived, not a newsletter. */
function unansweredMail(now: number): Item[] {
  type M = { id: number; subject: string; from_name: string; from_addr: string; summary: string | null; priority: string; needs_reply: number | null; seen: number | null; dates_json: string | null };
  const rows = safe(() => getCtx().db.query(`SELECT id, subject, from_name, from_addr, summary, priority, needs_reply, seen, dates_json FROM mail_items
    WHERE sent = 0 AND backfill = 0 AND bulk = 0 AND done_at IS NULL AND (seen IS NULL OR seen != 2) AND received_at > $since
      AND (priority = 'high' OR (priority = 'normal' AND needs_reply = 1))
    ORDER BY CASE priority WHEN 'high' THEN 0 ELSE 1 END, needs_reply DESC, received_at DESC LIMIT 5`).all({ since: now - 7 * 86_400_000 }) as M[], []);
  return rows.map(m => {
    const dated = !!m.dates_json && m.dates_json !== "[]" && m.dates_json !== "null";
    const bits = [m.seen === 0 ? "unread" : null, dated ? "time-sensitive" : null, m.needs_reply ? null : "important"].filter(Boolean).join(", ");
    return { text: clip(`${m.from_name || m.from_addr}: ${m.subject || "(no subject)"}`, 120), detail: clip([bits, m.summary].filter(Boolean).join(" · "), 160), link: `#/secretary/mail/${m.id}`, urgent: m.priority === "high" };
  });
}

/** FYI mail worth a line, not an action: payments received, confirmations, notable updates. The triage
    files them under category "fyi" (never newsletters or ads). Not done, not archived, from the last 36 hours. */
export function noteItems(now: number, limit = 4): Item[] {
  type M = { id: number; subject: string; from_name: string; from_addr: string; summary: string | null };
  const rows = safe(() => getCtx().db.query(`SELECT id, subject, from_name, from_addr, summary FROM mail_items
    WHERE sent = 0 AND backfill = 0 AND bulk = 0 AND category = 'fyi' AND done_at IS NULL AND (seen IS NULL OR seen != 2) AND received_at > $since
    ORDER BY received_at DESC LIMIT $limit`).all({ since: now - 36 * 3_600_000, limit }) as M[], []);
  return rows.map(m => ({ text: clip(m.summary || `${m.from_name || m.from_addr}: ${m.subject || "(no subject)"}`, 110), link: `#/secretary/mail/${m.id}` }));
}

function events(from: number, to: number): EvRow[] {
  return safe(() => getCtx().db.query(`SELECT e.id, e.title, e.start, e."end", e.all_day, e.kind, e.course, e.location FROM cal_events e
    WHERE e.start < $to AND e."end" > $from AND e.status IN ('confirmed', 'tentative') AND e.kind IN ('class', 'event', 'invite')
      AND (e.optional = 0 OR EXISTS (SELECT 1 FROM cal_answers a WHERE a.source = e.source AND a.source_uid = e.source_uid AND a.answer = 'going'))
    ORDER BY e.start`).all({ from, to }) as EvRow[], []);
}

function deadlines(from: number, to: number): EvRow[] {
  return safe(() => getCtx().db.query(`SELECT e.id, e.title, e.start, e."end", e.all_day, e.kind, e.course, e.location FROM cal_events e
    WHERE e.kind = 'deadline' AND e.start >= $from AND e.start < $to AND e.status IN ('confirmed', 'tentative')
      AND NOT EXISTS (SELECT 1 FROM cal_done d WHERE d.source = e.source AND d.source_uid = e.source_uid)
      AND (e.optional = 0 OR EXISTS (SELECT 1 FROM cal_answers a WHERE a.source = e.source AND a.source_uid = e.source_uid AND a.answer = 'going'))
    ORDER BY e.start`).all({ from, to }) as EvRow[], []);
}

/** How much is riding on a due-today item: money, bills, legal and school deadlines outrank chores. Higher first. */
export function stakes(title: string): number {
  if (/\b(bills?|pay(ing|ment|ments)?|rent|tuition|tax(es)?|fees?|invoice|loan|mortgage|insurance|fine|deposit|refund|bank|credit|visa|passport|lease|legal|court|contract|lawyer|fafsa|financial aid|scholarship)\b|\$\d/i.test(title)) return 3;
  if (/\b(exam|test|quiz|final|midterm|paper|essay|assignment|homework|project|thesis|application|register|registration|enroll|deadline|appointment|doctor|dentist)\b/i.test(title)) return 2;
  return 1;
}
const hhmm12 = (s: string) => { const [h, m] = s.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };

const taskItem = (t: TaskRow, today: string, why?: string): Item => {
  const est = t.est_min_low != null && t.est_min_high != null ? `${t.est_min_low}–${t.est_min_high} min` : t.duration_min ? `${t.duration_min} min` : undefined;
  const bits = [t.course, t.due_date ? (t.due_date === today ? `due today${t.due_time ? " " + hhmm12(t.due_time) : ""}` : t.due_date === addDays(today, 1) ? "due tomorrow" : `due ${t.due_date}`) : null, why].filter(Boolean);
  return {
    text: clip(t.title, 120), ...(bits.length ? { detail: bits.join(" · ") } : {}), link: `#/secretary/today?task=${t.id}`,
    ...(t.units_total ? { progress: { done: t.units_done ?? 0, total: t.units_total, unit: t.unit ?? null } } : {}), ...(est ? { est } : {}),
  };
};

function busyMinutes(evs: EvRow[], from: number, to: number): number {
  const spans = evs.filter(e => !e.all_day).map(e => [Math.max(e.start, from), Math.min(e.end, to)] as [number, number]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  let busy = 0, cur: [number, number] | null = null;
  for (const s of spans) {
    if (cur && s[0] <= cur[1]) cur[1] = Math.max(cur[1], s[1]);
    else { if (cur) busy += cur[1] - cur[0]; cur = [...s]; }
  }
  if (cur) busy += cur[1] - cur[0];
  return Math.round(busy / 60_000);
}

export function gather(kind: BriefKind): Gathered {
  const c = getCtx();
  const tz = c.tz;
  const today = dateOf(c.now(), tz);
  const tomorrow = addDays(today, 1);
  const dayStart = startOfDate(today, tz), dayEnd = startOfDate(tomorrow, tz);
  const nextEnd = startOfDate(addDays(today, 2), tz);
  const weekEnd = addDays(today, 7);
  const tasks = safe(() => c.db.query("SELECT * FROM tasks WHERE status = 'open' ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'week' THEN 1 ELSE 2 END, due_date IS NULL, due_date, id").all() as TaskRow[], []);
  const waiting = safe(() => c.db.query("SELECT id, title, to_sector, from_sector, project FROM board_items WHERE status = 'waiting_owner' ORDER BY updated_at DESC LIMIT 12").all() as { id: number; title: string; to_sector: string; from_sector: string; project: string | null }[], []);
  const needReply = safe(() => c.db.query(`SELECT id, subject, from_name, from_addr, summary FROM mail_items
    WHERE needs_reply = 1 AND sent = 0 AND priority IN ('high', 'normal') AND received_at > $since AND backfill = 0 AND done_at IS NULL ORDER BY CASE priority WHEN 'high' THEN 0 ELSE 1 END, received_at DESC LIMIT 8`)
    .all({ since: c.now() - 3 * 86_400_000 }) as { id: number; subject: string; from_name: string; from_addr: string; summary: string | null }[], []);
  const notes = noteItems(c.now());
  const decisions: Item[] = [
    ...waiting.map(w => ({ text: clip(w.title, 120), detail: `${w.to_sector}${w.project ? ` · ${w.project}` : ""}`, link: `#/${["secretary", "study", "builder"].includes(w.to_sector) ? w.to_sector : "secretary"}/board/${w.id}`, urgent: false })),
    ...needReply.map(m => ({ text: clip(`Reply to ${m.from_name || m.from_addr}: ${m.subject || "(no subject)"}`, 140), ...(m.summary ? { detail: clip(m.summary, 140) } : {}), link: `#/secretary/mail/${m.id}` })),
  ];

  if (kind === "morning") {
    const must = tasks.filter(t => t.priority === "urgent" || (t.due_date !== null && t.due_date <= today));
    const mustIds = new Set(must.map(t => t.id));
    const rec = tasks.filter(t => !mustIds.has(t.id) && ((t.due_date !== null && t.due_date <= weekEnd && t.priority !== "whenever") || (t.scheduled_start !== null && t.scheduled_start >= dayStart && t.scheduled_start < dayEnd)))
      .slice(0, 6);
    const todays = events(dayStart, dayEnd);
    const dl = deadlines(dayStart, startOfDate(addDays(today, 3), tz));
    const quiet = safe(() => c.db.query(`SELECT count(*) AS n, sum(CASE WHEN priority = 'low' THEN 1 ELSE 0 END) AS low FROM mail_items WHERE received_at > $since AND backfill = 0 AND sent = 0 AND triage_status != 'pending'`)
      .get({ since: c.now() - 18 * 3_600_000 }) as { n: number; low: number | null }, { n: 0, low: 0 });
    const urgent: Item[] = [
      ...must.filter(t => t.due_date !== null && t.due_date < today).map(t => ({ ...taskItem(t, today, "overdue"), urgent: true })),
      // Everything due today is listed together, highest stakes first (a bill before library books).
      ...[
        ...must.filter(t => t.due_date === today).map(t => ({ s: stakes(t.title), it: { ...taskItem(t, today), urgent: true } })),
        ...dl.filter(d => d.start < dayEnd).map(d => ({ s: stakes(d.title) + 1, it: { text: clip(d.title, 120), detail: `${d.course ? d.course + " · " : ""}due today`, link: `#/secretary/calendar`, urgent: true } })),
      ].sort((a, b) => b.s - a.s).map(x => x.it),
      ...dl.filter(d => d.start >= dayEnd && d.start < dayEnd + 86_400_000).map(d => ({ text: clip(d.title, 120), detail: `${d.course ? d.course + " · " : ""}due tomorrow`, link: `#/secretary/calendar`, urgent: true })),
    ].slice(0, 4);
    const workMin = [...must, ...rec].reduce((n, t) => n + mid(t), 0);
    const wake = [startOfDate(today, tz) + 8 * 3_600_000, startOfDate(today, tz) + 22 * 3_600_000] as const;
    const freeMin = Math.max(0, Math.round((wake[1] - wake[0]) / 60_000) - busyMinutes(todays, wake[0], wake[1]));
    const ratio = freeMin ? workMin / freeMin : 1;
    const label = urgent.length && ratio > 0.5 ? "Tight day" : ratio < 0.2 ? "Light day" : ratio < 0.5 ? "Normal day" : "Heavy day";
    const schedule: Item[] = [
      ...todays.map(e => ({ text: clip(e.title, 100), detail: [e.all_day ? "All day" : `${hm(e.start, tz)}–${hm(e.end, tz)}`, e.course, e.location].filter(Boolean).join(" · "), link: `#/secretary/calendar` })),
      ...dl.filter(d => d.start < dayEnd + 2 * 86_400_000).map(d => ({ text: clip(`Due: ${d.title}`, 100), detail: [d.course, dayName(dateOf(d.start, tz), tz)].filter(Boolean).join(" · "), link: `#/secretary/calendar` })),
    ];
    return {
      kind, date: today,
      bottom: { id: "bottom_line", title: "Bottom line", label, work_min: workMin, free_min: freeMin, urgent },
      sections: [
        { id: "decisions", title: "Needs a decision", items: decisions.slice(0, 6) },
        { id: "must_do", title: "Must do today", items: must.map(t => taskItem(t, today)) },
        { id: "recommended", title: "Recommended today", items: rec.map(t => taskItem(t, today, t.due_date ? `${dayName(t.due_date, tz)} is the deadline` : undefined)) },
        { id: "schedule", title: "Today's schedule and free time", items: schedule, note: `${Math.floor(freeMin / 60)} h ${freeMin % 60} min free between 8 AM and 10 PM` },
        { id: "quiet", title: "Handled quietly overnight", items: quiet.n ? [{ text: `${quiet.n} email${quiet.n === 1 ? "" : "s"} sorted, ${quiet.low ?? 0} of them low priority` }] : [] },
        ...(notes.length ? [{ id: "notes", title: "Notes", items: notes }] : []),
      ],
      counts: { must: must.length, recommended: rec.length, decisions: decisions.length, events: todays.length },
    };
  }

  // evening: lead with what needs the owner, then a short look at tomorrow. No recap of today.
  const mail = unansweredMail(c.now());
  const boardNeeds: Item[] = waiting.slice(0, 4).map(w => ({ text: clip(w.title, 120), detail: `Decision${w.project ? ` · ${w.project}` : ""}`, link: `#/${["secretary", "study", "builder"].includes(w.to_sector) ? w.to_sector : "secretary"}/board/${w.id}` }));
  const needsYou: Item[] = [...mail, ...boardNeeds];

  const tmw = tasks.filter(t => t.due_date === tomorrow || (t.scheduled_start !== null && t.scheduled_start >= dayEnd && t.scheduled_start < nextEnd));
  // Big = urgent, already late, or due tomorrow and not a quick one. The rest is counted, not listed.
  const bigTasks = tasks.filter(t => t.priority !== "whenever" && (t.priority === "urgent" || (t.due_date !== null && (t.due_date < tomorrow || (t.due_date === tomorrow && mid(t) >= 60)))));
  const tmwEvents = events(dayEnd, nextEnd);
  const tmwDl = deadlines(dayEnd, nextEnd);
  const doneToday = safe(() => c.db.query("SELECT title, course FROM tasks WHERE status = 'done' AND done_at >= $s AND done_at < $e").all({ s: dayStart, e: dayEnd }) as { title: string; course: string | null }[], []);
  // Today's work only shows up where it matters for tomorrow: on a tomorrow item of the same course.
  const noted = new Set<string>();
  const doneNote = (course: string | null | undefined) => {
    const d = course && !noted.has(course) ? doneToday.filter(x => x.course === course).map(x => clip(x.title, 40)) : [];
    if (d.length && course) noted.add(course);
    return d.length ? `done today: ${d.slice(0, 2).join(", ")}` : undefined;
  };
  const classes = tmwEvents.filter(e => e.kind === "class");
  const bigEvents = tmwEvents.filter(e => e.kind !== "class");
  const tmwItems: Item[] = [
    ...tmwDl.map(d => ({ text: clip(`Due: ${d.title}`, 100), detail: [d.course, "due tomorrow", doneNote(d.course)].filter(Boolean).join(" · "), link: `#/secretary/calendar`, urgent: true })),
    ...bigEvents.slice(0, 4).map(e => ({ text: clip(e.title, 100), detail: [e.all_day ? "All day" : `${hm(e.start, tz)}–${hm(e.end, tz)}`, e.location].filter(Boolean).join(" · "), link: `#/secretary/calendar` })),
    ...(classes.length ? [{ text: `${classes.length === 1 ? "1 class" : `${classes.length} classes`}, starting ${hm(classes[0]!.start, tz)}`, detail: classes.slice(0, 4).map(e => e.title).join(", "), link: `#/secretary/calendar` }] : []),
    ...bigTasks.slice(0, 5).map(t => taskItem(t, today, t.due_date !== null && t.due_date < tomorrow ? "carried over, still open" : doneNote(t.course))),
  ];
  const small = tasks.filter(t => !bigTasks.slice(0, 5).includes(t) && t.priority !== "whenever" && (tmw.includes(t) || (t.due_date !== null && t.due_date <= weekEnd))).length;
  const workMin = tmw.reduce((n, t) => n + mid(t), 0);
  const freeMin = Math.max(0, 14 * 60 - busyMinutes(tmwEvents, dayEnd + 8 * 3_600_000, dayEnd + 22 * 3_600_000));
  const label = tmwDl.length && workMin > freeMin * 0.5 ? "Tight day ahead" : workMin < freeMin * 0.2 && !tmwDl.length ? "Light day ahead" : "Normal day ahead";
  return {
    kind, date: today,
    bottom: { id: "bottom_line", title: "Bottom line", label, work_min: workMin, free_min: freeMin, urgent: [] },
    sections: [
      { id: "needs_you", title: "Needs you", items: needsYou },
      { id: "tomorrow", title: "Tomorrow", items: tmwItems, ...(small ? { note: `Plus ${plural(small, "smaller task")}, not listed.` } : {}) },
      ...(notes.length ? [{ id: "notes", title: "Notes", items: notes }] : []),
    ],
    counts: { needs_you: needsYou.length, emails: mail.length, tomorrow: tmwItems.length },
  };
}
