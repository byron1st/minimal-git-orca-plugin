import type { AppError, Done, StashEntry, StashList, StashPlace, StashResult, StashSeen } from "../../protocol";
import { MAX_CHANGED_FILES } from "../../protocol";
import { AppFailure } from "../errors";
import { fitting, mapBatches, RESPONSE_BUDGET } from "./budget";
import { afterChange, both, changeFiles, orUnsettled, timeToChange, type Limits } from "./change";
import {
  findHiddenEdits,
  findInTheWay,
  HIDDEN_EDITS,
  onDisk,
  readIndex,
  refuseFiles,
  type IndexEntry,
} from "./inTheWay";
import { isBusy, readHistoryCommits, readOperation, readStashIndex } from "./operation";
import { findRef, fullName, requireNewName } from "./refName";
import { BASE_ENV, readGit, runGit, type Repo } from "./repo";
import { porcelainPath } from "./status";
import {
  explainFailure,
  filesInTheWay,
  firstOf,
  keepSubmodules,
  readChanges,
  readPlace,
  runHistory,
  warningOf,
  type Ran,
} from "./workingTree";
import { follow, movedFolders, readMovedFolders } from "./written";

export async function listStashes(repo: Repo, signal?: AbortSignal): Promise<StashList> {
  // %gs is the reflog subject, which only the walk of `git stash list` fills in. The same walk lists the tracked files
  // of each stash: those that differ from its first parent.
  const options = [
    ...["-z", "--name-only", "--no-renames", "--ignore-submodules=none", "--diff-merges=first-parent"],
    ...["--no-show-signature", "--encoding=UTF-8", "--format=%x00%H%x00%ct%x00%P%x00%gs"],
  ];
  const stashes = parseLog(await readGit(repo, ["stash", "list", ...options], { signal }), 4);
  // The untracked files are in a third parent, a commit without parents.
  const thirds = stashes.flatMap(({ fields: [, , parents] }) => parents.split(" ")[2] ?? []);
  const logs = await mapBatches(thirds, (batch) => {
    const log = ["log", "--no-walk=unsorted", "--root", "-z", "--name-only", "--no-renames"];
    return readGit(repo, [...log, "--no-show-signature", "--format=%x00%H", ...batch, "--"], { signal });
  });
  const untracked = new Map(logs.flatMap((log) => parseLog(log, 1)).map(({ fields: [hash], paths }) => [hash, paths]));
  // Several stashes can start at the same commit.
  const bases = [...new Set(stashes.map(({ fields: [, , parents] }) => parents.split(" ")[0]).filter(Boolean))];
  const commits = (await mapBatches(bases, (batch) => readHistoryCommits(repo, batch, signal))).flat();
  const subjects = new Map(commits.map(({ hash, subject }) => [hash, subject]));

  const entries = stashes.map(({ fields: [hash, at, parents, message], paths }, index): StashEntry => {
    const branch = /^(?:WIP on|On) ([^:]+):/.exec(message)?.[1];
    const [base, , third] = parents.split(" ");
    const files = [...new Set([...paths, ...(untracked.get(third) ?? [])])].sort();
    return {
      index,
      hash,
      message,
      branch: branch === undefined || branch === "(no branch)" ? null : branch,
      base: { hash: base, subject: subjects.get(base) ?? "" },
      at: Number(at),
      files: files.slice(0, MAX_CHANGED_FILES),
      fileCount: files.length,
      ...(files.length > MAX_CHANGED_FILES && { filesTruncated: true as const }),
    };
  });
  const count = fitting(entries, RESPONSE_BUDGET);
  return { entries: entries.slice(0, count), ...(count < entries.length && { truncated: true as const }) };
}

/**
 * What `git log -z --name-only` prints with a format that starts with `%x00`: for each commit an empty part, its
 * `count` fields and then its paths, the first of them after a newline.
 */
function parseLog(output: string, count: number): { fields: string[]; paths: string[] }[] {
  const parts = output.split("\0");
  const commits: { fields: string[]; paths: string[] }[] = [];
  let at = 0;
  while (at + count < parts.length) {
    const fields = parts.slice(at + 1, at + 1 + count);
    const paths: string[] = [];
    // No path is empty.
    for (at += 1 + count; at < parts.length && parts[at] !== ""; at++) {
      paths.push(paths.length === 0 ? parts[at].replace(/^\n/, "") : parts[at]);
    }
    commits.push({ fields, paths });
  }
  return commits;
}

