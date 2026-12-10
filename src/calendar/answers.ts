// The owner's answers: per event (going / not going / maybe), the questions put to them, and the
// sign-up nudges. Answering an invite answers all of its occurrences.

import { ask } from "./invites";
import type { Notifier } from "./reminders";
import { answerKey, loadChoices, prefOf, signupHint } from "./series";
import type { Answer, CalStore, EventRow } from "./store";
import { shortWhen } from "./tz";

const DAY = 86_400_000;

function description(r: EventRow): string | null {
  if (!r.details) return null;
  try { return (JSON.parse(r.details) as { description?: string | null }).description ?? null; } catch { return null; }
}

/** The rows one answer covers: every occurrence of an invite, else just the event. */
export function answerScope(store: CalStore, row: EventRow): EventRow[] {
  return row.source === "email-invite" && row.feed.startsWith("invite:") ? store.byFeed(row.feed) : [row];
}

/** Records the owner's answer (null clears it), closes the questions it settles, and notes a
    correction when it contradicts how the invite was classified. */
export function answerEvent(store: CalStore, row: EventRow, answer: Answer | null, by: string, now: number): { rows: EventRow[]; correction: number | null } {
  const rows = answerScope(store, row);
  for (const r of rows) {
    store.setAnswer(r.source, r.source_uid, answer, by, now);
    if (answer) store.closeQuestions(r.source, r.source_uid, "answered", answer, now);
  }
  let correction: number | null = null;
  if (answer && row.source === "email-invite") {
    const c = store.latestClassification("email-invite", row.feed, "invite");
    if (c && c.verdict === "required" && answer === "not_going") {
      correction = store.addCorrection({ classificationId: c.id, subject: "invite", source: "email-invite", sourceUid: row.feed, was: c.verdict, now: answer, note: null, by }, now);
    }
  }
  return { rows, correction };
}

export type SignupDeps = { notify: Notifier; now: number; tz: string; log?: (m: string) => void };

/** Events-calendar events that need a sign-up or RSVP: ask about each within a week of its
    deadline, whatever the series preference (except never-ask series) and unless they already
    answered. Also closes questions whose event has started. */
export async function askAboutSignups(store: CalStore, deps: SignupDeps): Promise<number> {
  const { now, tz } = deps;
  const choices = loadChoices(store);
  let asked = 0;
  for (const r of store.bySource("feed-events", now, now + 120 * DAY)) {
    if (r.status !== "confirmed" && r.status !== "tentative") continue;
    if (choices.answers.has(answerKey(r)) || prefOf(r, choices) === "not_interested") continue;
    const hint = signupHint({ title: r.title, description: description(r), url: r.url, start: r.start }, tz);
    if (!hint || hint.by <= now || now < hint.by - 7 * DAY) continue;
    if (store.questionFor(r.source, r.source_uid, "signup")) continue;
    store.addClassification({ subject: "signup", source: r.source, sourceUid: r.source_uid, verdict: "needs-signup", confidence: null, senderRole: null, why: hint.why, engine: "rules" }, now);
    if (await ask(store, r, { kind: "signup", why: hint.why, dueBy: hint.by, body: `${shortWhen(r.start, !!r.all_day, tz)} · ${hint.why}` }, deps)) asked++;
  }
  for (const q of store.openQuestions()) {
    const r = store.bySourceUid(q.source, q.source_uid);
    if (!r || r.start <= now || r.status === "cancelled") store.closeQuestions(q.source, q.source_uid, r?.status === "cancelled" ? "cancelled" : "past", null, now);
  }
  return asked;
}
