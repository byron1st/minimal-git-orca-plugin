import type { Committed, Head } from "../../protocol";
import { AppFailure } from "../errors";
import { afterChange, changeFiles, type Limits } from "./change";
import { stagedOf, tokenOf } from "./changes";
import { hasIdentity, NO_RECURSE } from "./history";
import { isBusy, readOperation } from "./operation";
import { readGit, type Repo } from "./repo";
import type { Tracked } from "./status";
import { lateFailure, readPlace, runHistory, type Place } from "./workingTree";

/**
 * What Git says stays in English, and the rest is that of the user: a hook that reads files with `LC_ALL=C` fails at the
 * first letter that is not ASCII.
 */
const MESSAGES_ONLY = { LC_ALL: "", LC_MESSAGES: "C", LANGUAGE: "" };

const placeOf = (head: Head): Place => ({
  branch: head.kind === "detached" ? null : head.name,
  commit: head.kind === "unborn" ? null : head.commit,
});

/** Commits what is staged, if that and HEAD are as in `token`. The hooks and the signature are those of the user. */
export function commitStaged(
  repo: Repo,
  { token, branch, message }: { token: string; branch: string | null; message: string },
  limits: Limits,
): Promise<Committed> {
  return changeFiles(repo, limits, async () => {
    const canCommit = await hasIdentity(repo, limits.signal);
    // Last of all, because Git commits whatever is staged by then.
    const { summary, status } = await readOperation(repo, limits.signal);
    if (isBusy(summary)) return { kind: "busy" };
    const before = placeOf(status.head);
    // The list with the token can be newer than the branch that the panel shows.
    if (before.branch !== branch) return { kind: "moved", head: true };
    if (tokenOf(status) !== token) return { kind: "moved" };
    const staged = stagedOf(status.tracked);
    if (staged.length === 0) return { kind: "nothing" };
    if (!canCommit) return { kind: "noIdentity" };
    // `whitespace` keeps the lines that start with `#`. No `LITERAL_PATHS`, because a hook would inherit it.
    const argv = [...NO_RECURSE, "commit", "--quiet", "--cleanup=whitespace", "-F", "-"];
    const command = { argv, stdin: message, env: MESSAGES_ONLY, noBefore: true } as const;
    const { failure, exitCode, stderr } = await runHistory(repo, command, limits.deadline);
    if (failure?.error.unsettled) throw failure;
    const place = await (failure ? afterChange(readPlace(repo)) : readPlace(repo).catch(() => null));
    if (failure && failure.error.code === "git_failed" && place?.commit === before.commit) {
      // Git ends with 128 when it fails itself, and with 1 when a hook did. These two are the exceptions.
      const isHook = exitCode === 1 && !/^(error: Error building trees|Aborting commit due to empty )/m.test(stderr);
      return { kind: "refused", ...(isHook && { isHook }), detail: failure.error.detail };
    }
    const files = place && (await readCommitted(repo, before, place).catch(() => null));
    // Git says this when another commit was faster, which is then the one at HEAD.
    if (failure?.error.detail?.includes("cannot lock ref")) throw failure;
    if (failure && !files) {
      if (place?.commit === before.commit) throw failure;
      throw new AppFailure({ ...failure.error, unsettled: true }, `${failure.message}, and HEAD has moved`);
    }
    return {
      kind: "done",
      files: files ? files.count : staged.length,
      ...(files && !isSame(files.changes, staged) && { isChanged: true }),
      ...(failure && lateFailure(failure)),
    };
  });
}

/** A path, its mode and its hash. */
type CommittedChange = [path: string, mode: string, hash: string];

/** What the commit at `place` has in it, or null when it is not one that was made on `before`. */
async function readCommitted(
  repo: Repo,
  before: Place,
  { branch, commit }: Place,
): Promise<{ count: number; changes: CommittedChange[] } | null> {
  if (!commit || commit === before.commit || branch !== before.branch) return null;
  const parents = (await readGit(repo, ["rev-list", "--parents", "-n", "1", commit, "--"])).trim().split(" ").slice(1);
  if ((parents[0] ?? null) !== before.commit) return null;
  const options = ["-r", "--root", "--no-commit-id", "--raw", "--no-abbrev", "-z", "--find-renames=100%"];
  const output = await readGit(repo, ["diff-tree", ...options, "--ignore-submodules=none", commit, "--"]);
  const fields = output.split("\0");
  const changes: CommittedChange[] = [];
  let count = 0;
  // `:<mode before> <mode> <hash before> <hash> <letter>` and a path, or two of them for a rename.
  for (let at = 0; fields[at]?.startsWith(":"); count++) {
    const [, mode, , hash, letter] = fields[at].split(" ");
    const isRename = letter.startsWith("R");
    if (isRename) changes.push([fields[at + 1], "000000", hash.replace(/./g, "0")]);
    changes.push([fields[at + (isRename ? 2 : 1)], mode, hash]);
    at += isRename ? 3 : 2;
  }
  return { count, changes };
}

function isSame(changes: CommittedChange[], staged: Tracked[]): boolean {
  const keys = new Set(changes.map((change) => change.join("\0")));
  return (
    keys.size === staged.length &&
    staged.every(({ path, modes, hash }) => keys.has([path, modes.index, hash].join("\0")))
  );
}
