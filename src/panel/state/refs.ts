import type { RemoteTags, RepoState } from "../../protocol";
import { capitalize, matcherOf } from "../text";
import { defaultRemote, describeTagStatus, remoteOfBranch, tagStatuses, type Label } from "./labels";
import { inputOf, isUnpushed, worktreeOf, type RefTarget } from "./targets";

/** The lists of branches and tags. */
export type RefListKind = "branches" | "tags";

/** A branch or a tag in its list. The `name` of a remote branch comes without its remote. */
export type RefRow = Pick<Label, "kind" | "name" | "status"> & {
  target: RefTarget;
  /** null for a tag of something else, which is not in the graph. */
  commit: string | null;
  at: number | null;
};

/** `remote` is null for what is in this repository. */
export type RefSection = { remote: string | null; rows: RefRow[] };

/** The local branches, then those of each remote, all in the order of the state. */
export function branchSections(state: RepoState): RefSection[] {
  const { head, remotes } = state;
  const local = state.branches.map(({ name, commit, at }): RefRow => {
    const isCurrent = head.kind === "branch" && head.name === name;
    const elsewhere = worktreeOf(state, name);
    const kind = isCurrent ? "current" : !elsewhere ? "branch" : elsewhere.prunable ? "missingWorktree" : "worktree";
    return { kind, name, target: { kind: "branch", name, commit }, commit, at };
  });
  // Git keeps the branches of a remote that is not configured anymore.
  const byRemote = new Map(remotes.map((remote): [string, RefRow[]] => [remote, []]));
  for (const each of state.remoteBranches) {
    const { remote, branch: name, commit, at } = each;
    const rows = byRemote.get(remote) ?? [];
    byRemote.set(remote, rows);
    rows.push({ kind: "remote", name, target: { kind: "remoteBranch", ...inputOf(each) }, commit, at });
  }
  return [{ remote: null, rows: local }, ...[...byRemote].map(([remote, rows]) => ({ remote, rows }))];
}

/** All tags in one section. `remoteTags` are those of the default remote, missing until they have been read. */
export function tagSections(state: RepoState, remoteTags: RemoteTags | undefined): RefSection[] {
  const statusOf = tagStatuses(state, remoteTags);
  const rows = state.tags.map(({ name, objectId, commit, at }): RefRow => {
    const target: RefTarget = { kind: "tag", name, objectId };
    return { kind: "tag", name, status: statusOf(target), target, commit, at };
  });
  return [{ remote: null, rows }];
}

/** The rows whose name has `query` in it, without the sections that have none. Everything for an empty query. */
export function filterSections(sections: RefSection[], query: string): RefSection[] {
  if (query === "") return sections;
  const matcher = matcherOf(query);
  return sections
    .map(({ remote, rows }) => ({ remote, rows: rows.filter(({ name }) => matcher.test(name)) }))
    .filter(({ rows }) => rows.length > 0);
}

/** What the list says about a branch or a tag besides its age; null for nothing. */
export type RefStatus = { text: string; differs: boolean };

export function statusOf(row: RefRow, state: RepoState): RefStatus | null {
  const { kind, name, status } = row;
  switch (kind) {
    case "remote":
      return null;
    case "tag": {
      const remote = defaultRemote(state);
      if (!status || remote === null) return null;
      return { text: describeTagStatus(status, remote), differs: status === "differs" };
    }
    case "missingWorktree":
      return { text: "Worktree folder missing", differs: false };
    case "worktree": {
      const compared = compareBranch(state, name);
      if (!compared) return { text: "Worktree", differs: false };
      return { ...compared, text: `Worktree, ${compared.text}` };
    }
    case "current":
    case "branch": {
      const compared = compareBranch(state, name);
      return compared && { ...compared, text: capitalize(compared.text) };
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** A local branch next to the one of the same name on the remote that it is pushed to. null when that is not known. */
function compareBranch(state: RepoState, name: string): RefStatus | null {
  const remote = remoteOfBranch(state, name);
  const local = state.branches.find((each) => each.name === name);
  if (remote === null || !local) return null;
  const { upstream, commit } = local;
  const say = (text: string, differs = false) => ({ text, differs });
  if (upstream && !upstream.gone && upstream.remote === remote && upstream.branch === name) {
    const counts = [
      upstream.ahead > 0 && `${upstream.ahead} to push`,
      upstream.behind > 0 && `${upstream.behind} behind`,
    ];
    return say(counts.filter(Boolean).join(", ") || "up to date");
  }
  const there = state.remoteBranches.find((each) => each.remote === remote && each.branch === name);
  if (!there) return state.remoteBranchesTruncated ? null : say(`not on ${remote}`);
  return there.commit === commit ? say("up to date") : say(`differs from ${remote}`, true);
}

/** Whether the row offers a push. That of the current branch is at the top of the panel. */
export const offersPush = (row: RefRow, state: RepoState) => row.kind !== "current" && isUnpushed(row, state);
