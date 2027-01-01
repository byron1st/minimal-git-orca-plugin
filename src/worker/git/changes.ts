import {
  MAX_CHANGED_FILES,
  canMove,
  type ChangedEntry,
  type ChangeList,
  type ChangePick,
  type ChangeSection,
  type ChangesRead,
  type Staging,
} from "../../protocol";
import { firstPaths, fitting, jsonBytes, mapBatches, RESPONSE_BUDGET } from "./budget";
import { changeFiles, type Limits } from "./change";
import { digest } from "./digest";
import { NO_RECURSE } from "./history";
import { foldersOf, foldName, ignoresCase, readIndex, refuseFiles, SUBMODULE } from "./inTheWay";
import { describeOperation, isBusy, readOperation } from "./operation";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";
import type { Status, Tracked } from "./status";
import { runHistory } from "./workingTree";

/** `tracked` is missing for a file that Git does not track. */
export type Change = { section: ChangeSection; entry: ChangedEntry; tracked?: Tracked };

export async function readChangeList(repo: Repo, signal?: AbortSignal): Promise<ChangesRead> {
  const snapshot = await readOperation(repo, signal);
  const { status, summary } = snapshot;
  const [changes, operation] = await Promise.all([
    listChanges(repo, status, signal),
    isBusy(summary) ? describeOperation(repo, snapshot, signal) : null,
  ]);
  let budget = RESPONSE_BUDGET - jsonBytes(operation);
  const listOf = (section: ChangeSection): ChangeList => {
    const all = changes.filter((change) => change.section === section).map(({ entry }) => entry);
    const first = all.slice(0, MAX_CHANGED_FILES);
    const files = first.slice(0, fitting(first, budget));
    budget -= jsonBytes(files);
    return { files, count: all.length, movable: all.filter(canMove).length };
  };
  const sections = { staged: listOf("staged"), unstaged: listOf("unstaged"), untracked: listOf("untracked") };
  return {
    token: tokenOf(status),
    total: status.changedFiles - changes.filter(({ entry }) => entry.kind === "renamed").length,
    sections,
    operation,
    conflicts: status.conflicts.length,
  };
}

/** Stands for what a commit would have in it. */
export const tokenOf = ({ head, tracked }: Status) =>
  digest([
    head,
    stagedOf(tracked).map(({ path, staged, modes, hash }) => [path, staged, modes.head, modes.index, hash]),
  ]);

export const stagedOf = (tracked: Tracked[]) => tracked.filter(({ staged }) => staged !== ".");

export async function listChanges(repo: Repo, status: Status, signal?: AbortSignal): Promise<Change[]> {
  const staged = stagedOf(status.tracked);
  const renames = await readRenames(repo, staged, signal);
  const isMoved = new Set(renames.values());
  const goneIntended = await readGoneIntended(repo, status, signal);
  return [
    ...staged
      .filter(({ path }) => !isMoved.has(path))
      .map((tracked): Change => {
        const from = renames.get(tracked.path);
        const entry =
          from === undefined ? stagedEntry(tracked) : { path: tracked.path, kind: "renamed" as const, from };
        return { section: "staged", entry, tracked };
      }),
    ...status.tracked
      .filter(({ unstaged }) => unstaged !== ".")
      .map((tracked) => unstagedChange(tracked, goneIntended)),
    ...status.untracked.map((path): Change => {
      // Git does not look into another repository.
      const isRepository = path.endsWith("/");
      const entry: ChangedEntry = isRepository
        ? { path: path.slice(0, -1), kind: "repository" }
        : { path, kind: "added" };
      return { section: "untracked", entry };
    }),
  ];
}

/** The new and the old path of files whose contents did not change. Finding others would need the contents. */
async function readRenames(repo: Repo, staged: Tracked[], signal?: AbortSignal): Promise<Map<string, string>> {
  const has = (letter: string) => staged.some((file) => file.staged === letter);
  if (!has("A") || !has("D")) return new Map();
  const options = ["--name-status", "-z", "--find-renames=100%", "--ignore-submodules=none", "--no-ext-diff"];
  const fields = (await readGit(repo, ["diff", "--cached", ...options], { signal })).split("\0");
  const renames = new Map<string, string>();
  // A letter and a path, or `R100` and two paths.
  for (let at = 0; at + 1 < fields.length; at += fields[at].startsWith("R") ? 3 : 2) {
    if (fields[at].startsWith("R")) renames.set(fields[at + 2], fields[at + 1]);
  }
  return renames;
}

