import { expect, test } from "bun:test";
import { waitingUrl } from "../../src/board/index.ts";

test("waiting notification opens the asking agent's thread", () => {
  const base = { from_sector: "builder", to_sector: "builder", project: "self-app" };
  expect(waitingUrl({ ...base, agent: "notif-links" })).toBe("/#/builder/self-app/notif-links");
  expect(waitingUrl({ ...base, agent: null })).toBe("/#/builder/self-app");
  expect(waitingUrl({ ...base, project: null })).toBe("/#/builder");
  expect(waitingUrl({ from_sector: "secretary", to_sector: "owner", project: null })).toBe("/#/secretary");
});
