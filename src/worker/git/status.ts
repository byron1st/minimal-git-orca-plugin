import type { Head } from "../../protocol";
import { readGit, type Repo } from "./repo";

/** Reads where HEAD is and how many files of the current worktree have uncommitted changes. */
export async function readStatus(repo: Repo, signal?: AbortSignal): Promise<{ head: Head; changedFiles: number }> {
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
  let changedFiles = 0;
  for (const record of output.split("\0")) {
    if (record.startsWith("# branch.oid ")) commit = record.slice("# branch.oid ".length);
    else if (record.startsWith("# branch.head ")) name = record.slice("# branch.head ".length);
    else if (/^[1u?] /.test(record)) changedFiles++;
  }

  if (commit === "(initial)") return { head: { kind: "unborn", name }, changedFiles };
  if (name === "(detached)") return { head: { kind: "detached", commit }, changedFiles };
  return { head: { kind: "branch", name, commit }, changedFiles };
}