export async function saveStash(
  repo: Repo,
  { message, includeUntracked }: { message: string; includeUntracked: boolean },
  limits: Limits,
): Promise<StashResult> {
  return changeFiles(repo, limits, async (): Promise<StashResult> => {
    if (isBusy((await readOperation(repo, limits.signal)).summary)) return { kind: "busy" };
    const index = await readIndex(repo, limits.signal);
    refuseFiles(await findHiddenEdits(repo, index, null, limits.signal), HIDDEN_EDITS);
    const [newest] = await readStashIndex(repo, limits.signal);
    const argv = [
      ...["stash", "push", "--quiet"],
      ...(includeUntracked ? ["--include-untracked"] : []),
      ...(message.trim() === "" ? [] : ["-m", message]),
    ];
    const ran = await runHistory(repo, { argv }, limits.deadline);
    const { failure, stderr } = ran;
    if (failure?.error.unsettled) throw failure;
    const [now] = await afterChange(readStashIndex(repo));
    // Not the number of entries: another worktree can drop one of this shared list at the same time.
    const isSaved = now !== undefined && now.hash !== newest?.hash;
    if (!failure) return isSaved ? { kind: "done", ...warningOf(stderr) } : { kind: "nothing" };
    if (!isSaved) throw await explainFailure(repo, { ...ran, failure });
    // Git saves first and then takes the changes out of the files.
    const warning: AppError = {
      code: failure.error.code,
      message:
        "The stash was saved, but Git could not clean up all of the files. Look at git status in a terminal before you go on.",
      detail: failure.error.detail,
    };
    return { kind: "done", warning };
  });
}

export async function applyStash(
  repo: Repo,
  seen: StashSeen & StashPlace & { drop: boolean },
  limits: Limits,
): Promise<StashResult> {
  return changeFiles(repo, limits, async (): Promise<StashResult> => {
    if (isBusy((await readOperation(repo, limits.signal)).summary)) return { kind: "busy" };
    if (!(await stillSeen(repo, seen, limits.signal))) return { kind: "moved" };
    if (!(await isAtPlace(repo, seen, limits.signal))) return { kind: "moved", head: true };
    const { written, restored, inTheWay } = await planStash(repo, seen.hash, false, limits.signal);
    if (inTheWay.length > 0) return { kind: "overlap", ...firstOf(inTheWay) };
    // By its hash: the numbers can change at any time, because all worktrees share the list.
    const argv = ["stash", "apply", "--quiet", seen.hash];
    const ran = await runHistory(repo, { argv, arriving: { tree: seen.hash, paths: written } }, limits.deadline);
    const { failure, stderr } = ran;
    if (failure?.error.unsettled) throw failure;
    const { conflicts } = await afterChange(readOperation(repo));
    if (conflicts.length > 0 && !lacksUntracked(stderr)) return { kind: "stopped", kept: true };
    if (!failure) {
      const dropped = seen.drop ? await dropApplied(repo, seen) : {};
      return { kind: "done", ...both(warningOf(stderr), dropped) };
    }
    if (await afterChange(isUntouched(repo, ran, restored))) {
      const overlap = refusedFor(stderr);
      if (overlap.files.length > 0) return { kind: "overlap", ...overlap };
      throw failure;
    }
    const message =
      "Only a part of the stash was applied. It is still in the list. Look at git status in a terminal before you go on.";
    throw new AppFailure(
      { code: "git_failed", message, detail: failure.error.detail },
      `${failure.message}, with a part of the stash applied`,
    );
  });
}

export async function dropStash(repo: Repo, seen: StashSeen, limits: Limits): Promise<StashResult> {
  return changeFiles(repo, limits, async (): Promise<StashResult> => {
    if (!(await stillSeen(repo, seen, limits.signal))) return { kind: "moved" };
    timeToChange(limits.deadline);
    const dropped = await dropEntry(repo, seen.index);
    if (dropped !== undefined && dropped !== seen.hash) return { kind: "done", warning: droppedOther(dropped) };
    return { kind: "done" };
  });
}

