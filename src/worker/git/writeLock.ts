import { AppFailure, hostError } from "../errors";

/** By repository key: settles when the last action in the queue has ended. Lives as long as the actions do. */
const queues = new Map<string, Promise<void>>();

/**
 * Runs actions that change the same repository one at a time, in the order they were asked for. An abort or
 * `timeoutMs` ends only the wait: such an action never runs, and one that has started is not stopped.
 */
export async function withWriteLock<T>(
  key: string,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  run: () => Promise<T>,
): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (release = resolve));
  const queue = before.then(() => ended);
  queues.set(key, queue);
  void queue.then(() => {
    if (queues.get(key) === queue) queues.delete(key);
  });
  try {
    await waitFor(before, timeoutMs, signal);
    return await run();
  } finally {
    release();
  }
}

function waitFor(turn: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => settle(() => reject(hostError("cancelled", "The action was cancelled before its turn")));
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      finish();
    };
    const timer = setTimeout(() => {
      const error = { code: "repo_locked" as const, message: "Another action is still running in this repository." };
      settle(() => reject(new AppFailure(error, `waited ${timeoutMs} ms for the action before`)));
    }, timeoutMs);
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel);
    void turn.then(() => settle(resolve));
  });
}
