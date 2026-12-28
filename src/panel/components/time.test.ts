import { expect, test } from "vitest";
import { age } from "./time";

test.each([
  [-90, "now"],
  [59, "now"],
  [60, "1 min"],
  [3_599, "59 min"],
  [3_600, "1 h"],
  [86_400, "1 d"],
  [364 * 86_400, "364 d"],
  [800 * 86_400, "2 y"],
])("%i seconds ago is %s", (seconds, text) => {
  expect(age(1_000_000, 1_000_000 + seconds)).toBe(text);
});
