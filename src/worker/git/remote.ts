import { readGit, type Repo } from "./repo";

/** Names of the remotes that have a URL. */
export async function listRemotes(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(repo, ["config", "--list", "--name-only", "-z"], { signal });
  const names = output.split("\0").flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
  return [...new Set(names)];
}
