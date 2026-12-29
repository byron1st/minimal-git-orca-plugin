import type { HistoryInput } from "../../protocol";
import { foldersOf } from "./inTheWay";
import { readGit, type Repo } from "./repo";
import type { Arriving } from "./workingTree";

/** What a history action does to the files. `tree` is null when it takes a root commit back: no files come from there. */
export type Effect = { written: Set<string>; arriving: Arriving | null };

/**
 * The paths that a history action can write, also those that it only writes on the way. More than it will write do no
 * harm: they matter only where a file is in their way that Git does not track. `bases` are the merge bases of HEAD and
 * the target, and `parent` is the one that the user chose for a merge commit.
 */
export async function readEffect(
  repo: Repo,
  { action, commit }: Pick<HistoryInput, "action" | "commit">,
  { bases, parent }: { bases: string[]; parent: string | null },
  signal?: AbortSignal,
): Promise<Effect> {
  const between = (from: string, to: string) => readPaths(repo, [from, to], signal);
  const moved = (from: string, to: string) => readMovedFolders(repo, from, to, signal);
  switch (action) {
    case "merge": {
      const [incoming, ours, ...folders] = await Promise.all([
        Promise.all(bases.map((base) => between(base, commit))).then((lists) => lists.flat()),
        Promise.all(bases.map((base) => between(base, "HEAD"))).then((lists) => lists.flat()),
        ...bases.flatMap((base) => [moved(base, "HEAD"), moved(base, commit)]),
      ]);
      const written = new Set([...incoming, ...follow([...incoming, ...ours], folders.flat())]);
      return { written, arriving: { tree: commit, paths: written } };
    }
    case "rebase": {
      const [onto, own, ...folders] = await Promise.all([
        between("HEAD", commit),
        // Commit by commit: a file that one adds and a later one deletes is on the disk in between.
        readLoggedPaths(repo, `${commit}..HEAD`, signal),
        ...bases.flatMap((base) => [moved(base, "HEAD"), moved(base, commit)]),
      ]);
      const changed = [...onto, ...own];
      return { written: new Set([...changed, ...follow(changed, folders.flat())]), arriving: { tree: commit } };
    }
    case "pick":
    case "revert": {
      if (parent === null) {
        const written = new Set(await readPaths(repo, ["--root", commit], signal));
        return { written, arriving: action === "pick" ? { tree: commit, paths: written } : null };
      }
      // A revert is a cherry-pick from the commit to its parent.
      const [from, to] = action === "pick" ? [parent, commit] : [commit, parent];
      const [changed, folders] = await Promise.all([between(from, to), moved(from, "HEAD")]);
      const written = new Set([...changed, ...follow(changed, folders)]);
      return { written, arriving: { tree: to, paths: written } };
    }
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export async function readPaths(repo: Repo, trees: string[], signal?: AbortSignal): Promise<string[]> {
  const options = ["-r", "-z", "--name-only", "--no-commit-id", "--no-renames", "--ignore-submodules=none"];
  return split(await readGit(repo, ["diff-tree", ...options, ...trees, "--"], { signal }));
}

export async function readLoggedPaths(repo: Repo, range: string, signal?: AbortSignal): Promise<string[]> {
  const options = ["-z", "--format=", "--name-only", "--no-merges", "--no-renames", "--ignore-submodules=none"];
  return split(await readGit(repo, ["log", ...options, "--no-show-signature", range, "--"], { signal }));
}

const split = (output: string) => output.split("\0").filter(Boolean);

/**
 * The folders that one side has renamed. Git puts the files there that the other side has added to the old folder. Only
 * files that are the same before and after tell of it here, because to compare others reads all of them.
 */
export async function readMovedFolders(
  repo: Repo,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<[string, string][]> {
  const options = ["-r", "-z", "--name-status", "--find-renames=100%", "--diff-filter=R", "--ignore-submodules=none"];
  // Triples of a score, the old and the new path.
  const fields = split(await readGit(repo, ["diff-tree", ...options, from, to, "--"], { signal }));
  const renames: [string, string][] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) renames.push([fields[index + 1], fields[index + 2]]);
  return movedFolders(renames);
}

/** The folders that have moved along with files that are renamed from the first path to the second one. */
export function movedFolders(renames: [string, string][]): [string, string][] {
  const folders = new Map<string, [string, string]>();
  for (const rename of renames) {
    const [before, after] = rename.map((path) => path.split("/").slice(0, -1));
    // `a/x` to `b/x` is a new name for `a` too.
    while (before.join("/") !== after.join("/")) {
      const names: [string, string] = [before.join("/"), after.join("/")];
      folders.set(names.join("\0"), names);
      if (before.pop() !== after.pop()) break;
    }
  }
  return [...folders.values()];
}

/** Where `paths` end when they follow the folders around them. */
export function follow(paths: string[], folders: [string, string][]): string[] {
  if (folders.length === 0) return [];
  const targets = new Map<string, string[]>();
  for (const [before, after] of folders) targets.set(before, [...(targets.get(before) ?? []), after]);
  return paths.flatMap((path) =>
    ["", ...foldersOf(path)].flatMap((folder) =>
      (targets.get(folder) ?? []).map((after) => {
        const rest = folder === "" ? path : path.slice(folder.length + 1);
        return after === "" ? rest : `${after}/${rest}`;
      }),
    ),
  );
}