export async function branchFromStash(
  repo: Repo,
  seen: StashSeen & StashPlace & { name: string },
  limits: Limits,
): Promise<StashResult> {
  return changeFiles(repo, limits, async (): Promise<StashResult> => {
    if (isBusy((await readOperation(repo, limits.signal)).summary)) return { kind: "busy" };
    if (!(await stillSeen(repo, seen, limits.signal))) return { kind: "moved" };
    if (!(await isAtPlace(repo, seen, limits.signal))) return { kind: "moved", head: true };
    await requireNewName(repo, "branch", seen.name, { signal: limits.signal });
    const { base, written, restored, inTheWay } = await planStash(repo, seen.hash, true, limits.signal);
    if (inTheWay.length > 0) return { kind: "overlap", ...firstOf(inTheWay) };
    // Git switches to the commit of the stash and then applies it. Both bring files.
    await keepSubmodules(repo, { tree: seen.hash, paths: written }, limits.deadline);
    // With a hash, Git does not drop the stash by itself.
    const argv = ["stash", "branch", seen.name, seen.hash];
    const ran = await runHistory(repo, { argv, arriving: { tree: base } }, limits.deadline);
    const { failure, stderr } = ran;
    if (failure?.error.unsettled) throw failure;
    const { conflicts } = await afterChange(readOperation(repo));
    if (conflicts.length > 0 && !lacksUntracked(stderr)) return { kind: "stopped", kept: true };
    if (!failure) return { kind: "done", ...both(warningOf(stderr), await dropApplied(repo, seen)) };

    const [branch, place, list] = await afterChange(
      Promise.all([findRef(repo, fullName("branch", seen.name)), readPlace(repo), readStashIndex(repo)]),
    );
    if (!branch) {
      // Git has not switched.
      const overlap = filesInTheWay(stderr);
      if (overlap.files.length > 0 && (await afterChange(readChanges(repo))) === ran.before) {
        return { kind: "overlap", ...overlap };
      }
      throw await explainFailure(repo, { ...ran, failure });
    }
    // Also when only a `post-checkout` hook has failed: Git does not go on to the stash then.
    const isUnapplied = await afterChange(isUntouched(repo, ran, restored));
    const message = [
      `The branch ${seen.name} was created`,
      place.branch === seen.name ? " and is checked out," : ", but it is not checked out,",
      isUnapplied ? " but the stash was not applied." : " but the stash was not fully applied.",
      list.some(({ hash }) => hash === seen.hash) ? " It is still in the list." : "",
      isUnapplied ? "" : " Look at git status in a terminal before you go on.",
    ].join("");
    throw new AppFailure(
      { code: "git_failed", message, detail: failure.error.detail },
      `${failure.message}, after the branch was made`,
    );
  });
}

/** What applying a stash does to the files, and which files on disk are in the way of that. */
type Plan = {
  /** The commit that the stash was made at. */
  base: string;
  /** The tracked files that applying the stash writes. */
  written: Set<string>;
  /** The untracked files that it restores. */
  restored: string[];
  inTheWay: string[];
};

/**
 * Git has no dry run of this, and it can do a part and then refuse the rest: it restores the untracked files although it
 * refuses the others, and `git stash branch` (`isBranch`) has switched before it applies anything. It also overwrites
 * ignored files without a word. A prediction can miss a case, so what a failed command has done is read afterwards.
 */
