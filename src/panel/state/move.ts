import type { AppError, RepoState, SwitchTarget } from "../../protocol";
import type { PanelHost } from "../host/types";
import { capitalize } from "../text";
import { describeFailure, type DialogWork, type Problem } from "./dialogWork";
import { busyProblem } from "./operation";
import { sourceOf, type UpdateTarget } from "./targets";

export type MoveContext = {
  host: PanelHost;
  workspaceId: string;
  /** As it was when the dialog opened. */
  state: RepoState;
  work: DialogWork;
  onClose(): void;
  /** Stash, merge, rebase or resolve, offered after a switch or an update that could not go on. */
  onOffer?(next: "stash" | "merge" | "rebase" | "resolve"): void;
};

/**
 * Switches, and ends the dialog when that worked. Returns the problem otherwise, except when `refuse` has shown it: it
 * takes those about the name of a new branch.
 */
export async function switchTo(
  { host, workspaceId, state, work }: MoveContext,
  target: SwitchTarget,
  refuse?: (error: AppError) => boolean,
): Promise<Problem | null> {
  const switched = await work.change(host.request("head.switch", { workspaceId, target }));
  if (!switched.ok) {
    const { error } = switched;
    if (error.code === "dirty_conflict") {
      return target.kind === "newBranch"
        ? inTheWay(nameOfTarget(target), `The branch was not created and no file was changed.`, "try", error)
        : inTheWay(
            nameOfTarget(target),
            `You are still on ${placeOf(state)} and no file was changed.`,
            "switch",
            error,
          );
    }
    if (refuse?.(error)) return null;
    const [action, done] = wordsFor(target);
    return describeFailure(error, { action, done });
  }
  switch (switched.value.kind) {
    case "busy":
      return busyProblem(state);
    case "switched": {
      const { differs, warning } = switched.value;
      const [, done] = wordsFor(target);
      const note = differs ? `. It is not at the same commit as ${nameOfTarget(target)}` : "";
      work.finish(capitalize(done) + note, warning);
      return null;
    }
    case "moved":
      return hasMoved(nameOfTarget(target));
    case "elsewhere":
      return openElsewhere(branchOf(target) ?? nameOfTarget(target), switched.value.path);
    default: {
      const _exhaustive: never = switched.value;
      return _exhaustive;
    }
  }
}

/** Updates a branch, and ends the dialog when that worked. Returns the problem otherwise. */
export async function updateBranch(
  { host, workspaceId, state, work }: MoveContext,
  { name, objectId, upstream }: UpdateTarget,
): Promise<Problem | null> {
  const source = sourceOf(upstream);
  const updated = await work.change(host.request("branch.update", { workspaceId, name, objectId, upstream }));
  if (!updated.ok) {
    const { error } = updated;
    if (error.code === "dirty_conflict") {
      return inTheWay(source, `${name} was not updated and no file was changed.`, "update", error);
    }
    return describeFailure(error, { action: `update ${name}`, done: `updated ${name}` });
  }
  const { value } = updated;
  switch (value.kind) {
    case "busy":
      return busyProblem(state);
    case "updated":
      work.finish(`Updated ${name} from ${source}`, value.warning);
      return null;
    case "upToDate":
      work.finish(`${name} has all commits of ${source}`);
      return null;
    case "diverged": {
      const { ahead, behind, detail } = value;
      const theirs = behind === 1 ? "1 new commit" : `${behind.toLocaleString("en-US")} new commits`;
      const ours = ahead === 1 ? "1 of yours is" : `${ahead.toLocaleString("en-US")} of yours are`;
      // Merge and rebase only change the current branch.
      const isCurrent = state.head.kind === "branch" && state.head.name === name;
      return {
        title: `${name} has its own commits`,
        text: `${source} has ${theirs}, and ${ours} not on ${source}. Nothing was changed.${isCurrent ? " Merge or rebase to combine them." : ""}`,
        detail,
        ...(isCurrent ? { next: "merge" as const, also: "rebase" as const } : {}),
      };
    }
    case "moved":
      return hasMoved(name);
    case "elsewhere":
      return openElsewhere(name, value.path);
    default: {
      const _exhaustive: never = value;
      return _exhaustive;
    }
  }
}

