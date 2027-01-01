import { expect, test } from "vitest";
import type { ChangedEntry, ChangeList, ChangesRead } from "../../protocol";
import { dropPicks, isPicked, keepPicks, NO_PICKS, pickedCount, pickFrom, toggleFile, toggleSection } from "./picks";

const added = (path: string): ChangedEntry => ({ path, kind: "added" });
const nested: ChangedEntry = { path: "nested", kind: "repository" };
/** A list of these files, and of `hidden` more that did not fit. */
const list = (files: ChangedEntry[], hidden = 0): ChangeList => ({
  files,
  count: files.length + hidden,
  movable: files.filter(({ kind }) => kind !== "repository").length + hidden,
});
const readOf = (untracked: ChangeList, unstaged = list([])): ChangesRead => ({
  token: "t",
  total: untracked.count + unstaged.count,
  sections: { staged: list([]), unstaged, untracked },
  operation: null,
  conflicts: 0,
});
const whole = readOf(list([added("a"), added("b"), nested]));
const cut = readOf(list([added("a"), added("b"), nested], 10));
const untracked = (...paths: string[]) => ({ ...NO_PICKS, untracked: new Set(paths) });
const allUntracked = { ...NO_PICKS, untracked: "all" as const };

test("a file is checked and unchecked, and of a whole section the listed others stay", () => {
  const one = toggleFile(NO_PICKS, whole, "untracked", "a");
  expect(one).toEqual(untracked("a"));
  expect(toggleFile(one, whole, "untracked", "a")).toEqual(NO_PICKS);
  expect(toggleFile(allUntracked, cut, "untracked", "a")).toEqual(untracked("b"));
});

test("a section is checked as a whole only when it has files that are not listed", () => {
  expect(toggleSection(NO_PICKS, whole, "untracked")).toEqual(untracked("a", "b"));
  expect(toggleSection(untracked("a"), whole, "untracked")).toEqual(untracked("a", "b"));
  expect(toggleSection(untracked("a", "b"), whole, "untracked")).toEqual(NO_PICKS);
  expect(toggleSection(untracked("a", "b"), cut, "untracked")).toEqual(allUntracked);
  expect(toggleSection(allUntracked, cut, "untracked")).toEqual(NO_PICKS);
});

test("the files that cannot be picked do not count", () => {
  expect(pickedCount(allUntracked, cut, "untracked")).toBe(12);
  expect(pickedCount(untracked("a"), cut, "untracked")).toBe(1);
  expect(isPicked(allUntracked, "untracked", added("a"))).toBe(true);
  expect(isPicked(allUntracked, "untracked", nested)).toBe(false);
  expect(isPicked(untracked("a"), "untracked", added("b"))).toBe(false);
  expect(isPicked(untracked("a"), "unstaged", added("a"))).toBe(false);
});

test("a new list keeps the checks of the files that are still there", () => {
  const later = readOf(list([added("b"), added("c")]));
  expect(keepPicks(untracked("a", "b"), later)).toEqual(untracked("b"));
  expect(keepPicks(allUntracked, cut)).toEqual(allUntracked);
  // All of them are listed now.
  expect(keepPicks(allUntracked, later)).toEqual(untracked("b", "c"));
});

test("files that were moved lose their check, and a whole section only with all of it", () => {
  const move = (path: string) => ({ files: [{ section: "untracked" as const, path }], all: [] });
  expect(dropPicks(untracked("a", "b"), move("a"))).toEqual(untracked("b"));
  expect(dropPicks(allUntracked, move("a"))).toEqual(allUntracked);
  expect(dropPicks(allUntracked, { files: [], all: ["untracked"] })).toEqual(NO_PICKS);
  const both = { ...allUntracked, unstaged: new Set(["a", "x"]) };
  expect(dropPicks(both, { files: [], all: ["untracked"] })).toEqual({ ...NO_PICKS, unstaged: new Set(["a", "x"]) });
  // The same path in another section is another check.
  expect(dropPicks(both, move("a"))).toEqual(both);
});

test("a request names whole sections, and the files of the others", () => {
  const picks = { staged: new Set(["s"]), unstaged: new Set(["u", "v"]), untracked: "all" as const };
  expect(pickFrom(picks, ["unstaged", "untracked"])).toEqual({
    all: ["untracked"],
    files: [
      { section: "unstaged", path: "u" },
      { section: "unstaged", path: "v" },
    ],
  });
  expect(pickFrom(picks, ["staged"])).toEqual({ all: [], files: [{ section: "staged", path: "s" }] });
});
