import type {
  HistoryAction,
  RemoteBranch,
  RepoState,
  StashEntry,
  SwitchTarget,
  Tag,
  UpdateInput,
  Upstream,
  Worktree,
} from "../../protocol";
import { defaultRemote, remoteOfBranch, type Label } from "./labels";

/** The branch or tag of a label, as it was when its menu was opened. */
export type RefTarget =
  | { kind: "branch"; name: string; commit: string }
  | ({ kind: "remoteBranch" } & RemoteBranch)
  | ({ kind: "tag" } & Pick<Tag, "name" | "objectId">);

/** What can be pushed. */
export type PushTarget = Exclude<RefTarget, { kind: "remoteBranch" }>;

/** A local branch, where the user saw it, and what it follows. */
export type UpdateTarget = Omit<UpdateInput, "workspaceId">;

/** What a dialog is about to do. */
export type Action =
  | { kind: "createBranch" | "createTag"; commit: string }
  | { kind: "rename"; name: string }
  /** `retry` is for a new tag that is not pushed yet although the user asked for that. */
  | { kind: "push"; target: PushTarget; retry?: { remote: string } }
  | { kind: "switch"; target: SwitchTarget }
  | { kind: "update"; target: UpdateTarget }
  | { kind: "openWorktree"; path: string }
  | { kind: "delete"; target: RefTarget }
  /** `ref` is the full name of the target when the user picked it by that. */
  | { kind: "history"; action: HistoryAction; commit: string; name: string; ref?: string }
  | { kind: "stashSave" }
  | { kind: "stashApply"; entry: StashEntry; drop: boolean }
  | { kind: "stashDrop"; entry: StashEntry }
  | { kind: "stashBranch"; entry: StashEntry };

