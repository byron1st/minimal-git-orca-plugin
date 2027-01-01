import { MAX_CHANGED_FILES } from "../../protocol";
import { AppFailure } from "../errors";
import { mapBatches } from "./budget";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";

/** The modes of a submodule and of a symbolic link in the index. */
export const SUBMODULE = "160000";
export const LINK = "120000";

/** An entry of the index. `tag` is the letter of `git ls-files -v`: a small one for assume-unchanged. */
export type IndexEntry = { tag: string; mode: string; hash: string; path: string };

export async function readIndex(repo: Repo, signal?: AbortSignal): Promise<IndexEntry[]> {
  // `tag mode hash stage`, a tab, and the path.
  const output = await readGit(repo, ["ls-files", "-v", "--stage", "-z"], { signal });
  return output
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      const [tag, mode, hash] = record.slice(0, tab).split(" ");
      return { tag, mode, hash, path: record.slice(tab + 1) };
    });
}

/** Whether Git was told that the disk ignores upper and lower case. */
export async function ignoresCase(repo: Repo, signal?: AbortSignal): Promise<boolean> {
  const argv = ["config", "--type=bool", "--get", "core.ignoreCase"];
  // 1 means that it is not set.
  const value = await readGit(repo, argv, { signal }, ({ exitCode }) => exitCode === 1);
  return value.trim() === "true";
}

/**
 * What is on disk at `paths` or inside of them. With an index that does not exist, Git lists every file as untracked,
 * and another repository with a slash at the end. `inAnyCase` also finds what differs only in upper and lower case.
 */
export async function onDisk(repo: Repo, paths: string[], signal?: AbortSignal, inAnyCase = false): Promise<string[]> {
  const env = { GIT_INDEX_FILE: `${repo.gitDir}/minimal-git-no-index` };
  const magic = inAnyCase ? ":(icase,literal)" : ":(literal)";
  const lists = await mapBatches(
    paths.map((path) => magic + path),
    (batch) => readGit(repo, ["ls-files", "--others", "-z", "--", ...batch], { signal, env }),
  );
  return lists.flatMap((list) => list.split("\0").filter(Boolean));
}

/**
 * The assume-unchanged files whose content on disk is not that of the index, among the paths `written` or, without
 * them, among all. `git status` does not see such an edit, and Git overwrites it.
 */
export async function findHiddenEdits(
  repo: Repo,
  index: IndexEntry[],
  written: Iterable<string> | null,
  signal?: AbortSignal,
): Promise<string[]> {
  const paths = written && new Set(written);
  const isWritten = (path: string) => !paths || [path, ...foldersOf(path)].some((each) => paths.has(each));
  const hidden = index.filter(
    ({ tag, mode, path }) => tag !== tag.toUpperCase() && mode !== SUBMODULE && isWritten(path),
  );
  if (hidden.length === 0) return [];
  const there = new Set(
    await onDisk(
      repo,
      hidden.map(({ path }) => path),
      signal,
    ),
  );
  const present = hidden.filter(({ path }) => there.has(path));
  const hashes = new Map(present.map(({ path, hash }) => [path, hash]));
  const links = await mapBatches(
    present.filter(({ mode }) => mode === LINK).map(({ path }) => path),
    async (batch) => {
      const edited: string[] = [];
      for (const path of batch) if (!(await isLinkTo(repo, path, hashes.get(path), signal))) edited.push(path);
      return edited;
    },
  );
  const files = present.filter(({ mode }) => mode !== LINK).map(({ path }) => path);
  const edited = await mapBatches(files, async (batch) => {
    // One line for each path, in their order.
    const output = await readGit(repo, ["hash-object", "--", ...batch], { signal });
    const onDiskHashes = output.split("\n");
    return batch.filter((path, at) => onDiskHashes[at] !== hashes.get(path));
  });
  return [...links.flat(), ...edited.flat()];
}

/** Whether `path` is still a link with this hash. */
const isLinkTo = async (repo: Repo, path: string, hash: string | undefined, signal?: AbortSignal) =>
  (await readLinkHash(repo, path, signal)) === hash;

/** What the hash of a link on disk would be, or null when there is no link. `hash-object` reads what it points to. */
export async function readLinkHash(repo: Repo, path: string, signal?: AbortSignal): Promise<string | null> {
  const options = ["--no-index", "--no-ext-diff", "--no-color", "--full-index"];
  // 1 means that they differ, or that Git cannot compare them: it takes a link to a folder for a folder, and compares
  // that only with another one.
  const isRead = ({ exitCode }: { exitCode: number }) => exitCode === 1;
  for (const other of ["/dev/null", `${repo.commonDir}/objects/info`]) {
    const output = await readGit(repo, ["diff", ...options, "--", other, path], { signal }, isRead);
    // What the other folder has counts as deleted.
    const [, hash] = LINK_DIFF.exec(output) ?? [];
    if (hash) return hash;
  }
  return null;
}