/** The hash of an empty file, with SHA-1 and with SHA-256. */
const EMPTY =
  /^(e69de29bb2d1d6434b8b29ae775ad8c2e48c5391|473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813)$/;

/**
 * The files that were added with `--intent-to-add` and are gone from the disk. `git status` lists them like an empty
 * file of the last commit.
 */
async function readGoneIntended(repo: Repo, { head, tracked }: Status, signal?: AbortSignal): Promise<Set<string>> {
  const paths = tracked
    .filter(({ staged, unstaged, hash }) => staged === "." && unstaged === "D" && EMPTY.test(hash))
    .map(({ path }) => path);
  if (paths.length === 0 || head.kind === "unborn") return new Set(paths);
  const lists = await mapBatches(paths, (batch) =>
    readGit(repo, ["ls-tree", "-z", "--name-only", head.commit, "--", ...batch], { signal }),
  );
  const committed = new Set(lists.flatMap((list) => list.split("\0")));
  return new Set(paths.filter((path) => !committed.has(path)));
}

function stagedEntry({ path, staged, modes }: Tracked): ChangedEntry {
  const kind = staged === "D" ? "deleted" : staged === "A" ? "added" : "modified";
  if (kind === "modified" && modes.head === SUBMODULE && modes.index === SUBMODULE) return { path, kind: "submodule" };
  const isSubmodule = modes.head === SUBMODULE || modes.index === SUBMODULE;
  return { path, kind, ...(isSubmodule && { isSubmodule }) };
}

function unstagedChange(tracked: Tracked, goneIntended: Set<string>): Change {
  const { path, unstaged, modes, isSubmodule, hasNewCommit } = tracked;
  // `git add --intent-to-add`: only the path is in the index.
  if (unstaged === "A") return { section: "untracked", entry: { path, kind: "added" }, tracked };
  if (goneIntended.has(path)) return { section: "untracked", entry: { path, kind: "deleted" }, tracked };
  const entryOf = (): ChangedEntry => {
    if (modes.index !== SUBMODULE && modes.disk === SUBMODULE) return { path, kind: "repository" };
    if (unstaged === "D") return { path, kind: "deleted", ...(modes.index === SUBMODULE && { isSubmodule: true }) };
    if (modes.index === SUBMODULE && modes.disk !== SUBMODULE) return { path, kind: "modified", isSubmodule: true };
    if (isSubmodule) return { path, kind: hasNewCommit ? "submodule" : "submoduleInside" };
    return { path, kind: "modified" };
  };
  return { section: "unstaged", entry: entryOf(), tracked };
}

/** Those of the changes that the user has picked and that are still there. */
export function pickedOf(changes: Change[], { files, all }: ChangePick): Change[] {
  const keyOf = (section: ChangeSection, path: string) => `${section}\0${path}`;
  const keys = new Set(files.map(({ section, path }) => keyOf(section, path)));
  return changes.filter(({ section, entry }) => all.includes(section) || keys.has(keyOf(section, entry.path)));
}

/** Puts what is on disk of the picked files into the index. */
export function stageFiles(repo: Repo, pick: ChangePick, limits: Limits): Promise<Staging> {
  return changeFiles(repo, limits, async () => {
    const { summary, status } = await readOperation(repo, limits.signal);
    if (isBusy(summary)) return { kind: "busy" };
    const changes = (await listChanges(repo, status, limits.signal)).filter(({ section }) => section !== "staged");
    const picked = pickedOf(changes, pick).filter(({ entry }) => canMove(entry));
    if (picked.length === 0) return { kind: "moved" };
    const [kept, moved] = splitBy(picked, isOnlyCopyOfNew);
    refuseOverlap(changes, moved, kept);
    // Each path for itself and never for a folder. The first command stages all of its files or none, and can fail at
    // what is in them. The deletions follow on their own: without `--force-remove`, Git refuses to look behind a link.
    const [gone, present] = splitBy(moved, ({ entry }) => entry.kind === "deleted");
    const command = [...NO_RECURSE, "update-index", "-z"];
    const spelled = await spellFolders(repo, pathsOf(present), limits.signal);
    await runOnPaths(
      repo,
      { argv: [...command, "--add", "--remove", "--replace", "--stdin"], stdin: spelled.join("\0") },
      limits.deadline,
    );
    await runOnPaths(
      repo,
      { argv: [...command, "--force-remove", "--stdin"], stdin: pathsOf(gone).join("\0") },
      present.length > 0 ? Infinity : limits.deadline,
    );
    return { kind: "done", ...keptOf(kept) };
  });
}

