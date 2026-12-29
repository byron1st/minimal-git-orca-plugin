import type { UpdateInput, Updated } from "../../protocol";
import { AppFailure } from "../errors";
import { changeFiles, timeToChange, writeGit, type Limits } from "./change";
import { findRef, fullName, readObjectId, requireValidName } from "./refName";
import { upstreamBranch } from "./refs";
import { requireRemote } from "./remote";
import { readGit, runRemoteGit, type Repo } from "./repo";
import { isBusy, readOperation } from "./operation";
import { readPlace, runOnFiles } from "./workingTree";
import { findCheckout } from "./worktree";

/** What a request still needs when its fetch was stopped, so that it can answer with what is known. */
const ANSWER_MS = 3_000;

/**
 * Fetches the upstream of a branch and takes the branch there, if it has no commits of its own. Only for the current
 * branch does that change files.
 */
export async function updateBranch(
  repo: Repo,
  { name, objectId, upstream }: Omit<UpdateInput, "workspaceId">,
  limits: Limits,
): Promise<Updated> {
  const { deadline, signal } = limits;
  return changeFiles(repo, limits, async (): Promise<Updated> => {
    await requireValidName(repo, "branch", name, signal);
    const ref = fullName("branch", name);
    const found = await readTracking(repo, ref, signal);
    const isSeen =
      found?.commit === objectId &&
      found.remote === upstream.remote &&
      upstreamBranch(found.remoteRef) === upstream.branch;
    if (!isSeen) return { kind: "moved" };
    const { remote, remoteRef, trackingRef, symref } = found;
    if (symref) {
      const message = `${name} only stands for ${symref.replace(/^refs\/heads\//, "")}. Update that branch instead.`;
      throw new AppFailure({ code: "git_failed", message }, "the branch is a symbolic ref");
    }
    // `.` is this repository: the upstream is another local branch.
    if (remote !== ".") await requireRemote(repo, remote, signal);

    const isCurrent = (await readPlace(repo, signal)).branch === name;
    const path = await findCheckout(repo, name, signal);
    if (path !== null && path !== repo.cwd) return { kind: "elsewhere", path };
    // Rebase and bisect detach HEAD, so the branch of this worktree is the one those notes still name.
    if ((isCurrent || path === repo.cwd) && isBusy((await readOperation(repo, signal)).summary)) {
      return { kind: "busy" };
    }
    if (path !== null && !isCurrent) {
      const message = `A rebase or a bisect of ${name} is not finished in this worktree. End it in a terminal first.`;
      throw new AppFailure({ code: "ref_checked_out", message }, "this worktree has an operation on the branch");
    }

    // The record of the remote branch follows it anywhere. One that is a local branch or tag stays as it is.
    const isRecorded = remote !== "." && trackingRef.startsWith("refs/remotes/");
    // Any other fetch in this worktree overwrites FETCH_HEAD, so that is only for a remote branch without a record.
    const readUpstream = () => readObjectId(repo, isRecorded || remote === "." ? trackingRef : "FETCH_HEAD");
    // Not into the branch itself: someone can switch to it while the objects arrive, and Git only looks for that before.
    const refspecs = [remoteRef, ...(isRecorded ? [`+${remoteRef}:${trackingRef}`] : [])];
    const argv = [
      // Without a look at forced updates, Git takes every update for one that loses nothing.
      ...["fetch", "--show-forced-updates", "--no-recurse-submodules", "--no-prune", "--no-prune-tags", "--no-tags"],
      ...["--refmap=", "--", remote, ...refspecs],
    ];
    try {
      await runRemoteGit(repo, argv, { timeoutMs: timeToChange(deadline - ANSWER_MS) });
    } catch (cause) {
      if (!(cause instanceof AppFailure)) throw cause;
      if (!/couldn't find remote ref/.test(cause.error.detail ?? "")) throw cause;
      const message = `${remote} does not have ${upstream.branch} anymore.`;
      throw new AppFailure({ ...cause.error, message }, cause.message);
    }

    // A fetch can take long enough for someone to commit, or to go to another branch.
    const [commit, place, now] = await Promise.all([readUpstream(), readPlace(repo), findRef(repo, ref)]);
    if (now?.objectId !== objectId || (place.branch === name) !== isCurrent) return { kind: "moved" };
    const [ahead, behind] = await countBoth(repo, objectId, commit);
    if (behind === 0) return { kind: "upToDate" };
    if (!isCurrent) {
      if (ahead > 0) return { kind: "diverged", ahead, behind };
      if ((await findCheckout(repo, name)) !== null) return { kind: "moved" };
      await writeGit(repo, ["update-ref", "-m", "fetch: fast-forward", ref, commit, objectId], { deadline });
      return { kind: "updated" };
    }
    try {
      const done = await runOnFiles(
        repo,
        {
          argv: [
            ...["-c", "advice.diverging=false"],
            // Options for this branch alone, which can name a strategy that merges in spite of `--ff-only`. Not with
            // `-c`: the name of a branch can have a `=`.
            `--config-env=branch.${name}.mergeOptions=NO_OPTIONS`,
            ...["merge", "--quiet", "--ff-only", "--strategy=ort"],
            // The user can have configured the opposite of these.
            ...["--no-autostash", "--no-squash", "--no-stat", "--no-progress", "--no-overwrite-ignore", commit],
          ],
          env: { NO_OPTIONS: "" },
          commit,
          refs: [`update HEAD ${commit} ${objectId}`],
          isDone: (place) => place.branch === name && place.commit === commit,
        },
        deadline,
      );
      return { kind: "updated", ...done };
    } catch (cause) {
      const detail = cause instanceof AppFailure ? cause.error.detail : undefined;
      if (!detail || !/Not possible to fast-forward|refusing to merge unrelated histories/.test(detail)) throw cause;
      return { kind: "diverged", ahead, behind, detail };
    }
  });
}

/** Where a local branch is, and what it follows; null when there is no such branch, or when it follows nothing. */
async function readTracking(repo: Repo, ref: string, signal?: AbortSignal) {
  const format = [
    "%(refname)",
    "%(objectname)",
    "%(upstream)",
    "%(upstream:remotename)",
    "%(upstream:remoteref)",
    "%(symref)",
  ];
  const output = await readGit(repo, ["for-each-ref", `--format=${format.join("%00")}`, ref], { signal });
  const [line = ""] = output.split("\n");
  const [found, commit, trackingRef, remote, remoteRef, symref] = line.split("\0");
  return found === ref && trackingRef ? { commit, trackingRef, remote, remoteRef, symref } : null;
}

/** The commits that only the branch has, and those that only its upstream has. */
async function countBoth(repo: Repo, commit: string, upstream: string): Promise<[ahead: number, behind: number]> {
  const output = await readGit(repo, ["rev-list", "--left-right", "--count", `${commit}...${upstream}`, "--"]);
  const [ahead, behind] = output.trim().split("\t").map(Number);
  return [ahead, behind];
}
