import { basename, dirname, isAbsolute } from "node:path";
import type { OrcaWorkerApi } from "orca/worker";
import type { RepoInfo } from "../protocol";
import { AppFailure, toDetail } from "./errors";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { READ_OPTIONS, readGit, type Repo } from "./git/repo";

/** `git worktree list --porcelain -z` needs it. */
const MIN_GIT = { major: 2, minor: 36 };

export type Workspace = { repo: Repo; host: string | null };

/** Finds the repository of an Orca workspace. Keeps nothing in memory: the folder can change at any time. */
export async function findWorkspace(orca: OrcaWorkerApi, id: string, signal?: AbortSignal): Promise<Workspace> {
  const { workspaces, truncated } = await orca.host.call("workspace.list");
  const workspace = workspaces.find((candidate) => candidate.id === id);
  if (!workspace) {
    throw new AppFailure(
      { code: "not_a_repo", message: "Orca does not list this workspace." },
      `workspace ${id} is not among the ${workspaces.length} of workspace.list${truncated ? " (truncated)" : ""}`,
    );
  }
  if (workspace.hostId !== null && workspace.hostId !== "local") {
    throw new AppFailure(
      { code: "host_unsupported", message: "MinimalGit cannot open repositories on other hosts yet." },
      `workspace ${id} is on ${workspace.hostId}`,
    );
  }
  return { repo: await openRepo(localRunner, "local", workspace.path, signal), host: null };
}

export function describeWorkspace({ repo, host }: Workspace): RepoInfo {
  // `/code/app/.git` and `/code/app/.bare` are both `app`; a submodule has `.git/modules/<name>`.
  const folder = basename(repo.commonDir);
  const name = folder.startsWith(".") ? basename(dirname(repo.commonDir)) : folder.replace(/\.git$/, "");
  return { name, key: repo.key, host, worktreePath: repo.cwd };
}

async function openRepo(runner: Runner, hostKey: string, path: string, signal?: AbortSignal): Promise<Repo> {
  // Git ignores an empty `-C` and would read the folder the worker runs in.
  if (!isAbsolute(path)) {
    throw new AppFailure({ code: "not_a_repo", message: "This workspace has no folder." }, "the workspace has no path");
  }
  await requireGit(runner, signal);
  // One command for each path, because a path can contain the newline that would separate them.
  const revParse = async (option: string) =>
    (await readGit({ runner, cwd: path }, ["rev-parse", "--path-format=absolute", option], { signal })).replace(
      /\n$/,
      "",
    );
  const [cwd, gitDir, commonDir] = await Promise.all([
    revParse("--show-toplevel"),
    revParse("--git-dir"),
    revParse("--git-common-dir"),
  ]);
  return { runner, cwd, gitDir, commonDir, key: `${hostKey}:${commonDir}` };
}

async function requireGit(runner: Runner, signal?: AbortSignal): Promise<void> {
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
      { code: "git_missing", message: `${required}, but found ${found}.` },
      `git version is ${found}`,
    );
  }
}
