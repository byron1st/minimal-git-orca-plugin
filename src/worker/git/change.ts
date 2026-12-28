import { AppFailure } from "../errors";
import { BASE_ENV, runGit, type Repo } from "./repo";
import { withWriteLock } from "./writeLock";

/** `deadline` is when the request has to be over, on the clock of `performance.now()`. `signal` ends its waits and reads. */
export type Limits = { deadline: number; signal?: AbortSignal };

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

/** How long a command that changes something may take. */
export function timeToChange(deadline: number): number {
  const left = deadline - performance.now();
  if (left >= MIN_RUN_MS) return left;
  const message = "Reading the repository took too long, so the change was not started.";
  throw new AppFailure({ code: "timeout", message }, `${Math.round(left)} ms are left`);
}

/** Runs a Git command that changes refs or settings on the machine of the repository, and contacts no remote. */
export async function writeGit(
  { runner, cwd }: Repo,
  argv: string[],
  { deadline, stdin }: { deadline: number; stdin?: string },
): Promise<void> {
  const env = { ...BASE_ENV, GIT_NO_LAZY_FETCH: "1" };
  // Without a `signal`: a change that has started runs to its end.
  await orUnsettled(runGit(runner, argv, { cwd, env, stdin, timeoutMs: timeToChange(deadline) }));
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
