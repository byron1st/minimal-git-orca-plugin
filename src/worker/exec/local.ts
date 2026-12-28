import { AppFailure } from "../errors";
import { runProcess } from "./process";
import { commandName, timeoutFailure, type Runner } from "./runner";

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
  async run(argv, { cwd, env, ...options }) {
    const inherited = { ...process.env };
    for (const name of REPOSITORY_VARIABLES) delete inherited[name];

    const name = `git ${commandName(argv)}`;
    const outcome = await runProcess("git", ["-C", cwd, ...argv], { ...options, name, env: { ...inherited, ...env } });
    switch (outcome.kind) {
      case "exited":
        return { ...outcome, stdout: outcome.stdout.toString() };
      case "timed out":
        throw timeoutFailure(argv, options.timeoutMs);
      case "not started":
        if (outcome.cause.code === "ENOENT") {
          throw new AppFailure({ code: "git_missing", message: "Git is not installed." }, "git was not found");
        }
        throw new AppFailure(
          { code: "git_failed", message: "Git could not be started.", detail: outcome.cause.message },
          `${name} did not start`,
        );
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  },
};