/** Goes to the workspace of another worktree, and closes the dialog. Returns the problem otherwise. */
export async function openWorktree(
  { host, workspaceId, work, onClose }: MoveContext,
  path: string,
): Promise<Problem | null> {
  const opened = await work.read(host.request("worktree.open", { workspaceId, path }));
  if (!opened.ok) {
    const { message: text, detail } = opened.error;
    return { title: "Could not open the workspace", text, detail, path };
  }
  const { value } = opened;
  switch (value.kind) {
    case "opened":
      onClose();
      return null;
    case "notListed": {
      if (value.truncated) {
        const text =
          "Orca has too many workspaces to list them all. Look for this one there, or open it in a terminal:";
        return { title: "Could not find the workspace of this worktree", text, path };
      }
      const text = "Add the folder to Orca, or open it in a terminal:";
      return { title: "Orca has no workspace for this worktree", text, path };
    }
    case "gone": {
      const text = "The folder does not exist anymore, or is no worktree of this repository:";
      return { title: "There is no worktree in this folder", text, path };
    }
    default: {
      const _exhaustive: never = value;
      return _exhaustive;
    }
  }
}

/** Another worktree uses the branch. `isGone` when its folder does not exist anymore. */
export function openElsewhere(name: string, path: string, isGone = false): Problem {
  if (!isGone) {
    const text = "A branch can only be checked out in one worktree at a time. Go to that one instead?";
    return { title: `${name} is open in another worktree`, text, path, next: "open workspace" };
  }
  const text = "Git still counts the branch as checked out there. Run git worktree prune in a terminal to free it.";
  return { title: `The worktree folder of ${name} is gone`, text, path };
}

/** The local branch that a switch ends on; null without one. */
export function branchOf(target: SwitchTarget): string | null {
  if (target.kind === "remoteBranch") return target.branch;
  return target.kind === "branch" || target.kind === "newBranch" ? target.name : null;
}

/** What the files change to. */
export function nameOfTarget(target: SwitchTarget): string {
  switch (target.kind) {
    case "branch":
    case "tag":
      return target.name;
    case "remoteBranch":
      return `${target.remote}/${target.branch}`;
    case "commit":
    case "newBranch":
      return target.commit.slice(0, 7);
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

/** What a switch does, and the same as if it had worked. */
function wordsFor(target: SwitchTarget): [action: string, done: string] {
  const name = branchOf(target);
  if (target.kind === "newBranch") return [`create and switch to ${name}`, `created and switched to ${name}`];
  if (name !== null) return [`switch to ${name}`, `switched to ${name}`];
  return [`check out ${nameOfTarget(target)}`, `checked out ${nameOfTarget(target)}`];
}

/** The current branch, or the commit of a detached HEAD. */
const placeOf = ({ head }: RepoState) => (head.kind === "detached" ? head.commit.slice(0, 7) : head.name);

/** `unchanged` says what is as it was, and `again` what to do once the files are out of the way. */
function inTheWay(
  name: string,
  unchanged: string,
  again: "switch" | "update" | "try",
  { files, filesTruncated, areSubmodules }: AppError,
): Problem {
  if (areSubmodules) {
    const text = `${unchanged} Git would delete these submodule folders with all that is in them. Move them somewhere else, then ${again} again.`;
    return { title: `Submodules are in the way of ${name}`, text, files, filesTruncated };
  }
  const text = `${unchanged} Stash these files, or commit or discard them, then ${again} again.`;
  return { title: `Your changes conflict with ${name}`, text, files, filesTruncated, next: "stash" };
}

const hasMoved = (name: string): Problem => ({
  title: `${name} has changed in the meantime`,
  text: "Nothing was changed here. Look at the graph, then try again.",
});
