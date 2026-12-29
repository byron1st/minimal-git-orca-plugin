import { expect, test } from "vitest";
import type { LocalBranch, RepoState, Upstream } from "../../protocol";
import { ordersApi } from "../host/devData";
import { branchSections, filterSections, offersPush, statusOf, tagSections } from "./refs";
import { findAgain, remoteBranchOf } from "./targets";

const base: RepoState = { ...ordersApi().state, fingerprint: "", tips: "" };
const [here, there] = [base.branches[0].commit, base.branches[1].commit];

/** A repository with the branch `topic`, and `topic` on the remotes that `on` names. */
function withTopic(topic: Partial<LocalBranch>, on: Record<string, string> = {}, more: Partial<RepoState> = {}) {
  return {
    ...base,
    branches: [{ name: "topic", commit: here, at: 1, ...topic }],
    remoteBranches: Object.entries(on).map(([remote, commit]) => ({ remote, branch: "topic", commit, at: 1 })),
    worktrees: [],
    ...more,
  };
}

const upstream = (more: Partial<Upstream> = {}): Pick<LocalBranch, "upstream"> => ({
  upstream: { remote: "origin", branch: "topic", ref: "refs/x", gone: false, ahead: 0, behind: 0, ...more },
});
const elsewhere = { path: "/other", branch: "topic", commit: here, current: false, prunable: false };

const cases: [string, RepoState, string | null, boolean][] = [
  [
    "in a worktree whose folder is gone",
    withTopic({}, {}, { worktrees: [{ ...elsewhere, prunable: true }] }),
    "Worktree folder missing",
    false,
  ],
  ["without a remote", withTopic({}, {}, { remotes: [] }), null, false],
  ["ahead", withTopic(upstream({ ahead: 2 }), { origin: there }), "2 to push", true],
  ["behind", withTopic(upstream({ behind: 3 }), { origin: there }), "3 behind", false],
  ["ahead and behind", withTopic(upstream({ ahead: 1, behind: 3 }), { origin: there }), "1 to push, 3 behind", true],
  ["even", withTopic(upstream(), { origin: here }), "Up to date", false],
  ["never pushed", withTopic({}), "Not on origin", true],
  ["whose upstream is gone", withTopic(upstream({ gone: true })), "Not on origin", true],
  ["that follows another branch", withTopic(upstream({ branch: "main" })), "Not on origin", true],
  // The one exception: nobody knows, and the push finds out.
  ["not in the cut list", withTopic({}, {}, { remoteBranchesTruncated: true }), null, true],
  ["on the same commit without an upstream", withTopic({}, { origin: here }), "Up to date", false],
  ["on another commit without an upstream", withTopic({}, { origin: there }), "Differs from origin", true],
  [
    "on another commit that follows a local branch",
    withTopic(upstream({ remote: ".", branch: "main" }), { origin: there }),
    "Differs from origin",
    true,
  ],
  [
    "compared with the remote of its upstream",
    withTopic(upstream({ remote: "fork", branch: "main" }), { origin: here }, { remotes: ["origin", "fork"] }),
    "Not on fork",
    true,
  ],
  [
    "in another worktree",
    withTopic(upstream({ ahead: 1 }), { origin: there }, { worktrees: [elsewhere] }),
    "Worktree, 1 to push",
    true,
  ],
  [
    "in another worktree and not pushed",
    withTopic({}, {}, { worktrees: [elsewhere] }),
    "Worktree, not on origin",
    true,
  ],
  [
    "in another worktree without a remote",
    withTopic({}, {}, { worktrees: [elsewhere], remotes: [] }),
    "Worktree",
    false,
  ],
  [
    "that is current",
    withTopic(upstream({ ahead: 1 }), { origin: there }, { head: { kind: "branch", name: "topic", commit: here } }),
    "1 to push",
    false,
  ],
];

test.each(cases)("a branch %s", (_, state, text, canPush) => {
  const [row] = branchSections(state)[0].rows;
  expect(statusOf(row, state)?.text ?? null).toBe(text);
  expect(offersPush(row, state)).toBe(canPush);
});

