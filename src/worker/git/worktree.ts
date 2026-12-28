import type { Worktree } from "../../protocol";
import { dirname, resolve } from "node:path/posix";
import { readGit, type Repo } from "./repo";

export async function listWorktrees(repo: Repo, signal?: AbortSignal): Promise<Worktree[]> {
  const output = await readGit(repo, ["worktree", "list", "--porcelain", "-z"], { signal });
  // Every attribute ends with NUL, and every worktree with one more.
  const entries = output
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      const attributes = new Map(
        entry.split("\0").map((attribute): [string, string] => {
          const [name] = attribute.split(" ", 1);
          return [name, attribute.slice(name.length + 1)];
        }),
      );
      const commit = attributes.get("HEAD") ?? "";
      return {
        path: attributes.get("worktree") ?? "",
        branch: attributes.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
        commit: /^0*$/.test(commit) ? null : commit,
        prunable: attributes.has("prunable"),
        bare: attributes.has("bare"),
      };
    });

  // Git lists the main worktree first, and in a submodule it names the wrong folder for it.
  if (repo.gitDir === repo.commonDir) entries[0].path = repo.cwd;
  return entries
    .filter(({ bare }) => !bare)
    .map(({ path, branch, commit, prunable }) => ({ path, branch, commit, current: path === repo.cwd, prunable }));
}

/** Where Git notes the branches that a rebase or a bisect moves once it ends. HEAD is detached until then. */
const OPERATION_FILES = [
  "rebase-merge/head-name",
  "rebase-apply/head-name",
  "rebase-merge/update-refs",
  "BISECT_START",
];

/** The path of a worktree that has the branch checked out, or will have it when a rebase or a bisect ends. */
export async function findCheckout(repo: Repo, branch: string, signal?: AbortSignal): Promise<string | null> {
  const files = [...OPERATION_FILES, "gitdir"].flatMap((file) => [file, `:(glob)worktrees/*/${file}`]);
  const [worktrees, notes] = await Promise.all([
    listWorktrees(repo, signal),
    // Only Git runs on the machine of the repository. This is how it prints files, as `path NUL line`.
    readGit(
      { ...repo, cwd: repo.commonDir },
      [
        ...["grep", "--no-index", "--no-color", "--no-line-number", "--no-column"],
        ...["-a", "-H", "-z", "-e", "", "--", ...files],
      ],
      { signal },
      // 1 means that there are none.
      ({ exitCode }) => exitCode === 1,
    ),
  ]);
  const checkout = worktrees.find((worktree) => worktree.branch === branch);
  if (checkout) return checkout.path;

  const lines = notes
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\0", 2));
  // `BISECT_START` has the short name.
  const note = lines.find(
    ([file, text]) => !file.endsWith("gitdir") && (text === `refs/heads/${branch}` || text === branch),
  );
  if (!note) return null;
  const folder = /^worktrees\/[^/]+/.exec(note[0])?.[0];
  if (folder === undefined) return repo.gitDir === repo.commonDir ? repo.cwd : dirname(repo.commonDir);
  const [, gitFile = folder] = lines.find(([file]) => file === `${folder}/gitdir`) ?? [];
  return dirname(resolve(repo.commonDir, folder, gitFile));
}
