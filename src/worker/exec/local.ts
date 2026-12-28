import { spawn } from "node:child_process";
import { AppFailure, hostError } from "../errors";
import { commandName, type Runner } from "./runner";

/** Set when Orca was started from a Git hook or alias. They would point every command at that other repository. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

/** Runs the `git` of this machine. */
export const localRunner: Runner = {
  run(argv, { cwd, env, timeoutMs, signal, stdin }) {
    const inherited = { ...process.env };
    for (const name of REPOSITORY_VARIABLES) delete inherited[name];

    return new Promise((resolve, reject) => {
      const cancelled = () => hostError("cancelled", `git ${commandName(argv)} was cancelled`);
      if (signal?.aborted) return reject(cancelled());

      // Detached: in a session of its own, ssh has no terminal to ask in, and Git can be stopped with its children.
      const child = spawn("git", ["-C", cwd, ...argv], { env: { ...inherited, ...env }, detached: true });
      const stop = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (child.pid === undefined || child.exitCode !== null) return;
        try {
          process.kill(-child.pid);
        } catch (cause) {
          // It ended by itself just now.
          if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
        }
      };
      const abort = () => {
        stop();
        reject(cancelled());
      };
      signal?.addEventListener("abort", abort);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

      // Rejects without waiting for the exit: a child process of Git can keep the pipes open.
      const timer = setTimeout(() => {
        stop();
        reject(
          new AppFailure(
            { code: "timeout", message: `Git did not finish within ${Math.ceil(timeoutMs / 1000)} seconds.` },
            `git ${commandName(argv)} timed out after ${timeoutMs} ms`,
          ),
        );
      }, timeoutMs);

      child.on("error", (cause: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (cause.code === "ENOENT")
          reject(new AppFailure({ code: "git_missing", message: "Git is not installed." }, "git was not found"));
        else
          reject(
            new AppFailure(
              { code: "git_failed", message: "Git could not be started.", detail: cause.message },
              `git ${commandName(argv)} did not start`,
            ),
          );
      });
      child.on("close", (exitCode, killedBy) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve({
          exitCode: exitCode ?? 128,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString() || (killedBy ? `git was stopped by ${killedBy}` : ""),
        });
      });

      // Git can exit before it has read everything. Its exit code tells what happened, not the broken pipe.
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin);
    });
  },
};