/** Every way in which `topic` can follow something, next to what the remote that it is pushed to has. */
const follows: [string, Partial<Upstream> | null][] = [
  ["nothing", null],
  ["the same name, even", {}],
  ["the same name, ahead", { ahead: 1 }],
  ["the same name, behind", { behind: 1 }],
  ["the same name, ahead and behind", { ahead: 1, behind: 1 }],
  ["the same name, gone", { gone: true }],
  ["another name, even", { branch: "main" }],
  ["another name, ahead", { branch: "main", ahead: 1 }],
  ["another name, behind", { branch: "main", behind: 1 }],
  ["another name, gone", { branch: "main", gone: true }],
  ["a local branch", { remote: ".", branch: "main" }],
  ["a local branch, ahead", { remote: ".", branch: "main", ahead: 1 }],
];

test.each(follows)(
  "a branch that follows %s has a push button where its text names something to push",
  (_, followed) => {
    const isEven = !followed?.ahead && !followed?.behind;
    const remotes: Record<string, string>[] = [{}, { origin: here }, { origin: there }, { fork: here }];
    for (const on of remotes) {
      // Git counts from the remote branch, so these two cannot disagree.
      if (followed && !followed.branch && !followed.gone && "origin" in on && (on.origin === here) !== isEven) continue;
      for (const worktrees of [[], [elsewhere], [{ ...elsewhere, prunable: true }]]) {
        const state = withTopic(followed ? upstream(followed) : {}, on, { remotes: ["fork", "origin"], worktrees });
        const [row] = branchSections(state)[0].rows;
        const text = statusOf(row, state)?.text ?? "";
        expect([on, text, offersPush(row, state)]).toEqual([on, text, /to push|not on|differs from/i.test(text)]);
      }
    }
  },
);

test("only a tag that the remote is known to lack offers a push", () => {
  const [tag] = base.tags;
  const state = { ...base, tags: [tag] };
  const rowWith = (state: RepoState, tags: string[] | null, truncated = false) => {
    const remoteTags = tags && { tags: tags.map((objectId) => ({ name: tag.name, objectId })), truncated };
    const [row] = tagSections(state, remoteTags ?? undefined)[0].rows;
    return [statusOf(row, state), offersPush(row, state)];
  };
  expect(rowWith(state, [])).toEqual([{ text: "Not on origin", differs: false }, true]);
  expect(rowWith(state, [tag.objectId])).toEqual([{ text: "Same on origin", differs: false }, false]);
  expect(rowWith(state, [there])).toEqual([{ text: "Differs from origin", differs: true }, false]);
  const unknown = { text: "Refresh to compare with origin", differs: false };
  expect(rowWith(state, null)).toEqual([unknown, false]);
  expect(rowWith(state, [], true)).toEqual([unknown, false]);
  expect(rowWith({ ...state, remotes: [] }, null)).toEqual([null, false]);
});

test("the sections follow the order of the remotes, and those without a remote come last", () => {
  const state = withTopic({}, { old: here, origin: here }, { remotes: ["fork", "origin"] });
  const sections = branchSections(state);
  expect(sections.map(({ remote, rows }) => [remote, rows.length])).toEqual([
    [null, 1],
    ["fork", 0],
    ["origin", 1],
    ["old", 1],
  ]);
  expect(filterSections(sections, "TOP").map(({ remote }) => remote)).toEqual([null, "origin", "old"]);
  // Not the name of the remote, and no pattern.
  expect(filterSections(sections, "origin")).toEqual([]);
  expect(filterSections(sections, "t.p")).toEqual([]);
});

test("what goes into a request has no age", () => {
  const remoteBranch = { remote: "origin", branch: "develop", commit: there };
  const target = branchSections(base)[1].rows[0].target;
  expect(target).toEqual({ kind: "remoteBranch", ...remoteBranch });
  expect(findAgain(target, base)).toEqual(target);
  expect(remoteBranchOf(base, "develop")).toEqual(remoteBranch);
  expect(tagSections(base, undefined)[0].rows[1].target).toEqual({
    kind: "tag",
    name: "v2.3.1",
    objectId: base.tags[1].objectId,
  });
});
