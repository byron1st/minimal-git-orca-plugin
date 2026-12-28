import type { Result } from "../../protocol";

/** Turns a rejected request into an error like any other: the worker is stopped, crashed or too slow. */
export async function ask<T>(request: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await request;
  } catch (cause) {
    console.error("[minimal-git] The worker did not answer", cause);
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      ok: false,
      error: { code: "git_failed", message: "The plugin worker did not answer.", detail, unsettled: true },
    };
  }
}
