import type { ConflictFile, ConflictKind, Head } from "../../protocol";
import { digest } from "./digest";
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
  /** The number of files, conflicts and untracked files included. */
  changedFiles: number;
  /** Paths. One with a slash at the end is another repository. */
  untracked: string[];
  conflicts: ConflictFile[];
  /** The tracked files with changes, without the conflicts. */
  tracked: Tracked[];
  /** Stands for all files with changes and what is staged of them, but not for what is on disk. */
  files: string;
};

export type Tracked = {
  path: string;
  /** What is staged, and how the disk differs from that: two letters of `git help status`, or a dot. */
  staged: string;
  unstaged: string;
  /** Six octal digits, all zero when there is nothing. */
  modes: { head: string; index: string; disk: string };
  /** That of what is staged. */
  hash: string;
  /** Another commit is checked out in the submodule. */
  hasNewCommit: boolean;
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
      // Every file of a new folder counts, whatever the user configured.
      "-c",
      "status.showUntrackedFiles=all",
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
  const untracked: string[] = [];
  const conflicts: Status["conflicts"] = [];
  const tracked: Status["tracked"] = [];
  const records = output.split("\0");
  for (const record of records) {
    if (record.startsWith("# branch.oid ")) commit = record.slice("# branch.oid ".length);
    else if (record.startsWith("# branch.head ")) name = record.slice("# branch.head ".length);
    else if (record.startsWith("? ")) untracked.push(record.slice(2));
    // The number of fields before the path is that of `git help status`.
    else if (record.startsWith("1 ")) {
      // `1 XY sub mH mI mW hH hI path`: `sub` starts with `S` for a submodule, and `C` stands for another commit.
      const [, [staged, unstaged], sub, head, index, disk, , hash] = record.split(" ", 8);
      const isSubmodule = sub.startsWith("S");
      tracked.push({
        path: porcelainPath(record, 8),
        staged,
        unstaged,
        modes: { head, index, disk },
        hash,
        hasNewCommit: sub[1] === "C",
        isUnstaged: unstaged !== ".",
        isSubmodule,
        isSubmoduleOnly: isSubmodule && staged === ".",
      });
    } else if (record.startsWith("u ")) {
      conflicts.push({ path: porcelainPath(record, 10), kind: CONFLICT[record.slice(2, 4)] ?? "bothModified" });
    }
  }
  const changedFiles = untracked.length + conflicts.length + tracked.length;
  // The other records are about the branch.
  const files = digest(records.filter((record) => !record.startsWith("# ")));
  const rest = { changedFiles, untracked, conflicts, tracked, files };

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
