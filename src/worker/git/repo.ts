import { AppFailure, classifyGitFailure } from "../errors";
import { commandName, type Runner, type RunOptions, type RunResult } from "../exec/runner";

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

/** For every command. Git, ssh and the credential helpers fail instead of asking. */
const BASE_ENV = {
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  // Empty and not unset: that also switches off `core.askPass`.
  GIT_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
};

/** For every command that changes nothing. */
export const READ_OPTIONS = {
  // GIT_NO_LAZY_FETCH: in a partial clone, reading a missing object fails instead of contacting the remote.
  // Older versions of Git ignore it.
  env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  timeoutMs: 30_000,
};

/** Runs a Git command that changes nothing, and returns what it printed. `isSuccess` is that of `runRemoteGit`. */
export async function readGit(
  { runner, cwd }: Pick<Repo, "runner" | "cwd">,
  argv: string[],
  options: { signal?: AbortSignal; stdin?: string } = {},
  isSuccess?: (result: RunResult) => boolean,
): Promise<string> {
  return runGit(runner, argv, { ...READ_OPTIONS, ...options, cwd }, isSuccess);
}

/** Runs a Git command that contacts a remote. `isSuccess` accepts results besides exit code 0. */
export async function runRemoteGit(
  { runner, cwd }: Pick<Repo, "runner" | "cwd">,
  argv: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
  isSuccess?: (result: RunResult) => boolean,
): Promise<string> {
  return runGit(runner, argv, { ...options, env: BASE_ENV, cwd }, isSuccess);
}

async function runGit(
  runner: Runner,
  argv: string[],
  options: RunOptions,
  isSuccess: (result: RunResult) => boolean = () => false,
): Promise<string> {
  const start = performance.now();
  const result = await runner.run(argv, options);
  if (result.exitCode === 0 || isSuccess(result)) return result.stdout;
  const elapsed = Math.round(performance.now() - start);
  throw new AppFailure(
    classifyGitFailure(result.stderr),
    `git ${commandName(argv)} exited with ${result.exitCode} after ${elapsed} ms`,
  );
}
