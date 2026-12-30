import { useEffect, useRef, useState } from "react";
import type { AppError, Result } from "../../protocol";
import { ask } from "./ask";
import type { ToastMessage } from "./refresh";

/** Something went wrong, and what the user can do about it besides closing the dialog. */
export type Problem = {
  title: string;
  text: string;
  detail?: string;
  /** Those in the way, when that is the problem. */
  files?: string[];
  /** There are more than those. */
  filesTruncated?: boolean;
  /** The folder that this is about. */
  path?: string;
  next?:
    "review" | "refresh" | "push" | "review force push" | "open workspace" | "stash" | "merge" | "rebase" | "resolve";
  /** A second offer, such as Rebase beside Merge. */
  also?: "rebase";
};

export type DialogWork = {
  busy: "reading" | "changing" | null;
  problem: Problem | null;
  /** Waits for a request that only prepares. When the dialog is closed first, it never settles, so nothing follows. */
  read<T>(request: Promise<Result<T>>): Promise<Result<T>>;
  /** Waits for a request that changes something. Whatever comes of it, the repository is read again. */
  change<T>(request: Promise<Result<T>>): Promise<Result<T>>;
  /** Ends the dialog with a message. `warning` is about what the change left behind. */
  finish(title: string, warning?: AppError): void;
  /** Shows the problem in the place of the dialog, or as a message when that was closed in the meantime. */
  fail(problem: Problem): void;
  /** Goes back from the problem to the dialog. */
  restart(): void;
  /** Whether the dialog is still there, so that something can follow the change. */
  isOpen(): boolean;
};

type Options = { onChanged(): void; say(toast: ToastMessage): void; onClose(): void };

/** The requests of a dialog. A change that was started goes on without it, and its result is told either way. */
export function useDialogWork({ onChanged, say, onClose }: Options): DialogWork {
  const [busy, setBusy] = useState<DialogWork["busy"]>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  async function wait<T>(kind: "reading" | "changing", request: Promise<Result<T>>): Promise<Result<T>> {
    setBusy(kind);
    const result = await ask(request);
    setBusy(null);
    return result;
  }

  return {
    busy,
    problem,
    async read(request) {
      const result = await wait("reading", request);
      return isOpen.current ? result : new Promise(() => undefined);
    },
    async change(request) {
      const result = await wait("changing", request);
      onChanged();
      return result;
    },
    finish(title, warning) {
      say(
        warning ? { kind: "warning", title, text: warning.message, detail: warning.detail } : { kind: "done", title },
      );
      if (isOpen.current) onClose();
    },
    fail(next) {
      if (isOpen.current) setProblem(next);
      else {
        const { title, text, path, files } = next;
        const detail = next.detail ?? files?.join("\n");
        say({ kind: "failed", title, text: path === undefined ? text : `${text} ${path}`, detail });
      }
    },
    restart: () => setProblem(null),
    isOpen: () => isOpen.current,
  };
}

/** Runs the work of a dialog that has nothing to ask first, once. */
export function useStart(isReady: boolean, run: () => void): void {
  // The ref holds when React runs effects twice in development.
  const hasStarted = useRef(!isReady);
  useEffect(() => {
    if (hasStarted.current) return;
    hasStarted.current = true;
    run();
  });
}

/**
 * Describes the failure of a change. `action` is what was tried, such as `delete main`, and `done` the same as if it
 * had worked. `remote` is the remote that took part, and `place` where the result can be seen otherwise.
 */
export function describeFailure(
  error: AppError,
  { action, done, remote, place = "the graph" }: { action: string; done: string; remote?: string; place?: string },
): Problem {
  const { message: text, detail, files, filesTruncated } = error;
  if (!error.unsettled) return { title: `Could not ${action}`, text, detail, files, filesTruncated };
  const where = remote === undefined ? `Look at ${place}` : `Refresh to see what ${remote} has`;
  return {
    title: "The result is not known",
    text: `${text} Git may still have ${done}, or may do so soon. ${where} before you try again.`,
    detail,
    next: remote === undefined ? undefined : "refresh",
  };
}
