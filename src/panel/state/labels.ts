import type { LocalBranch, RepoState } from "../../protocol";
import type { ViewSettings } from "../host/types";

/** `current` is the checked out branch or a detached HEAD, `worktree` what another worktree has checked out. */
export type LabelKind = "current" | "branch" | "worktree" | "missingWorktree" | "remote" | "tag";
/** `note` is the short text after the name, such as `↑2`. */
export type Label = { kind: LabelKind; name: string; note?: string };

/** The labels of every commit that has some, in the order they are drawn. */
export function labelsByCommit(state: RepoState, settings: ViewSettings): Map<string, Label[]> {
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
    if (prunable) add(commit, { kind: "missingWorktree", name, note: "missing" });
    else add(commit, { kind: "worktree", name, note: branch === null ? undefined : notes.get(branch) });
  }
  if (settings.showRemoteBranches) {
    for (const { remote, branch, commit } of state.remoteBranches) {
      add(commit, { kind: "remote", name: `${remote}/${branch}` });
    }
  }
  if (settings.showTags) for (const { name, commit } of state.tags) add(commit, { kind: "tag", name });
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
