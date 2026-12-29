import type { AppError, Done } from "../../protocol";
import { AppFailure } from "../errors";
import { BASE_ENV, gitFailure, type Repo } from "./repo";
import { withWriteLock } from "./writeLock";

/**
 * `deadline` is when the request has to be over, on the clock of `performance.now()`. `signal` ends its waits and reads.
 * `onLate` gets a change of files that goes on after the request was answered.
 */
export type Limits = { deadline: number; signal?: AbortSignal; onLate?(change: Promise<unknown>): void };

/** For a request that contacts a remote or changes something. */
export const REQUEST_TIMEOUT_MS = 110_000;
export const requestDeadline = () => performance.now() + REQUEST_TIMEOUT_MS;

/** How much time of a request the wait for other actions leaves for the change itself. */
const RUN_MS = 30_000;
/** Stopping Git in the middle of a change leaves the result unknown, so none starts with less time than this. */
const MIN_RUN_MS = 5_000;

/** Runs `run`, which changes the repository, when no other action does. */
export function changeRepo<T>(repo: Repo, { deadline, signal }: Limits, run: () => Promise<T>): Promise<T> {
  return withWriteLock(repo.key, { signal, timeoutMs: Math.max(0, deadline - performance.now() - RUN_MS) }, run);
}

/**
 * The same for a change of the files of a worktree. Stopping that halfway would leave a mix of old and new files, so it
 * runs as long as it needs. Only the answer does not wait longer than `deadline`; the next action does.
 */
export async function changeFiles<T>(repo: Repo, limits: Limits, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<never>((_, reject) => {
    const error = { code: "timeout" as const, message: "Git is still at work.", unsettled: true as const };
    const giveUp = () => {
      reject(new AppFailure(error, "the change of the files goes on without an answer"));
      limits.onLate?.(change);
    };
    timer = setTimeout(giveUp, limits.deadline - performance.now());
  });
  const change = changeRepo(repo, limits, run);
  try {
    return await Promise.race([change, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long a command that changes something may take. Rejects when that is too short to start one. */
export function timeToChange(deadline: number): number {
  const left = deadline - performance.now();
  if (left >= MIN_RUN_MS) return left;
  const message = "Too little time was left, so the change was not started.";
  throw new AppFailure({ code: "timeout", message }, `${Math.round(left)} ms are left`);
}

/**
 * Runs a Git command that changes refs or settings on the machine of the repository, and contacts no remote. Returns
 * what Git had to say although it worked.
 */
export async function writeGit(
  { runner, cwd }: Repo,
  argv: string[],
  { deadline, stdin }: { deadline: number; stdin?: string },
): Promise<string> {
  const env = { ...BASE_ENV, GIT_NO_LAZY_FETCH: "1" };
  const start = performance.now();
  // Without a `signal`: a change that has started runs to its end.
  return orUnsettled(
    runner.run(argv, { cwd, env, stdin, timeoutMs: timeToChange(deadline) }).then((result) => {
      if (result.exitCode !== 0) throw gitFailure(argv, result, performance.now() - start);
      return result.stderr;
    }),
  );
}

/** Joins what two steps of a change have left behind. */
export function both({ warning: first }: Done, { warning: second }: Done): Done {
  if (!first || !second) return first || second ? { warning: first ?? second } : {};
  const join = (key: "message" | "detail", separator: string) =>
    [first[key], second[key]].filter(Boolean).join(separator);
  const warning: AppError = { ...first, message: join("message", " "), detail: join("detail", "\n\n") };
  return { warning };
}

/** For a read that has to tell how a change went. When it fails, nobody knows that. */
export async function afterChange<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    throw new AppFailure({ ...cause.error, unsettled: true }, `${cause.message}, after the change`);
  }
}

/** For a command that changes something: the error says so when nobody saw the command end. */
export async function orUnsettled<T>(command: Promise<T>): Promise<T> {
  try {
    return await command;
  } catch (cause) {
    if (!(cause instanceof AppFailure) || !cause.interrupted) throw cause;
    throw new AppFailure({ ...cause.error, unsettled: true }, cause.message);
  }
}
