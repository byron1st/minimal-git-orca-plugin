import { AppFailure, classifyGitFailure } from "../errors";
import { commandName, type Runner } from "../exec/runner";

export type Repo = {
  runner: Runner;
  /** Top folder of the current worktree. */
  cwd: string;
  gitDir: string;
  /** The `.git` folder that all worktrees share. */
  commonDir: string;
  /** Host and `commonDir`. The same for every worktree of a repository. */
  key: string;
};

/** For every command that changes nothing. */
export const READ_OPTIONS = {
  // GIT_NO_LAZY_FETCH: in a partial clone, reading a missing object fails instead of contacting the remote.
  // Older versions of Git ignore it.
  env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  timeoutMs: 30_000,
};

/** Runs a Git command that changes nothing, and returns what it printed. */
export async function readGit(
  { runner, cwd }: Pick<Repo, "runner" | "cwd">,
  argv: string[],
  options: { signal?: AbortSignal; stdin?: string } = {},
): Promise<string> {
  const start = performance.now();
  const result = await runner.run(argv, { ...READ_OPTIONS, ...options, cwd });
  if (result.exitCode === 0) return result.stdout;
  const elapsed = Math.round(performance.now() - start);
  throw new AppFailure(
    classifyGitFailure(result.stderr),
    `git ${commandName(argv)} exited with ${result.exitCode} after ${elapsed} ms`,
  );
}
