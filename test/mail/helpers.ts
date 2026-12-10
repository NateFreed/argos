export async function until(cond: () => boolean | Promise<boolean>, ms = 5_000, what = "condition") {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** A stand-in for the local model: answers by looking at the subject in the prompt. */
export function fakeModel(answer: (prompt: string) => unknown) {
  const calls: { body: Record<string, unknown>; auth: string | null }[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ body, auth: new Headers(init.headers).get("authorization") });
    const prompt = (body.messages as { content: string }[]).map(m => m.content).join("\n");
    const a = answer(prompt);
    if (a instanceof Response) return a;
    return new Response(JSON.stringify({ choices: [{ message: { content: typeof a === "string" ? a : JSON.stringify(a) } }] }), { headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

export const HIGH = {
  priority: "high", confidence: "sure", could_also_be: null, why: "A professor needs an answer about a deadline.", category: "school",
  summary: "Prof. Hale offers an essay extension to Friday.", about: "the essay extension", needs_reply: true, informational_only: false,
  dates: [{ date: "2026-12-11", time: null, title: "Essay due", kind: "deadline" }],
};
export const LOW = {
  priority: "low", confidence: "sure", could_also_be: null, why: "A store's sale.", category: "promotion",
  summary: "A store sale.", about: "a sale", needs_reply: false, informational_only: true, dates: [],
};
export const SECURITY = {
  priority: "high", confidence: "sure", could_also_be: null, why: "A login code for the user's own account.", category: "security",
  summary: "A login code.", about: "a login code", needs_reply: false, informational_only: false, dates: [],
};