const LINK_DIFF = new RegExp(`^new file mode ${LINK}\\nindex 0+\\.\\.(\\w+)$`, "m");

export const HIDDEN_EDITS =
  "Git was told not to look at these files (assume-unchanged), so it would overwrite the edits in them without a word. Keep a copy, or run git update-index --no-assume-unchanged on them and commit or stash the edits. Nothing was changed.";

/** For an abort or a skip: a stash fails while there are conflicts, and a commit would go with the operation. */
export const HIDDEN_EDITS_ON_RESET =
  "Git was told not to look at these files (assume-unchanged), and it would overwrite the edits in them without a word. Copy the files to another place. Then run git update-index --no-assume-unchanged and git checkout -- on them in a terminal, and try again. Nothing was changed.";

/** Rejects with the files that stop a command, when there are any. */
export function refuseFiles(files: string[], message: string): void {
  if (files.length === 0) return;
  throw new AppFailure(
    {
      code: "dirty_conflict",
      message,
      files: files.slice(0, MAX_CHANGED_FILES),
      ...(files.length > MAX_CHANGED_FILES && { filesTruncated: true }),
    },
    "files are in the way",
  );
}

/**
 * What a command would overwrite on disk that writes the files `written`: what is at one of the paths, inside of one, or
 * in the place of a folder around one. `ignored` is for a command that refuses to overwrite any other file, and
 * `everything` for one that needs an empty place: that finds tracked files and empty folders too. A disk that ignores
 * upper and lower case has the same place for `a` and `A`; `inAnyCase` takes them for the same on every disk.
 */
export async function findInTheWay(
  repo: Repo,
  written: Iterable<string>,
  what: "ignored" | "everything",
  signal?: AbortSignal,
  /** The tracked and the deleted files, for a caller that asks more than once. */
  known?: { tracked: string[]; deleted: string[] },
  inAnyCase = false,
): Promise<string[]> {
  const paths = [...written];
  if (paths.length === 0) return [];
  const isAll = what === "everything";
  const list = async (argv: string[], env?: Record<string, string>) =>
    (await readGit(repo, ["ls-files", "-z", ...argv], { signal, env })).split("\0").filter(Boolean);
  const others = ["--others", ...(isAll ? [] : ["--ignored", "--exclude-standard"])];
  const [top, tracked, deleted, isFolded] = await Promise.all([
    // A folder without a tracked file is one entry, with a slash at the end: it can have very many files.
    list([...others, "--directory"]),
    isAll ? (known?.tracked ?? list(["--cached"])) : [],
    isAll ? (known?.deleted ?? list(["--deleted"])) : [],
    inAnyCase || ignoresCase(repo, signal),
  ]);
  const fold = (path: string) => (isFolded ? foldName(path) : path);

  const exact = new Set(paths.map(fold));
  const around = new Set([...exact].flatMap(foldersOf));
  const isInside = (path: string) => foldersOf(path).some((folder) => exact.has(folder));
  const isHit = (path: string) => exact.has(fold(path)) || around.has(fold(path)) || isInside(fold(path));

  const isFolder = (path: string) => path.endsWith("/");
  const folders = top.filter(isFolder).map(withoutSlash).filter(isHit);
  const inFolders = await mapBatches(folders, (batch) => list([...others, "--", ...batch], LITERAL_PATHS));
  const missing = new Set(deleted);
  const files = [
    ...top.filter((path) => !isFolder(path)),
    // What has a slash here is another repository, and Git does not say what is in it.
    ...inFolders.flat().map(withoutSlash),
    ...tracked.filter((path) => !missing.has(path)),
  ].filter(isHit);
  if (!isAll) return [...new Set(files)];

  // A folder in the place of a file counts by itself only when there is no file in it to name.
  const opened = new Set(folders.map(fold));
  const inOpened = paths.filter((path) => foldersOf(fold(path)).some((folder) => opened.has(folder)));
  const magic = isFolded ? ":(icase,literal)" : ":(literal)";
  const deeper = await mapBatches(
    inOpened.map((path) => magic + path),
    (batch) => list([...others, "--directory", "--", ...batch]),
  );
  const named = new Set(files.flatMap(foldersOf));
  const empty = [...folders, ...deeper.flat().filter(isFolder).map(withoutSlash)].filter(
    (path) => !named.has(path) && (exact.has(fold(path)) || isInside(fold(path))),
  );
  return [...new Set([...files, ...empty])];
}

/** The same for two names that a disk can take for one: it can ignore upper and lower case, and how accents are written. */
export const foldName = (path: string) => path.normalize("NFC").toLowerCase();

export const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** The folders around a path, from the outermost one. */
export function foldersOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}
