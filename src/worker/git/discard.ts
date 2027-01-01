import { canDiscard, type ChangePick, type Discarded, type DiscardReview } from "../../protocol";
import { AppFailure } from "../errors";
import { firstPaths, inBatches, mapBatches, RESPONSE_BUDGET } from "./budget";
import { afterChange, changeFiles, writeGit, type Limits } from "./change";
import { listChanges, pickedOf, type Change } from "./changes";
import { digest } from "./digest";
import { NO_RECURSE } from "./history";
import {
  findInTheWay,
  foldersOf,
  foldName,
  LINK,
  onDisk,
  readIndex,
  readLinkHash,
  refuseFiles,
  withoutSlash,
} from "./inTheWay";
import { isBusy, readOperation } from "./operation";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";
import { lateFailure, runHistory, warningOf } from "./workingTree";

type Targets = {
  /** The new files that Git does not track, and those that were added with `--intent-to-add`. */
  untracked: string[];
  intended: string[];
  /** Those that go back to what is in the index, and which of them are gone from the disk. */
  restored: string[];
  deleted: string[];
  picked: Change[];
};

/** Reads what `discardFiles` would do. The token stands for the files, what is staged of them and their contents. */
export async function reviewDiscard(repo: Repo, pick: ChangePick, signal?: AbortSignal): Promise<DiscardReview> {
  const read = await readTargets(repo, pick, signal);
  if (read === "busy") return { kind: "busy" };
  const { targets, untrackedCount } = read;
  if (targets.picked.length === 0) return { kind: "moved" };
  await refuseHidden(repo, targets, [], signal);
  const files = targets.picked.map(({ entry }) => entry.path);
  return {
    kind: "ready",
    token: digest(await readContents(repo, targets, signal)),
    files: firstPaths(files, RESPONSE_BUDGET),
    count: files.length,
    stagedCount: targets.picked.filter(({ section, tracked }) => section === "unstaged" && tracked?.staged !== ".")
      .length,
    untrackedCount,
  };
}

/** Takes the picked files back to what is in the index, and deletes the untracked ones, if all is as reviewed. */
export function discardFiles(repo: Repo, pick: ChangePick, token: string, limits: Limits): Promise<Discarded> {
  return changeFiles(repo, limits, async () => {
    const first = await readTargets(repo, pick, limits.signal);
    if (first === "busy") return { kind: "busy" };
    if (first.targets.picked.length === 0) return { kind: "moved" };
    await refuseHidden(repo, first.targets, [], limits.signal);
    // Deleting a file needs no lock, so Git would only find out when it restores the others.
    await writeGit(repo, ["update-index", "--force-write-index"], limits);

    const now = await readTargets(repo, pick, limits.signal);
    if (now === "busy") return { kind: "busy" };
    const { targets } = now;
    const contents = await readContents(repo, targets, limits.signal).catch(goneOnTheWay);
    if (!contents || digest(contents) !== token) return { kind: "moved" };
    // Last of all: nothing can stop an editor from writing after this.
    await refuseHidden(repo, targets, [], limits.signal);
    const { failure, stderr } = await discard(repo, targets, contents, limits.deadline);
    return describe(repo, targets, failure, stderr);
  });
}

/** A file that is gone since `git status` has no contents to read. */
function goneOnTheWay(cause: unknown): null {
  if (cause instanceof AppFailure && cause.error.code === "git_failed") return null;
  throw cause;
}

async function readTargets(
  repo: Repo,
  pick: ChangePick,
  signal?: AbortSignal,
): Promise<"busy" | { targets: Targets; untrackedCount: number }> {
  const { summary, status } = await readOperation(repo, signal);
  if (isBusy(summary)) return "busy";
  const changes = (await listChanges(repo, status, signal)).filter(({ section, entry }) => canDiscard(section, entry));
  const picked = pickedOf(changes, pick);
  const pathsOf = (isWanted: (change: Change) => boolean) => picked.filter(isWanted).map(({ entry }) => entry.path);
  return {
    targets: {
      picked,
      untracked: pathsOf(({ section, tracked }) => section === "untracked" && !tracked),
      intended: pathsOf(({ section, tracked }) => section === "untracked" && tracked !== undefined),
      restored: pathsOf(({ section }) => section === "unstaged"),
      deleted: pathsOf(({ section, entry }) => section === "unstaged" && entry.kind === "deleted"),
    },
    untrackedCount: changes.filter(({ section }) => section === "untracked").length,
  };
}

/**
 * Rejects when Git would delete or overwrite a file that the user has not picked: one in the place of a deleted file, or
 * a tracked one that has the name of a new file on a disk that ignores upper and lower case. `core.ignoreCase` does not
 * say for sure whether the disk does. `cleaned` are the files that were deleted just now, and can have left folders.
 */
