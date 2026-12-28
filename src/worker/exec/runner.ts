import { AppFailure } from "../errors";

export type RunOptions = {
  /** Folder that Git runs in, passed as `git -C`. */
  cwd: string;
  /** Added to the environment of the machine that runs Git. */
  env: Record<string, string>;
  /** `Infinity` for a command that must not be stopped halfway. */
  timeoutMs: number;
  signal?: AbortSignal;
  stdin?: string;
};

export type RunResult = { exitCode: number; stdout: string; stderr: string };

/** Runs `git` on the machine that holds the repository. */
export interface Runner {
  /**
   * `argv` is what follows `git`. Resolves for every exit code. Rejects with an `AppFailure` when Git could not
   * run to its end, and with the host error `cancelled` when `signal` aborts.
   */
  run(argv: string[], options: RunOptions): Promise<RunResult>;
}

/** The name of the Git command in `argv`, for error messages: `status` in `-c key=value status`. */
export function commandName(argv: string[]): string {
  if (argv[0] === "-c") return commandName(argv.slice(2));
  return argv[0].startsWith("--config-env=") ? commandName(argv.slice(1)) : argv[0];
}

export function timeoutFailure(argv: string[], timeoutMs: number): AppFailure {
  return new AppFailure(
    { code: "timeout", message: `Git did not finish within ${Math.ceil(timeoutMs / 1000)} seconds.` },
    `git ${commandName(argv)} timed out after ${timeoutMs} ms`,
    true,
  );
}
