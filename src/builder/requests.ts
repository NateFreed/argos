// Change requests for this app itself, from the owner's voice agent (note_request) or a sector lead
// (request_app_change): a board item to Builder, tagged with the self-app project. Builder's board
// poll (every 30 s) hands it to that project's coordinator and wakes it. Nothing reaches the live
// app until the owner taps the Merge card.

import { createItem } from "../board";

export const SELF_APP_PROJECT = "self-app";

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The board item's title: the request's first sentence, cut to fit. */
export function requestTitle(text: string): string {
  const t = oneLine(text);
  const first = /^(.{12,}?[.!?])(\s|$)/.exec(t)?.[1] ?? t;
  return first.length > 120 ? first.slice(0, 117).trimEnd() + "..." : first;
}

/** The owner's own request, spoken to one of the app's voice agents. */
export function sendVoiceRequest(text: string, agentName: string, now = new Date()): { ok: true; id: number } | { ok: false; reason: string } {
  const said = oneLine(text);
  if (!said) return { ok: false, reason: "the request is empty" };
  const when = now.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const item = createItem({
    from_sector: "owner", to_sector: "builder", project: SELF_APP_PROJECT,
    title: requestTitle(said),
    body: `The owner asked for this by voice, talking to ${agentName || "a voice agent"} (${when}). The voice model wrote it down from what they said, so ask them if anything is unclear:\n\n${said}`,
  });
  if ("error" in item) return { ok: false, reason: `the board said ${item.error}` };
  return { ok: true, id: item.id };
}