async function planStash(repo: Repo, hash: string, isBranch: boolean, signal?: AbortSignal): Promise<Plan> {
  const split = async (argv: string[]) => (await readGit(repo, argv, { signal })).split("\0").filter(Boolean);
  const changes = async (from: string, to: string) => {
    const options = ["-r", "-z", "--name-status", "--no-renames", "--ignore-submodules=none"];
    const fields = await split(["diff-tree", ...options, from, to, "--"]);
    return Array.from({ length: fields.length / 2 }, (_, i) => ({ letter: fields[2 * i], path: fields[2 * i + 1] }));
  };
  const parents = await readGit(repo, ["rev-list", "--parents", "-n", "1", hash], { signal });
  const [, base, index, third] = parents.trim().split(" ");
  if (!index) {
    throw new AppFailure({ code: "git_failed", message: "This entry of the list is not a stash." }, "no index parent");
  }
  const [worktree, staged, restored, current, theirFolders, switched, entries, deleted] = await Promise.all([
    changes(base, hash),
    // Only `git stash branch` applies the index of the stash too.
    isBranch ? changes(base, index) : [],
    third ? split(["ls-tree", "-r", "--name-only", "-z", third]) : [],
    // What the current files have added and renamed since the stash was made. The merge follows that.
    split([
      ...["diff-index", "--cached", "--find-renames", "-l7000", "--diff-filter=AR", "--name-status", "-z"],
      ...[base, "--"],
    ]),
    readMovedFolders(repo, base, hash, signal),
    isBranch ? changes("HEAD", base) : [],
    readIndex(repo, signal),
    split(["ls-files", "--deleted", "-z"]),
  ]);
  const known = { tracked: entries.map(({ path }) => path), deleted };

  const added: string[] = [];
  const renames: [string, string][] = [];
  // `A` and a path, or `R` with a score, the old and the new path.
  for (let i = 0; i < current.length;) {
    const length = current[i].startsWith("R") ? 3 : 2;
    const path = current[i + length - 1];
    if (length === 3) renames.push([current[i + 1], path]);
    added.push(path);
    i += length;
  }
  const newNames = new Map(renames);
  const nameNow = (path: string) => newNames.get(path) ?? path;

  const stashed = [...worktree, ...staged];
  const kept = stashed.filter(({ letter }) => letter !== "D").map(({ path }) => path);
  const written = new Set([
    ...kept.map(nameNow),
    // A folder that one side has renamed takes the files that the other one has added to it.
    ...follow(kept, movedFolders(renames)),
    ...follow(added, theirFolders),
  ]);
  // The switch writes files too, and makes room by removing some. A file that is no longer in the index stays.
  const brought = switched.filter(({ letter }) => letter !== "D").map(({ path }) => path);
  const inIndex = new Set(added);
  const gone = switched.filter(({ letter, path }) => letter === "D" && inIndex.has(path));
  const removed = new Set(gone.map(({ path }) => path));
  const writes = [...written, ...brought];

  const [ignored, occupied, hidden] = await Promise.all([
    findInTheWay(repo, writes, "ignored", signal),
    // Git restores an untracked file only into an empty place.
    findInTheWay(repo, restored, "everything", signal, known),
    // Git overwrites an edit that `git status` does not show.
    findHiddenEdits(repo, entries, [...writes, ...removed], signal),
  ]);
  const inTheWay = new Set([...ignored, ...occupied.filter((path) => !removed.has(path)), ...hidden]);
  // Git refuses changes before it does anything, unless there is a part that it does first.
  if (isBranch || restored.length > 0) {
    const changed = await changesInTheWay(
      repo,
      {
        writes,
        touched: [...stashed.map(({ path }) => nameNow(path)), ...switched.map(({ path }) => path)],
        isIndexApplied: staged.length > 0,
        entries,
        known,
      },
      signal,
    );
    for (const path of changed) inTheWay.add(path);
  }
  return { base, written, restored, inTheWay: [...inTheWay] };
}

/**
 * The files with changes that would make Git refuse to apply the stash. `writes` are the files that are to be written,
 * and `touched` those and the ones to be removed. With `isIndexApplied` the index of the stash is applied too.
 */
