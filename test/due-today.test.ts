import { expect, test } from "bun:test";
import { stakes } from "../src/briefs/gather";

test("bills and money outrank chores", () => {
  expect(stakes("Pay the electricity bill")).toBeGreaterThan(stakes("Renew library books"));
  expect(stakes("Tuition payment")).toBe(3);
  expect(stakes("Submit essay")).toBe(2);
});