/**
 * Gives the folders of new files the spelling that they have in the index, when the disk ignores upper and lower case.
 * `git add` does the same. Otherwise a clone on another disk would have two folders.
 */
async function spellFolders(repo: Repo, paths: string[], signal?: AbortSignal): Promise<string[]> {
  if (!(await ignoresCase(repo, signal))) return paths;
  const exact = new Set((await readIndex(repo, signal)).flatMap(({ path }) => foldersOf(path)));
  const known = new Map([...exact].map((folder) => [foldName(folder), folder]));
  return paths.map((path) => {
    const folder = foldersOf(path).findLast((each) => known.has(foldName(each)));
    if (folder === undefined || exact.has(folder)) return path;
    return `${known.get(foldName(folder))}${path.slice(folder.length)}`;
  });
}

/** Takes the picked files in the index back to the last commit. */
export function unstageFiles(repo: Repo, pick: ChangePick, limits: Limits): Promise<Staging> {
  return changeFiles(repo, limits, async () => {
    const { summary, status } = await readOperation(repo, limits.signal);
    if (isBusy(summary)) return { kind: "busy" };
    const changes = (await listChanges(repo, status, limits.signal)).filter(({ section }) => section === "staged");
    const picked = pickedOf(changes, pick);
    if (picked.length === 0) return { kind: "moved" };
    const [kept, moved] = splitBy(picked, isOnlyCopy);
    refuseOverlap(changes, moved, kept);
    const argv = [...NO_RECURSE, "reset", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"];
    await runOnPaths(repo, { argv, stdin: pathsOf(moved).join("\0"), env: LITERAL_PATHS }, limits.deadline);
    return { kind: "done", ...keptOf(kept) };
  });
}

/**
 * Whether only the index has what is staged of a file: it is gone from the disk, or another repository has its place.
 * Of a submodule, the index has no contents.
 */
const isOnlyCopy = ({ entry, tracked }: Change) =>
  tracked !== undefined &&
  tracked.modes.index !== SUBMODULE &&
  !["renamed", "deleted"].includes(entry.kind) &&
  (tracked.unstaged === "D" || tracked.modes.disk === SUBMODULE);

/** The same for a file whose deletion would be staged. That of an older file is one that the user can take back. */
const isOnlyCopyOfNew = ({ tracked }: Change) =>
  tracked?.staged === "A" && tracked.unstaged === "D" && tracked.modes.index !== SUBMODULE;

const splitBy = (changes: Change[], isFirst: (change: Change) => boolean) => [
  changes.filter(isFirst),
  changes.filter((change) => !isFirst(change)),
];

const keptOf = (kept: Change[]) =>
  kept.length > 0 && { kept: { files: firstPaths(pathsOf(kept), RESPONSE_BUDGET), count: kept.length } };

/** The paths of the files, with both of a renamed one. */
const pathsOf = (changes: Change[]) =>
  changes.flatMap(({ entry: { path, from } }) => (from === undefined ? [path] : [path, from]));

/** Runs a Git command that takes paths from its input, unless there are none. */
async function runOnPaths(
  repo: Repo,
  command: { argv: string[]; stdin: string; env?: Record<string, string> },
  deadline: number,
): Promise<void> {
  if (command.stdin === "") return;
  const { failure } = await runHistory(repo, { ...command, noBefore: true }, deadline);
  if (failure) throw failure;
}

/**
 * Rejects when a file was replaced by a folder or the other way around, and only one of the two is picked. Git changes
 * both of them in the index. Those that cannot be moved are not in it. `kept` were picked, but have to stay.
 */
function refuseOverlap(changes: Change[], moved: Change[], kept: Change[]): void {
  const taken = new Set(pathsOf(moved));
  const around = new Set([...taken].flatMap(foldersOf));
  const isTouched = (path: string) => around.has(path) || foldersOf(path).some((folder) => taken.has(folder));
  refuseFiles(
    pathsOf(kept).filter(isTouched),
    "Only Git still has what is staged of these files, and it would be lost, because the files that you picked take their place. Nothing was changed.",
  );
  const others = new Set(pathsOf(changes.filter(({ entry }) => canMove(entry))).filter((path) => !taken.has(path)));
  refuseFiles(
    [...others].filter(isTouched),
    "A file and a folder have the same place here, so Git can only change these files together with the ones you picked. Select them too. Nothing was changed.",
  );
}
