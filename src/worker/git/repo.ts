import { isAbsolute } from "node:path";
import { MIN_GIT } from "../../protocol";
import { AppFailure, classifyGitFailure, toDetail } from "../errors";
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
export const BASE_ENV = {
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  // Empty and not unset: that also switches off `core.askPass`.
  GIT_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
};

/** For every command that gets a path of the repository. Git would take `*` and `[` in one for a pattern. */
export const LITERAL_PATHS = { GIT_LITERAL_PATHSPECS: "1" };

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
  { env, ...options }: { signal?: AbortSignal; stdin?: string; env?: Record<string, string> } = {},
  isSuccess?: (result: RunResult) => boolean,
): Promise<string> {
  const allEnv = { ...READ_OPTIONS.env, ...env };
  return runGit(runner, argv, { ...READ_OPTIONS, ...options, env: allEnv, cwd }, isSuccess);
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

/** For the functions that choose the environment: `readGit`, `runRemoteGit` and `runOnFiles`. */
export async function runGit(
  runner: Runner,
  argv: string[],
  options: RunOptions,
  isSuccess: (result: RunResult) => boolean = () => false,
): Promise<string> {
  const start = performance.now();
  const result = await runner.run(argv, options);
  if (result.exitCode === 0 || isSuccess(result)) return result.stdout;
  throw gitFailure(argv, result, performance.now() - start);
}

/** Describes a Git command that ended without success. */
export function gitFailure(argv: string[], { exitCode, stderr }: RunResult, elapsedMs: number): AppFailure {
  // 128 and the number of a signal. Git itself ends with 129 when it does not know an option.
  const isKilled = exitCode > 128 && exitCode <= 143 && !/^usage: git/m.test(stderr);
  const error = classifyGitFailure(stderr);
  return new AppFailure(
    isKilled ? { ...error, code: "git_failed", message: "Git was stopped before it was done." } : error,
    `git ${commandName(argv)} exited with ${exitCode} after ${Math.round(elapsedMs)} ms`,
    isKilled,
  );
}

/** Finds the repository that holds the folder `path`. `hostKey` stands for the machine of `runner`. */
export async function openRepo(runner: Runner, hostKey: string, path: string, signal?: AbortSignal): Promise<Repo> {
  // Git ignores an empty `-C` and would read the folder the worker runs in.
  if (!isAbsolute(path)) {
    throw new AppFailure({ code: "not_a_repo", message: "This workspace has no folder." }, "the workspace has no path");
  }
  const revParse = async (...options: string[]) => {
    const output = await readGit({ runner, cwd: path }, ["rev-parse", "--path-format=absolute", ...options], {
      signal,
    });
    return output.replace(/\n$/, "");
  };
  const options = ["--show-toplevel", "--git-dir", "--git-common-dir"];
  let paths = (await revParse(...options)).split("\n");
  // A path can contain the newline that separates them. One command for each path then.
  if (paths.length !== options.length) paths = await Promise.all(options.map((option) => revParse(option)));
  const [cwd, gitDir, commonDir] = paths;
  return { runner, cwd, gitDir, commonDir, key: `${hostKey}:${commonDir}` };
}

/** Rejects when the machine of `runner` has no Git that MinimalGit can use. */
export async function requireGit(runner: Runner, signal?: AbortSignal): Promise<void> {
  const required = `MinimalGit needs Git ${MIN_GIT.major}.${MIN_GIT.minor} or later`;
  const { exitCode, stdout, stderr } = await runner
    .run(["version"], { ...READ_OPTIONS, cwd: "/", signal })
    .catch((cause: unknown) => {
      if (!(cause instanceof AppFailure) || cause.error.code !== "git_missing") throw cause;
      throw new AppFailure({ ...cause.error, message: `${required}, but it is not installed here.` }, cause.message);
    });
  // macOS has a `git` that only asks to install the developer tools; it exits with 1.
  const version = /^git version ((\d+)\.(\d+)\S*)/.exec(stdout);
  if (exitCode !== 0 || !version) {
    throw new AppFailure(
      { code: "git_missing", message: `${required}, but it does not run here.`, detail: toDetail(stderr || stdout) },
      `git version exited with ${exitCode}`,
    );
  }
  const [, found, major, minor] = version;
  if (Number(major) < MIN_GIT.major || (Number(major) === MIN_GIT.major && Number(minor) < MIN_GIT.minor)) {
    throw new AppFailure(
      { code: "git_missing", message: `${required}, but found ${found}.`, detail: toDetail(stdout), gitVersion: found },
      `git version is ${found}`,
    );
  }
}