/** null for the label of a detached HEAD, which stands for no ref. */
export function targetOf(label: Label, commit: string, state: RepoState): RefTarget | null {
  const { kind, name } = label;
  switch (kind) {
    case "tag": {
      const tag = state.tags.find((each) => each.name === name);
      return tag ? { kind: "tag", name, objectId: tag.objectId } : null;
    }
    case "remote": {
      const found = state.remoteBranches.find(({ remote, branch }) => `${remote}/${branch}` === name);
      return found ? { kind: "remoteBranch", ...inputOf(found) } : null;
    }
    case "current":
      return state.head.kind === "branch" ? { kind: "branch", name, commit } : null;
    case "worktree":
    case "missingWorktree":
      // Without a branch, the name is that of the folder.
      return state.worktrees.some((worktree) => worktree.branch === name) ? { kind: "branch", name, commit } : null;
    case "branch":
      return { kind: "branch", name, commit };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** Only what a request takes: the branches of the state know more. */
export const inputOf = ({ remote, branch, commit }: RemoteBranch): RemoteBranch => ({ remote, branch, commit });

export function nameOf(target: RefTarget): string {
  return target.kind === "remoteBranch" ? `${target.remote}/${target.branch}` : target.name;
}

/** Its full name, which no other ref has. */
export function refOf(target: RefTarget): string {
  const folder = { branch: "heads", remoteBranch: "remotes", tag: "tags" }[target.kind];
  return `refs/${folder}/${nameOf(target)}`;
}

export function switchTargetOf(target: RefTarget): SwitchTarget {
  return target.kind === "branch" ? { kind: "branch", name: target.name, objectId: target.commit } : target;
}

/** The other worktree that has the branch checked out, if there is one. */
export function worktreeOf({ worktrees }: RepoState, branch: string): Worktree | undefined {
  return worktrees.find((worktree) => !worktree.current && worktree.branch === branch);
}

/** Where updates of a branch come from. An upstream on the remote `.` is another local branch. */
export const sourceOf = ({ remote, branch }: UpdateTarget["upstream"]) => (remote === "." ? branch : remote);

/** Whether a local branch follows nothing, or something that is not there anymore. */
export function lacksUpstream({ branches }: RepoState, name: string): boolean {
  const branch = branches.find((each) => each.name === name);
  return branch !== undefined && (!branch.upstream || branch.upstream.gone);
}

/** The source of an update, null for nowhere, and the update itself or the reason why there is none. */
export type UpdateOffer = { source: string | null; note?: string } & (
  { target: UpdateTarget; reason?: undefined } | { target?: undefined; reason: string }
);

export function updateOf({ branches, head }: RepoState, name: string): UpdateOffer {
  const branch = branches.find((each) => each.name === name);
  if (!branch) return { source: null, reason: "This repository has too many branches to read them all" };
  const { upstream, commit } = branch;
  if (!upstream) return { source: null, reason: "It has no upstream branch" };
  const source = sourceOf(upstream);
  const { remote, branch: upstreamName, gone, ahead } = upstream;
  if (gone) return { source, reason: `${upstreamName} is gone from ${remote === "." ? "this repository" : remote}` };
  // The count is as old as the last fetch, but commits that are only here stay a reason. For the current branch the
  // user can ask anyway, to see what is new.
  if (ahead > 0 && !(head.kind === "branch" && head.name === name)) {
    const count = ahead === 1 ? "1 local commit is" : `${ahead.toLocaleString("en-US")} local commits are`;
    return { source, reason: `${count} not on ${source}` };
  }
  const note = remote !== "." && upstreamName !== name ? `Follows ${remote}/${upstreamName}` : undefined;
  return { source, note, target: { name, objectId: commit, upstream: { remote, branch: upstreamName } } };
}

/** The remote that a push goes to unless the user picks another one; null when there is none. */
export function pushRemoteOf(target: PushTarget, state: RepoState): string | null {
  return target.kind === "branch" ? remoteOfBranch(state, target.name) : defaultRemote(state);
}

/** Whether the remote is known to lack something of what the label stands for. The menus offer a push in any case. */
export function isUnpushed({ kind, name, status }: Label, state: RepoState): boolean {
  if (kind === "tag") return status === "local";
  if (kind === "remote" || kind === "missingWorktree" || state.remotes.length === 0) return false;
  const branch = state.branches.find((each) => each.name === name);
  if (!branch) return false;
  const remote = remoteOfBranch(state, name);
  const there = state.remoteBranches.find((each) => each.remote === remote && each.branch === name);
  if (there?.commit === branch.commit) return false;
  const { upstream } = branch;
  return !upstream || upstream.gone || upstream.branch !== name || upstream.ahead > 0;
}

/** The same branch or tag as it is in `state`; null when that has none. */
export function findAgain(target: RefTarget, state: RepoState): RefTarget | null {
  switch (target.kind) {
    case "branch": {
      const found = state.branches.find(({ name }) => name === target.name);
      return found ? { ...target, commit: found.commit } : null;
    }
    case "remoteBranch": {
      const found = state.remoteBranches.find(
        ({ remote, branch }) => remote === target.remote && branch === target.branch,
      );
      return found ? { ...target, commit: found.commit } : null;
    }
    case "tag": {
      const found = state.tags.find(({ name }) => name === target.name);
      return found ? { ...target, objectId: found.objectId } : null;
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

/** Whether the list that `target` would be in is not complete. */
export function isListCut({ kind }: RefTarget, state: RepoState): boolean {
  const cut = {
    branch: state.branchesTruncated,
    remoteBranch: state.remoteBranchesTruncated,
    tag: state.tagsTruncated,
  };
  return cut[kind];
}

/** The remote that takes part in deleting `target`, or can; null when there is none. */
export function remoteOf(target: RefTarget, state: RepoState): string | null {
  switch (target.kind) {
    case "branch":
      return remoteBranchOf(state, target.name)?.remote ?? null;
    case "remoteBranch":
      return target.remote;
    case "tag":
      return defaultRemote(state);
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

/** The upstream of a local branch if that is on a remote and still there. */
export function liveUpstream({ branches }: RepoState, name: string): Upstream | null {
  const upstream = branches.find((branch) => branch.name === name)?.upstream;
  // `.` is this repository: the upstream is another local branch.
  return upstream && !upstream.gone && upstream.remote !== "." ? upstream : null;
}

/**
 * The remote branch with the name of a local one, on the remote of its upstream, or on the default remote when it has
 * no upstream. Never an upstream with another name: others use that for something else.
 */
export function remoteBranchOf(state: RepoState, name: string): RemoteBranch | null {
  const upstream = state.branches.find((branch) => branch.name === name)?.upstream;
  const remote = upstream && upstream.remote !== "." ? upstream.remote : defaultRemote(state);
  const found = state.remoteBranches.find((each) => each.remote === remote && each.branch === name);
  return found ? inputOf(found) : null;
}
