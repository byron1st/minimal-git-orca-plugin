import type { LocalBranch, RemoteTags, RepoState, Tag } from "../../protocol";
import type { ViewSettings } from "../host/types";

/** `current` is the checked out branch or a detached HEAD, `worktree` what another worktree has checked out. */
export type LabelKind = "current" | "branch" | "worktree" | "missingWorktree" | "remote" | "tag";
/** How a tag compares with the one of the same name on the remote. `unknown` until a refresh reads the remote. */
export type TagStatus = "same" | "local" | "differs" | "unknown";
/** `note` is the short text after the name, such as `↑2`. Tags have a `status` when there is a remote. */
export type Label = {
  kind: LabelKind;
  name: string;
  note?: string;
  status?: TagStatus;
  /** The folder of another worktree. */
  path?: string;
};

const TAG_NOTES: Record<TagStatus, string | undefined> = {
  same: undefined,
  local: "local",
  differs: "differs",
  unknown: "?",
};

/** The remote that tags are compared with: the one of the current branch, else `origin`, else the first. */
export function defaultRemote(state: RepoState): string | null {
  return remoteOfBranch(state, state.head.kind === "branch" ? state.head.name : null);
}

/** The remote that a push of this branch goes to unless the user picks another: that of its upstream, else as above. */
export function remoteOfBranch({ branches, remotes }: RepoState, branch: string | null): string | null {
  const upstream = branches.find(({ name }) => name === branch)?.upstream;
  const preferred = [upstream?.remote, "origin"].find((name) => name !== undefined && remotes.includes(name));
  return preferred ?? remotes[0] ?? null;
}

/**
 * How each tag compares with `remoteTags`, those of the default remote; nothing when there is no remote. Compares the
 * tag objects, so an annotated tag differs from a lightweight one on the same commit.
 */
export function tagStatuses(
  { remotes }: RepoState,
  remoteTags: RemoteTags | undefined,
): (tag: Pick<Tag, "name" | "objectId">) => TagStatus | undefined {
  if (remotes.length === 0) return () => undefined;
  if (!remoteTags) return () => "unknown";
  const remoteIds = new Map(remoteTags.tags.map(({ name, objectId }) => [name, objectId]));
  return ({ name, objectId }) => {
    const remoteId = remoteIds.get(name);
    if (remoteId === undefined) return remoteTags.truncated ? "unknown" : "local";
    return remoteId === objectId ? "same" : "differs";
  };
}

const ON_REMOTE: Record<TagStatus, (remote: string) => string> = {
  same: (remote) => `Same on ${remote}`,
  local: (remote) => `Not on ${remote}`,
  differs: (remote) => `Differs from ${remote}`,
  unknown: (remote) => `Refresh to compare with ${remote}`,
};

/** The status of a tag in words. */
export const describeTagStatus = (status: TagStatus, remote: string) => ON_REMOTE[status](remote);

/**
 * The labels of every commit that has some, in the order they are drawn. `remoteTags` are those of the default remote,
 * missing until they have been read.
 */
export function labelsByCommit(
  state: RepoState,
  settings: ViewSettings,
  remoteTags?: RemoteTags,
): Map<string, Label[]> {
  const labels = new Map<string, Label[]>();
  const add = (commit: string | null, label: Label) => {
    if (commit === null) return;
    const present = labels.get(commit);
    if (present) present.push(label);
    else labels.set(commit, [label]);
  };

  const { head, branches } = state;
  const others = state.worktrees.filter((worktree) => !worktree.current);
  const notes = new Map(branches.map((branch) => [branch.name, countsOf(branch)]));
  const elsewhere = new Set(others.map((worktree) => worktree.branch));
  const currentBranch = head.kind === "branch" ? head.name : null;

  if (head.kind === "branch") add(head.commit, { kind: "current", name: head.name, note: notes.get(head.name) });
  if (head.kind === "detached") add(head.commit, { kind: "current", name: "HEAD" });
  for (const { name, commit } of branches) {
    if (name !== currentBranch && !elsewhere.has(name)) add(commit, { kind: "branch", name, note: notes.get(name) });
  }
  for (const { path, branch, commit, prunable } of others) {
    const name = branch ?? path.slice(path.lastIndexOf("/") + 1);
    if (prunable) add(commit, { kind: "missingWorktree", name, note: "missing", path });
    else add(commit, { kind: "worktree", name, note: branch === null ? undefined : notes.get(branch), path });
  }
  if (settings.showRemoteBranches) {
    for (const { remote, branch, commit } of state.remoteBranches) {
      add(commit, { kind: "remote", name: `${remote}/${branch}` });
    }
  }
  if (settings.showTags) {
    const statusOf = tagStatuses(state, remoteTags);
    for (const tag of state.tags) {
      const status = statusOf(tag);
      add(tag.commit, { kind: "tag", name: tag.name, status, note: status && TAG_NOTES[status] });
    }
  }
  return labels;
}

function countsOf({ upstream }: LocalBranch): string | undefined {
  if (!upstream) return undefined;
  const counts = [upstream.ahead > 0 && `↑${upstream.ahead}`, upstream.behind > 0 && `↓${upstream.behind}`];
  return counts.filter(Boolean).join(" ") || undefined;
}

/** Room for the icon and the padding of a label, and for the gap after it. */
const LABEL_EXTRA_PX = 30;
/** The author keeps at least this much. */
const AUTHOR_PX = 28;
/** An estimate for the 11px label font. A wrong guess only shortens a name with an ellipsis. */
const CHARACTER_PX = 6;

/** All labels when they fit in `width` pixels, otherwise only the first one. */
export function fittingLabels(labels: Label[], width: number): Label[] {
  const needed = labels.reduce(
    (sum, { name, note }) => sum + LABEL_EXTRA_PX + CHARACTER_PX * (name.length + (note ? note.length + 1 : 0)),
    AUTHOR_PX,
  );
  return needed <= width ? labels : labels.slice(0, 1);
}
