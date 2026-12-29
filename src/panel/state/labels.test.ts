import { expect, test } from "vitest";
import type { RemoteTags } from "../../protocol";
import { ordersApi, originTags } from "../host/devData";
import { defaultRemote, fittingLabels, labelsByCommit } from "./labels";

const settings = { showRemoteBranches: true, showTags: true };
const version = { fingerprint: "", tips: "" };

test("labels worktrees by their branch, or by their folder when HEAD is detached there", () => {
  const { state } = ordersApi();
  const commit = state.worktrees[0].commit!;
  const detached = { path: "/code/probe", branch: null, commit, current: false, prunable: false };
  const labels = labelsByCommit({ ...state, ...version, worktrees: [...state.worktrees, detached] }, settings);
  expect(labels.get(commit)).toEqual([
    { kind: "current", name: "feature/webhook-retry", note: "↑2" },
    { kind: "worktree", name: "probe", note: undefined, path: "/code/probe" },
  ]);
  const others = [...labels.values()].flat().filter(({ kind }) => kind.toLowerCase().includes("worktree"));
  expect(others).toContainEqual({ kind: "worktree", name: "fix/order-total", path: "/code/orders-api-totals" });
  expect(others).toContainEqual({
    kind: "missingWorktree",
    name: "spike/pool",
    note: "missing",
    path: "/code/orders-api-pool",
  });
  // A branch that a worktree has checked out gets one label, not two.
  expect([...labels.values()].flat().filter(({ name }) => name === "spike/pool")).toHaveLength(1);
});

test("shows ahead and behind, and skips tags that name no commit", () => {
  const { state } = ordersApi();
  Object.assign(state.branches[1].upstream!, { ahead: 1, behind: 2 });
  state.tags.push({ name: "tree", objectId: "1", commit: null, at: null });
  const all = [...labelsByCommit({ ...state, ...version }, settings).values()].flat();
  expect(all).toContainEqual({ kind: "branch", name: "develop", note: "↑1 ↓2" });
  expect(all.some(({ name }) => name === "tree")).toBe(false);
});

test("shows all labels or only the first", () => {
  const { state } = ordersApi();
  const release = labelsByCommit({ ...state, ...version }, settings).get(state.branches[4].commit)!;
  expect(fittingLabels(release, 380 - 66 - 12)).toEqual(release);
  expect(fittingLabels(release, 280 - 66 - 12)).toEqual([release[0]]);
});

test("compares tags with the remote of the current branch, else with origin, else with the first", () => {
  const { state } = ordersApi();
  const remotes = ["fork", "origin", "team"];
  const [branch] = state.branches;
  const at = (upstreamRemote: string, names = remotes) =>
    defaultRemote({
      ...{ ...state, ...version, remotes: names },
      branches: [{ ...branch, upstream: { ...branch.upstream!, remote: upstreamRemote } }],
    });
  expect(at("team")).toBe("team");
  // A branch that follows a local one has the remote `.`.
  expect(at(".")).toBe("origin");
  expect(at("gone", ["fork", "team"])).toBe("fork");
  expect(at("origin", [])).toBeNull();
});

test("the status of a tag needs a remote, and stays open for tags that a cut list may lack", () => {
  const { state } = ordersApi();
  const tagsOf = (remotes: string[], remoteTags?: RemoteTags) =>
    [...labelsByCommit({ ...state, ...version, remotes }, settings, remoteTags).values()]
      .flat()
      .filter(({ kind }) => kind === "tag")
      .map(({ name, status, note }) => [name, status, note]);
  expect(tagsOf([])).toContainEqual(["v2.4.0-rc.1", undefined, undefined]);
  expect(tagsOf(["origin"])).toContainEqual(["v2.4.0-rc.1", "unknown", "?"]);
  expect(tagsOf(["origin"], { ...originTags(), truncated: true })).toEqual(
    expect.arrayContaining([
      ["v2.4.0-rc.1", "unknown", "?"],
      ["v2.3.1", "same", undefined],
      ["v2.3.0", "differs", "differs"],
    ]),
  );
});
