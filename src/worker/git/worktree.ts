import type { Worktree } from "../../protocol";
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
