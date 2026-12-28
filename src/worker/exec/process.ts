import { spawn } from "node:child_process";
import { constants } from "node:os";
import { hostError } from "../errors";

export type ProcessOptions = {
  /** For error messages. */
  name: string;
  env: NodeJS.ProcessEnv;
  /** `Infinity` for no limit. */
  timeoutMs: number;
  signal?: AbortSignal;
  stdin?: string;
};

export type Outcome =
  | { kind: "exited"; exitCode: number; stdout: Buffer; stderr: string }
  | { kind: "timed out"; stdout: Buffer }
  | { kind: "not started"; cause: NodeJS.ErrnoException };

/** How long to wait for the last errors of a program that has ended while something else keeps stderr open. */
const STDERR_GRACE_MS = 100;

/** Runs a program of this machine without a shell. Rejects only with the host error `cancelled`, when `signal` aborts. */
export function runProcess(command: string, args: string[], options: ProcessOptions): Promise<Outcome> {
  const { name, env, timeoutMs, signal, stdin } = options;
  return new Promise((resolve, reject) => {
    const cancelled = () => hostError("cancelled", `${name} was cancelled`);
    if (signal?.aborted) return reject(cancelled());

    // Detached: in a session of its own, ssh has no terminal to ask in, and a program can be stopped with its children.
    const child = spawn(command, args, { env, detached: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let exit: { exitCode: number | null; killedBy: NodeJS.Signals | null } | null = null;
    let grace: ReturnType<typeof setTimeout> | undefined;

    const settle = (finish: () => void) => {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
      child.stdout.destroy();
      child.stderr.destroy();
      finish();
    };
    const stop = () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      try {
        process.kill(-child.pid);
      } catch (cause) {
        // It ended by itself just now.
        if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
      }
    };
    // Both settle without waiting for the exit: a child process can keep the pipes open.
    const abort = () => {
      stop();
      settle(() => reject(cancelled()));
    };
    const onTimeout = () => {
      stop();
      settle(() => resolve({ kind: "timed out", stdout: Buffer.concat(stdout) }));
    };
    const timer = timeoutMs === Infinity ? undefined : setTimeout(onTimeout, timeoutMs);
    signal?.addEventListener("abort", abort);

    // Not the `close` event, which waits for stderr too: an ssh connection that stays open in the background, or a
    // credential helper that does, can hold that one.
    const conclude = () => {
      if (!exit || !child.stdout.readableEnded) return;
      const { exitCode, killedBy } = exit;
      const finish = () =>
        settle(() =>
          resolve({
            kind: "exited",
            // As a shell reports it, which is how it comes back from an SSH host.
            exitCode: exitCode ?? 128 + (killedBy ? constants.signals[killedBy] : 0),
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr).toString() || (killedBy ? `${command} was stopped by ${killedBy}` : ""),
          }),
        );
      if (child.stderr.readableEnded) finish();
      else grace ??= setTimeout(finish, STDERR_GRACE_MS);
    };
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdout.on("end", conclude);
    child.stderr.on("end", conclude);
    child.on("exit", (exitCode, killedBy) => {
      exit = { exitCode, killedBy };
      conclude();
    });
    child.on("error", (cause) => settle(() => resolve({ kind: "not started", cause })));

    // A program can exit before it has read everything. Its exit code tells what happened, not the broken pipe.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}