async function refuseHidden(
  repo: Repo,
  { deleted, untracked, intended }: Targets,
  cleaned: string[],
  signal?: AbortSignal,
): Promise<void> {
  const deletions = [...untracked, ...intended];
  if (deleted.length + deletions.length === 0) return;
  const [index, gone, inside] = await Promise.all([
    readIndex(repo, signal),
    readGit(repo, ["ls-files", "--deleted", "-z"], { signal }).then((output) => new Set(output.split("\0"))),
    // This finds other repositories too, also those without a commit, which no other list has.
    onDisk(repo, deleted, signal, true),
  ]);
  const known = { tracked: index.map(({ path }) => path), deleted: [...gone] };
  const around = await findInTheWay(repo, deleted, "everything", signal, known, true);
  const picked = new Set([...deletions, ...[...deletions, ...cleaned].flatMap(foldersOf)]);
  // A deleted file is only listed here when an empty folder has its place.
  const isEmpty = new Set(deleted);
  refuseFiles(
    [
      ...new Set([
        ...inside.filter((path) => !picked.has(path)).map(withoutSlash),
        ...around.filter((path) => !picked.has(path) && !isEmpty.has(path)),
      ]),
    ],
    "These are in the place of files that you deleted, and Git would delete them to bring those back. Move them first. Nothing was discarded.",
  );

  // `S` stands for a file that a sparse checkout leaves out.
  const present = index.filter(({ tag, path }) => tag.toUpperCase() !== "S" && !gone.has(path) && !picked.has(path));
  const trackedAt = new Map(present.map(({ path }) => [foldName(path), path]));
  refuseFiles(
    deletions.flatMap((path) => {
      const tracked = trackedAt.get(foldName(path));
      return tracked === undefined ? [] : [path, tracked];
    }),
    "The names of these files differ only in upper and lower case, or in how accents are written, so they can be the same file on this disk. Deleting the new one could delete the one that Git tracks. Rename or delete it yourself. Nothing was discarded.",
  );
}

/** The state of each picked file, with the hash of what is on disk. */
type Contents = [section: string, path: string, ...unknown[]][];

async function readContents(repo: Repo, { picked, untracked }: Targets, signal?: AbortSignal): Promise<Contents> {
  // `i/… w/… attr/…`, a tab, and the path. For a link, nothing follows `w/`.
  const listed = await mapBatches(untracked, (batch) =>
    readGit(repo, ["ls-files", "--others", "--eol", "-z", "--", ...batch], { signal, env: LITERAL_PATHS }),
  );
  const links = new Set(
    listed.flatMap((output) => output.split("\0").flatMap((line) => /^i\/ *w\/ [^\t]*\t(.*)$/s.exec(line)?.[1] ?? [])),
  );
  const present = picked.filter(({ entry }) => entry.kind !== "deleted");
  const isNew = ({ section }: Change) => section === "untracked";
  const isLink = ({ entry, tracked }: Change) => (tracked ? tracked.modes.disk === LINK : links.has(entry.path));
  const pathsOf = (changes: Change[]) => changes.map(({ entry }) => entry.path);
  const hashes = new Map<string, string>();
  // Those that `git restore` overwrites come last, so that no number of new files delays it after this.
  for (const group of [present.filter(isNew), present.filter((change) => !isNew(change))]) {
    const files = pathsOf(group.filter((change) => !isLink(change)));
    await mapBatches(pathsOf(group.filter(isLink)), async (batch) => {
      for (const path of batch) {
        const hash = await readLinkHash(repo, path, signal);
        if (hash) hashes.set(path, `link ${hash}`);
        // Without `core.symlinks`, Git keeps a link as a file with the target in it.
        else files.push(path);
      }
    });
    await mapBatches(files, async (batch) => {
      // One line for each path, in their order.
      const output = await readGit(repo, ["hash-object", "--no-filters", "--", ...batch], { signal });
      output
        .trimEnd()
        .split("\n")
        .forEach((hash, at) => hashes.set(batch[at], hash));
    });
  }
  return picked.map(({ section, entry, tracked }) => [
    section,
    entry.path,
    ...[entry.kind, tracked?.staged, tracked?.unstaged, tracked?.modes, tracked?.hash],
    hashes.get(entry.path),
  ]);
}

/** Whether `git clean` has to run before `git restore`, which can need the place of a new file or bring rules to ignore it. */
function mustCleanFirst({ untracked, intended, restored }: Targets): boolean {
  const back = new Set(restored.map(foldName));
  const around = new Set([...back].flatMap(foldersOf));
  return (
    restored.some((path) => foldName(path).split("/").at(-1) === ".gitignore") ||
    [...untracked, ...intended]
      .map(foldName)
      .some((path) => back.has(path) || around.has(path) || foldersOf(path).some((folder) => back.has(folder)))
  );
}

