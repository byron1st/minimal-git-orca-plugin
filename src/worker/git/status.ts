import type { ConflictFile, ConflictKind, Head } from "../../protocol";
import { readGit, type Repo } from "./repo";

const CONFLICT: Record<string, ConflictKind> = {
  DD: "bothDeleted",
  AU: "addedByUs",
  UD: "deletedByThem",
  UA: "addedByThem",
  DU: "deletedByUs",
  AA: "bothAdded",
  UU: "bothModified",
};

export type Status = {
  head: Head;
  /** The number of entries, conflicts and untracked files included. */
  changedFiles: number;
  untrackedFiles: number;
  conflicts: ConflictFile[];
  /** The tracked files with changes, without the conflicts. */
  tracked: Tracked[];
};

export type Tracked = {
  path: string;
  /** Something in it is not in the index. */
  isUnstaged: boolean;
  isSubmodule: boolean;
  /**
   * A submodule with nothing staged: another commit is checked out in it, or files in it have changed. Git merges and
   * rebases as it is, and no stash takes it.
   */
  isSubmoduleOnly: boolean;
};

/** Reads where HEAD is and which files of the current worktree have uncommitted changes. */
export async function readStatus(repo: Repo, signal?: AbortSignal): Promise<Status> {
  const output = await readGit(
    repo,
    [
      // As configuration and not as options, because only configuration reaches the status that Git runs in submodules.
      // A new folder counts as one entry, whatever the user configured.
      "-c",
      "status.showUntrackedFiles=normal",
      // Looking for renames reads old file contents, which a partial clone would fetch from its remote.
      "-c",
      "status.renames=false",
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--no-ahead-behind",
    ],
    { signal },
  );
  let commit = "";
  let name = "";
  let untrackedFiles = 0;
  const conflicts: Status["conflicts"] = [];
  const tracked: Status["tracked"] = [];
  for (const record of output.split("\0")) {
    if (record.startsWith("# branch.oid ")) commit = record.slice("# branch.oid ".length);
    else if (record.startsWith("# branch.head ")) name = record.slice("# branch.head ".length);
    else if (record.startsWith("? ")) untrackedFiles++;
    // The number of fields before the path is that of `git help status`.
    else if (record.startsWith("1 ")) {
      // `1 XY sub …`: X is what is staged, and `sub` starts with `S` for a submodule.
      const isSubmodule = record[5] === "S";
      tracked.push({
        path: porcelainPath(record, 8),
        isUnstaged: record[3] !== ".",
        isSubmodule,
        isSubmoduleOnly: isSubmodule && record[2] === ".",
      });
    } else if (record.startsWith("u ")) {
      conflicts.push({ path: porcelainPath(record, 10), kind: CONFLICT[record.slice(2, 4)] ?? "bothModified" });
    }
  }
  const changedFiles = untrackedFiles + conflicts.length + tracked.length;
  const rest = { changedFiles, untrackedFiles, conflicts, tracked };

  if (commit === "(initial)") return { head: { kind: "unborn", name }, ...rest };
  if (name === "(detached)") return { head: { kind: "detached", commit }, ...rest };
  return { head: { kind: "branch", name, commit }, ...rest };
}

/** The path of a porcelain v2 record, after `fields` space-separated tokens. */
export function porcelainPath(record: string, fields: number): string {
  let at = 0;
  for (let n = 0; n < fields; n++) {
    const next = record.indexOf(" ", at);
    if (next === -1) return "";
    at = next + 1;
  }
  return record.slice(at);
}