async function changesInTheWay(
  repo: Repo,
  {
    writes,
    touched,
    isIndexApplied,
    entries,
    known,
  }: {
    writes: string[];
    touched: string[];
    isIndexApplied: boolean;
    entries: IndexEntry[];
    known: { tracked: string[]; deleted: string[] };
  },
  signal?: AbortSignal,
): Promise<string[]> {
  const split = async (argv: string[]) => (await readGit(repo, argv, { signal })).split("\0").filter(Boolean);
  const [status, atWrites, atTouched] = await Promise.all([
    split([
      ...["-c", "status.renames=false", "status", "--porcelain=v2", "-z"],
      ...["--untracked-files=all", "--ignore-submodules=none"],
    ]),
    findInTheWay(repo, writes, "everything", signal, known),
    findInTheWay(repo, touched, "everything", signal, known),
  ]);
  const untracked = new Set<string>();
  const dirty = new Set<string>();
  const found: string[] = [];
  for (const record of status) {
    if (record.startsWith("? ")) untracked.add(record.slice(2).replace(/\/$/, ""));
    else if (record.startsWith("1 ")) {
      const [, xy, sub] = record.split(" ", 3);
      const [x, y] = xy;
      const path = porcelainPath(record, 8);
      // With staged changes in the stash, Git applies them to the index first and refuses any staged change of now.
      // An unstaged `A` is a file that `git add -N` only announced, which stops a merge.
      if (isIndexApplied ? x !== "." : y === "A") found.push(path);
      if (y !== "." && y !== "D" && !sub.startsWith("S")) dirty.add(path);
    }
  }
  // Skip-worktree (`S`) and assume-unchanged (a lower case letter): `git status` does not look at these files, so each
  // one that is there counts as changed.
  const unseen = new Set(entries.filter(({ tag }) => /^[a-zS]$/.test(tag)).map(({ path }) => path));
  const present = await onDisk(
    repo,
    atTouched.filter((path) => unseen.has(path)),
    signal,
  );
  return [
    ...atWrites.filter((path) => untracked.has(path)),
    ...atTouched.filter((path) => dirty.has(path)),
    ...present,
    ...found,
  ];
}

/** Whether a command that failed has left the files as they were. `restored` had nothing in their places before. */
async function isUntouched(repo: Repo, { before }: Ran, restored: string[]): Promise<boolean> {
  const [after, there] = await Promise.all([readChanges(repo), findInTheWay(repo, restored, "everything")]);
  return after === before && there.length === 0;
}

/** `filesInTheWay`, or the list of a merge that finds a change in the index: that one has spaces and no tabs. */
function refusedFor(stderr: string): ReturnType<typeof filesInTheWay> {
  const found = filesInTheWay(stderr);
  if (found.files.length > 0) return found;
  const list = /would be overwritten by merge:\n((?: {2}.*\n)+)/.exec(stderr)?.[1] ?? "";
  return firstOf(list.split("\n").flatMap((line) => (line === "" ? [] : [line.slice(2)])));
}

/** Git restores the untracked files last, also after a conflict. */
const lacksUntracked = (stderr: string) => stderr.includes("could not restore untracked files");

/** Drops `stash@{index}`, and returns the hash of the stash that this has removed, which Git prints. */
async function dropEntry(repo: Repo, index: number): Promise<string | undefined> {
  const options = { cwd: repo.cwd, env: BASE_ENV, timeoutMs: Infinity };
  const output = await orUnsettled(runGit(repo.runner, ["stash", "drop", `stash@{${index}}`], options));
  return /^Dropped .* \(([0-9a-f]+)\)$/m.exec(output)?.[1];
}

/** Drops a stash that has been applied, so whatever goes wrong here is only a warning. */
async function dropApplied(repo: Repo, { index, hash }: StashSeen): Promise<Done> {
  try {
    const list = await readStashIndex(repo);
    // Others can have been saved or dropped since the check, so its number is looked up again.
    const entry =
      list.find((entry) => entry.index === index && entry.hash === hash) ?? list.find((entry) => entry.hash === hash);
    if (!entry) return {};
    const dropped = await dropEntry(repo, entry.index);
    return dropped === undefined || dropped === hash ? {} : { warning: droppedOther(dropped) };
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    const { code, detail, unsettled } = cause.error;
    const message = `The stash was applied, but it ${unsettled ? "may still be" : "is still"} in the list.`;
    return { warning: { code, message, detail } };
  }
}

/** The list is shared, so another stash can take a number between the check and the drop. */
const droppedOther = (hash: string): AppError => ({
  code: "git_failed",
  message: `The list of stashes changed at that moment, so Git removed another stash and kept this one. To get the removed one back, run git stash store ${hash} in a terminal.`,
});

/** Whether HEAD is still where the user saw that the stash would go. */
async function isAtPlace(repo: Repo, { head, branch }: StashPlace, signal?: AbortSignal): Promise<boolean> {
  const place = await readPlace(repo, signal);
  return (place.commit ?? "") === head && place.branch === branch;
}

async function stillSeen(repo: Repo, seen: StashSeen, signal?: AbortSignal): Promise<boolean> {
  const list = await readStashIndex(repo, signal);
  return list.some((entry) => entry.index === seen.index && entry.hash === seen.hash);
}
