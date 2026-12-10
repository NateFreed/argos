// When Claude's plan limit lifts: from the run's rate_limit_event, else the time in its message.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { isLimitError, limitedUntil, limitResetAt, limitTuning, limitWhen, noteLimit, resetLimitForTests } from "../src/claude/limit";

beforeEach(() => resetLimitForTests({ db: false }));   // memory only: other files' databases may still be the ctx
afterEach(() => resetLimitForTests());
const NY = "America/New_York";
const at = (iso: string) => Date.parse(iso);

test("recognises the limit errors, and nothing else", () => {
  expect(isLimitError("rate_limit: You've hit your 5-hour limit · resets 6:20pm (America/New_York)")).toBe(true);
  expect(isLimitError("You've hit your weekly limit · resets Dec 12, 3pm")).toBe(true);
  expect(isLimitError("boom")).toBe(false);
  expect(isLimitError(undefined)).toBe(false);
});

test("the reset time in the message: later today, tomorrow if it has passed, a date for the weekly one", () => {
  const now = at("2026-12-09T22:22:00Z");                 // 5:22 pm in New York
  expect(limitResetAt("rate_limit: You've hit your 5-hour limit · resets 6:20pm (America/New_York)", undefined, now)).toBe(at("2026-12-09T23:20:00Z"));
  expect(limitResetAt("resets 2am (America/New_York)", undefined, now)).toBe(at("2026-12-10T07:00:00Z"));
  expect(limitResetAt("resets 12pm", undefined, now, "America/Chicago")).toBe(at("2026-12-10T18:00:00Z"));
  expect(limitResetAt("You've hit your weekly limit · resets Dec 12, 3pm (America/New_York)", undefined, now)).toBe(at("2026-12-12T20:00:00Z"));
  expect(limitResetAt("Claude AI usage limit reached|1796868000", undefined, now)).toBe(1796868000_000);
  expect(limitResetAt("rate_limit: slow down", undefined, now)).toBeNull();
});

test("the rate_limit_event wins when a window is used up", () => {
  const now = at("2026-12-09T22:22:00Z");
  const limits = { five_hour: { used: 1, resetsAt: at("2026-12-09T23:20:00Z") / 1000 }, seven_day: { used: 0.4, resetsAt: at("2026-12-12T20:00:00Z") / 1000 } };
  expect(limitResetAt("rate_limit: whatever", limits, now)).toBe(at("2026-12-09T23:20:00Z"));
});

test("noteLimit remembers the latest reset for everyone; ordinary failures don't count", () => {
  const now = at("2026-12-09T22:22:00Z");
  expect(noteLimit({ ok: false, error: "boom" }, now)).toBe(0);
  expect(limitedUntil(now)).toBe(0);
  const until = noteLimit({ ok: false, error: "rate_limit: You've hit your 5-hour limit", limitResetAt: now + 3_600_000 }, now);
  expect(until).toBe(now + 3_600_000);
  expect(limitedUntil(now + 60_000)).toBe(until);
  expect(limitedUntil(until + 1)).toBe(0);
  expect(limitWhen(until, now, NY)).toBe("6:22 pm");
  expect(limitWhen(until + 86_400_000, now, NY)).toBe("tomorrow at 6:22 pm");
});

test("no reset time anywhere: retry in 5 minutes, then 10, 20, 40, 60; a run that works starts over", () => {
  let now = at("2026-12-09T22:22:00Z");
  const hit = () => { const u = noteLimit({ ok: false, error: "rate_limit: slow down" }, now); const d = (u - now) / 60_000; now = u; return d; };
  expect([hit(), hit(), hit(), hit(), hit(), hit()]).toEqual([5, 10, 20, 40, 60, 60]);
  noteLimit({ ok: true }, now);
  expect(hit()).toBe(5);
  expect(limitTuning.fallbackMs).toBe(300_000);
});
