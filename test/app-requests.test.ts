// Change requests for the app itself: what the owner says to a voice agent ends up as a board item for
// Builder's self-app project, which Builder's board poll hands to that project's coordinator.

import { afterEach, describe, expect, test } from "bun:test";
import { listBoard } from "../src/board";
import { requestTitle, sendVoiceRequest } from "../src/builder/requests";
import { cleanup, harness } from "./core/helpers";

afterEach(cleanup);

describe("requests for the app itself", () => {
  test("a voice request becomes a board item for the self-app project, from the owner, with where it came from", () => {
    harness();
    const r = sendVoiceRequest("Show me which emails I've already read. Dim the read ones.", "Secretary", new Date(2026, 11, 9, 12, 5));
    expect(r.ok).toBe(true);
    const items = listBoard({ to: "builder" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ from_sector: "owner", to_sector: "builder", project: "self-app", status: "new", title: "Show me which emails I've already read." });
    expect(items[0]!.body).toContain("talking to Secretary");
    expect(items[0]!.body).toContain("Show me which emails I've already read. Dim the read ones.");
  });

  test("an empty request isn't sent; long ones get a short title", () => {
    harness();
    expect(sendVoiceRequest("   ", "Secretary")).toEqual({ ok: false, reason: "the request is empty" });
    expect(listBoard({ to: "builder" })).toHaveLength(0);
    const long = "Make " + "the calendar ".repeat(20) + "bigger";
    expect(requestTitle(long).length).toBeLessThanOrEqual(120);
    expect(requestTitle(long).endsWith("...")).toBe(true);
    expect(requestTitle("Fix it.")).toBe("Fix it.");
  });
});