/** Runs the commands until one fails. */
async function discard(
  repo: Repo,
  targets: Targets,
  contents: Contents,
  deadline: number,
): Promise<{ failure: AppFailure | null; stderr: string }> {
  const { untracked, intended, restored } = targets;
  type Step = { argv: string[]; stdin?: string; env?: Record<string, string> } | { check: "unstaged" | "untracked" };
  const clean: Step[] = [
    ...inBatches(untracked).map((batch) => ({ argv: ["clean", "-f", "-q", "--", ...batch], env: LITERAL_PATHS })),
    // `git restore` would leave an empty file.
    ...inBatches(intended).map((batch) => ({ argv: ["rm", "-f", "-q", "--", ...batch], env: LITERAL_PATHS })),
  ];
  // Without `LITERAL_PATHS`, because a hook or a filter would inherit it.
  const stdin = restored.map((path) => `:(literal)${path}`).join("\0");
  const restore: Step[] =
    restored.length > 0
      ? [{ argv: ["restore", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], stdin }]
      : [];
  // First what overwrites edits, so that it follows the check at once, however many new files there are.
  const [first, second, check]: [Step[], Step[], "unstaged" | "untracked"] = mustCleanFirst(targets)
    ? [clean, restore, "unstaged"]
    : [restore, clean, "untracked"];
  // The first ones can take long, also because of a filter or a hook.
  const steps: Step[] = [...first, ...(first.length > 0 && second.length > 0 ? [{ check }] : []), ...second];
  let stderr = "";
  for (const [index, step] of steps.entries()) {
    if ("check" in step) {
      const failure = await findChange(repo, targets, contents, step.check);
      if (failure) return { failure, stderr };
      continue;
    }
    const ran = await runHistory(
      repo,
      { ...step, argv: [...NO_RECURSE, ...step.argv], noBefore: true },
      index === 0 ? deadline : Infinity,
    );
    stderr += ran.stderr;
    if (ran.failure) return { failure: ran.failure, stderr };
  }
  return { failure: null, stderr };
}

/** Looks again at the files of the second half, the ones to restore or the new ones, once the first half is done. */
async function findChange(
  repo: Repo,
  { untracked, intended, restored }: Targets,
  contents: Contents,
  half: "unstaged" | "untracked",
): Promise<AppFailure | null> {
  const isNew = half === "untracked";
  const message = `Some files changed while the ${isNew ? "others were restored" : "new ones were deleted"}, so those were left as they are.`;
  try {
    const now = await readTargets(repo, {
      files: (isNew ? [...untracked, ...intended] : restored).map((path) => ({ section: half, path })),
      all: [],
    });
    if (now !== "busy") {
      const seen = contents.filter(([section]) => section === half);
      if (digest(await readContents(repo, now.targets)) === digest(seen)) {
        await refuseHidden(repo, now.targets, isNew ? [] : [...untracked, ...intended]);
        return null;
      }
    }
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    const detail = cause.error.detail ?? cause.error.files?.join("\n");
    return new AppFailure({ code: cause.error.code, message, detail }, cause.message);
  }
  return new AppFailure({ code: "git_failed", message }, "the other files are not as reviewed");
}

/** Finds out what the commands have done. */
async function describe(
  repo: Repo,
  { picked, deleted }: Targets,
  failure: AppFailure | null,
  stderr: string,
): Promise<Discarded> {
  if (failure?.error.unsettled) throw failure;
  const { status } = await afterChange(readOperation(repo));
  const after = (await afterChange(listChanges(repo, status))).filter(({ section }) => section !== "staged");
  const kindAt = new Map(after.map(({ section, entry }) => [`${section}\0${entry.path}`, entry.kind]));
  const wasDeleted = new Set(deleted);
  const [missing, left]: [string[], string[]] = [[], []];
  let [gone, restored] = [0, 0];
  for (const { section, entry } of picked) {
    const kind = kindAt.get(`${section}\0${entry.path}`);
    if (kind === undefined) {
      if (section === "untracked") gone++;
      else restored++;
    } else if (kind === "deleted" && !wasDeleted.has(entry.path)) missing.push(entry.path);
    else left.push(entry.path);
  }
  if (missing.length + left.length === 0)
    return { kind: "done", ...(failure ? lateFailure(failure) : warningOf(stderr)) };
  if (failure && left.length === picked.length) throw failure;
  const lists = {
    missing: firstPaths(missing, RESPONSE_BUDGET / 2),
    left: firstPaths(left, RESPONSE_BUDGET / 2),
  };
  const isCut = lists.missing.length + lists.left.length < missing.length + left.length;
  return {
    kind: "partial",
    deleted: gone,
    restored,
    ...lists,
    ...(isCut && { filesTruncated: true }),
    ...(failure && { error: failure.error }),
  };
}
