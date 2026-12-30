import type { ConflictKind, ConflictSide, OperationStep } from "../../protocol";
import { AppFailure } from "../errors";
import { afterChange, changeFiles, type Limits } from "./change";
import { SUBMODULE } from "./inTheWay";
import { readOperation } from "./operation";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";
import { runHistory } from "./workingTree";

type Version = "ours" | "theirs";

/** The sides that have the file. */
const VERSIONS: Record<ConflictKind, Version[]> = {
  bothModified: ["ours", "theirs"],
  bothAdded: ["ours", "theirs"],
  deletedByThem: ["ours"],
  addedByUs: ["ours"],
  deletedByUs: ["theirs"],
  addedByThem: ["theirs"],
  bothDeleted: [],
};

/** Marks a file resolved: as it is on disk, or with the version of one side. */
export async function resolveConflict(
  repo: Repo,
  { token, path, side }: { token: string; path: string; side?: ConflictSide },
  limits: Limits,
): Promise<OperationStep> {
  return changeFiles(repo, limits, async () => {
    const before = await readOperation(repo, limits.signal);
    const conflict = before.conflicts.find((file) => file.path === path);
    if (before.token !== token || !conflict) return { kind: "moved" };
    const git = async (argv: string[], deadline: number) => {
      const { failure } = await runHistory(repo, { argv, env: LITERAL_PATHS, noBefore: true }, deadline);
      if (failure) throw failure;
    };
    const run = (argv: string[], deadline: number) => git([...argv, "--", path], deadline);
    // Without `--force`, Git stages a tracked file in an ignored folder and then fails.
    const add = (deadline: number) => run(["add", "--force"], deadline);

    const versions = VERSIONS[conflict.kind];
    if (side === undefined) {
      // This also takes note of a file that was deleted by hand.
      await add(limits.deadline);
    } else if (side === "delete" && versions.length < 2) {
      await run(["rm", "--quiet"], limits.deadline);
    } else {
      const version = side === "keep" && versions.length === 1 ? versions[0] : versions.find((each) => each === side);
      if (!version) {
        const message = "This file has no such version to choose. Nothing was changed.";
        throw new AppFailure({ code: "git_failed", message }, `no ${side} for ${conflict.kind}`);
      }
      const commit = await readSubmoduleSide(repo, path, version, limits.signal);
      if (commit !== null) {
        // `checkout` leaves a submodule as it is, and `add` would record what is checked out in it: the other side.
        await git(["update-index", "--add", "--cacheinfo", `${SUBMODULE},${commit},${path}`], limits.deadline);
      } else {
        await run(["checkout", "--quiet", `--${version}`], limits.deadline);
        // The file has changed by now, so this is not left out when the answer is due.
        await add(Infinity);
      }
    }
    const after = await afterChange(readOperation(repo));
    return { kind: after.summary ? "stopped" : "done" };
  });
}

/** The commit that a side of a conflict has for a submodule, or null when that side has a file there. */
async function readSubmoduleSide(repo: Repo, path: string, version: Version, signal?: AbortSignal) {
  // `mode hash stage`, a tab, and the path. Stage 2 is ours, stage 3 theirs.
  const output = await readGit(repo, ["ls-files", "--stage", "-z", "--", path], { signal, env: LITERAL_PATHS });
  const stage = version === "ours" ? "2" : "3";
  const entry = output
    .split("\0")
    .map((record) => record.split("\t")[0].split(" "))
    .find(([, , at]) => at === stage);
  return entry && entry[0] === SUBMODULE ? entry[1] : null;
}
