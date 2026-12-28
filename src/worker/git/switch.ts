import type { AppError, Done, RemoteBranch, Switched, SwitchTarget } from "../../protocol";
import { AppFailure } from "../errors";
import { changeFiles, writeGit, type Limits } from "./change";
import { findRef, fullName, readObjectId, requireNewName, requireValidName } from "./refName";
import type { Repo } from "./repo";
import { readPlace, runOnFiles, type Place } from "./workingTree";
import { findCheckout } from "./worktree";

/** Where HEAD goes: to a branch that is there already, to a new one, or to a commit. */
type Goal = { kind: "branch" | "new" | "detached"; name: string; commit: string };

/**
 * Takes HEAD and the files to `target`. Changes that are not committed come along; when one is in the way, nothing
 * happens.
 */
export async function switchTo(repo: Repo, target: SwitchTarget, limits: Limits): Promise<Switched> {
  const { deadline, signal } = limits;
  return changeFiles(repo, limits, async (): Promise<Switched> => {
    switch (target.kind) {
      case "branch": {
        await requireValidName(repo, "branch", target.name, signal);
        const found = await findRef(repo, fullName("branch", target.name), signal);
        if (found?.objectId !== target.objectId) return { kind: "moved" };
        return switchToBranch(repo, target.name, found, limits);
      }
      case "remoteBranch": {
        const { remote, branch, commit } = target;
        await requireValidName(repo, "branch", `${remote}/${branch}`, signal);
        if ((await findRef(repo, remoteRef(target), signal))?.objectId !== commit) return { kind: "moved" };
        const local = await findRef(repo, fullName("branch", branch), signal);
        if (local) {
          const switched = await switchToBranch(repo, branch, local, limits);
          return switched.kind === "switched" && local.objectId !== commit ? { ...switched, differs: true } : switched;
        }
        await requireNewName(repo, "branch", branch, { signal });
        const done = await go(repo, { kind: "new", name: branch, commit }, limits);
        return { kind: "switched", ...both(done, await follow(repo, target, deadline)) };
      }
      case "tag": {
        await requireValidName(repo, "tag", target.name, signal);
        const found = await findRef(repo, fullName("tag", target.name), signal);
        if (found?.objectId !== target.objectId) return { kind: "moved" };
        const commit = await readObjectId(repo, `${target.objectId}^{commit}`, signal);
        return { kind: "switched", ...(await go(repo, { kind: "detached", name: target.name, commit }, limits)) };
      }
      case "commit": {
        const { commit } = target;
        return { kind: "switched", ...(await go(repo, { kind: "detached", name: commit, commit }, limits)) };
      }
      case "newBranch": {
        const { name, commit } = target;
        await requireNewName(repo, "branch", name, { signal });
        return { kind: "switched", ...(await go(repo, { kind: "new", name, commit }, limits)) };
      }
      default: {
        const _exhaustive: never = target;
        return _exhaustive;
      }
    }
  });
}

const remoteRef = ({ remote, branch }: RemoteBranch) => `refs/remotes/${remote}/${branch}`;

async function switchToBranch(
  repo: Repo,
  branch: string,
  { objectId: commit, symref }: { objectId: string; symref: string },
  limits: Limits,
): Promise<Switched> {
  // A symbolic branch only stands for another one, and that is where HEAD ends then.
  const name = symref.startsWith("refs/heads/") ? symref.slice("refs/heads/".length) : branch;
  // Git takes these two for the branch before and for HEAD.
  if (name === "-" || name === "@") {
    const message = `Git cannot switch to a branch with the name ${name}. Rename it first.`;
    throw new AppFailure({ code: "invalid_name", message }, "a name with another meaning");
  }
  if ((await readPlace(repo, limits.signal)).branch === name) return { kind: "switched" };
  const path = await findCheckout(repo, name, limits.signal);
  // In this worktree it can only be a rebase or a bisect. Git itself refuses to leave a rebase, and lets a bisect go on.
  if (path !== null && path !== repo.cwd) return { kind: "elsewhere", path };
  return { kind: "switched", ...(await go(repo, { kind: "branch", name, commit }, limits)) };
}

async function go(repo: Repo, goal: Goal, { deadline, signal }: Limits): Promise<Done> {
  const isDone = ({ branch, commit }: Place) =>
    branch === (goal.kind === "detached" ? null : goal.name) &&
    // A new branch can have the name of the one that still waits for its first commit.
    (goal.kind === "branch" || commit === goal.commit);
  const place = await readPlace(repo, signal);
  if (isDone(place)) return {};
  const argv = [
    "switch",
    // The user can have configured all of these. The last one keeps ignored files, which Git overwrites otherwise.
    ...["--quiet", "--no-guess", "--no-recurse-submodules", "--no-progress", "--no-overwrite-ignore"],
    ...(goal.kind === "new" ? ["--no-track", "--create", goal.name] : []),
    ...(goal.kind === "detached" ? ["--detach"] : []),
    ...(goal.kind === "branch" ? ["--", goal.name] : [goal.commit]),
  ];
  const refs = [
    ...(place.commit === null ? [] : ["option no-deref", `verify HEAD ${place.commit}`]),
    ...(goal.kind === "new" ? [`create ${fullName("branch", goal.name)} ${goal.commit}`] : []),
  ];
  return runOnFiles(repo, { argv, commit: goal.commit, refs, isDone }, deadline);
}

/**
 * Makes the new local branch follow the remote one. Not a part of the switch: Git would refuse some links only after it
 * has changed the files.
 */
async function follow(repo: Repo, target: RemoteBranch, deadline: number): Promise<Done> {
  const { remote, branch } = target;
  try {
    await writeGit(repo, ["branch", `--set-upstream-to=${remoteRef(target)}`, "--", branch], { deadline });
    return {};
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    const message = cause.error.unsettled
      ? `It is not known whether ${branch} follows ${remote}/${branch}.`
      : `Git could not make ${remote}/${branch} the upstream of ${branch}.`;
    return { warning: { ...cause.error, message } };
  }
}

function both({ warning: first }: Done, { warning: second }: Done): Done {
  if (!first || !second) return first || second ? { warning: first ?? second } : {};
  const join = (key: "message" | "detail", separator: string) =>
    [first[key], second[key]].filter(Boolean).join(separator);
  const warning: AppError = { ...first, message: join("message", " "), detail: join("detail", "\n\n") };
  return { warning };
}
