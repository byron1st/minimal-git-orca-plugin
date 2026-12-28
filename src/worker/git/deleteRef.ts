import type { DeleteInput, Deletion, Done, RefAt, Result } from "../../protocol";
import { AppFailure } from "../errors";
import { changeRepo, writeGit, type Limits } from "./change";
import { deleteOnRemote } from "./push";
import { fullName, requireValidName } from "./refName";
import { readGit, type Repo } from "./repo";
import { findCheckout } from "./worktree";

type Kind = DeleteInput["kind"];

/**
 * Deletes a branch or a tag on the remote, on this machine, or both: then first on the remote, and here only when that
 * has worked. `settle` turns a failure into a `Result`.
 */
export async function deleteRef(
  repo: Repo,
  { kind, local, remote }: Pick<DeleteInput, "kind" | "local" | "remote">,
  { deadline, signal }: Limits,
  settle: <T>(run: () => Promise<T>) => Promise<Result<T>>,
): Promise<Deletion> {
  return changeRepo(repo, { deadline, signal }, async () => {
    // Before the remote is touched, so that what cannot work here does not end halfway.
    if (local) await requireDeletable(repo, kind, local, signal);
    if (remote) {
      await requireValidName(repo, kind, remote.name, signal);
      const outcome = await deleteOnRemote(repo, { ...remote, ref: fullName(kind, remote.name) }, deadline);
      if (outcome === "not there") return { kind: "notOnRemote" };
    }
    if (!local) return { kind: "deleted" };
    if (!remote) return { kind: "deleted", ...(await deleteLocal(repo, kind, local, deadline)) };
    const deleted = await settle(async () => {
      // The remote can take long, and someone can have checked the branch out in the meantime.
      if (kind === "branch") await requireUnused(repo, local.name);
      return deleteLocal(repo, kind, local, deadline);
    });
    return deleted.ok ? { kind: "deleted", ...deleted.value } : { kind: "keptHere", error: deleted.error };
  });
}

/** Rejects when the ref is not the one that the user saw, or when a worktree needs it. */
export async function requireDeletable(
  repo: Repo,
  kind: Kind,
  { name, objectId }: RefAt,
  signal?: AbortSignal,
): Promise<void> {
  await requireValidName(repo, kind, name, signal);
  const current = await readGit(
    repo,
    ["rev-parse", "--verify", "--quiet", fullName(kind, name)],
    { signal },
    // 1 means that there is none.
    ({ exitCode }) => exitCode === 1,
  );
  if (current.trim() !== objectId) throw hasChanged(kind, name, current === "");
  if (kind === "branch") await requireUnused(repo, name, signal);
}

/** Rejects when a worktree needs the branch. */
async function requireUnused(repo: Repo, name: string, signal?: AbortSignal): Promise<void> {
  const checkout = await findCheckout(repo, name, signal);
  if (checkout === null) return;
  throw new AppFailure(
    { code: "ref_checked_out", message: `${name} is in use in ${checkout}.` },
    "a worktree uses the branch",
  );
}

async function deleteLocal(repo: Repo, kind: Kind, { name, objectId }: RefAt, deadline: number): Promise<Done> {
  // Not `git branch -D`, which deletes whatever the branch has become. This compares and deletes in one step. A ref that
  // stands for another one goes itself, not that other one.
  try {
    await writeGit(repo, ["update-ref", "--no-deref", "-d", fullName(kind, name), objectId], { deadline });
  } catch (cause) {
    const detail = cause instanceof AppFailure ? cause.error.detail : undefined;
    if (detail && /but expected|unable to resolve reference/.test(detail)) throw hasChanged(kind, name, false);
    throw cause;
  }
  if (kind === "tag") return {};
  // Otherwise the next branch of this name would get the upstream of this one.
  try {
    await writeGit(repo, ["config", "--local", "--remove-section", `branch.${name}`], { deadline });
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    if (/no such section/i.test(cause.error.detail ?? "")) return {};
    const message = cause.error.unsettled
      ? `It is not known whether the upstream setting of ${name} is still in the Git config.`
      : `If ${name} had an upstream setting, that is still in the Git config.`;
    return { warning: { ...cause.error, message } };
  }
  return {};
}

function hasChanged(kind: Kind, name: string, isGone: boolean): AppFailure {
  const message = isGone
    ? `The local ${kind} ${name} does not exist anymore.`
    : `The local ${kind} ${name} has moved since you checked it.`;
  return new AppFailure({ code: "lease_stale", message }, `the ${kind} has changed`);
}
