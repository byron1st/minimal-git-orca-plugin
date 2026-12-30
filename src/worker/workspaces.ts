import { basename, dirname } from "node:path";
import { join, normalize } from "node:path/posix";
import type { OrcaWorkerApi } from "orca/worker";
import type { OpenedConfig, OpenedConflict, OpenedWorktree, RepoInfo } from "../protocol";
import { AppFailure, hostError, toDetail } from "./errors";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { sshRunner } from "./exec/ssh";
import { openRepo, readGit, requireGit, type Repo } from "./git/repo";
import { findRemotePath, findRemoteWorkspace, listEnvironments, readHostName, type Environment } from "./orcaCli";

/** `machine` is the key of the machine that holds the repository. */
export type Workspace = { repo: Repo; host: string | null; machine: string };

/** A machine that runs Git. `key` tells it from the others, and `host` is its name, null for this one. */
type Machine = { runner: Runner; key: string; host: string | null };

const THIS_MACHINE: Machine = { runner: localRunner, key: "local", host: null };

export type Workspaces = {
  /** Finds the repository of an Orca workspace and checks that the Git there can be used. */
  open(id: string, signal?: AbortSignal): Promise<Workspace>;
  /** The same for a workspace that is already open. */
  find(id: string, signal?: AbortSignal): Promise<Workspace>;
  /** Shows the workspace of another worktree of the same repository in Orca. */
  openWorktree(from: Workspace, path: string, signal?: AbortSignal): Promise<OpenedWorktree>;
  /** Opens the config file of the repository in Orca. `id` is that of the workspace `from`. */
  openConfig(from: Workspace, id: string, signal?: AbortSignal): Promise<OpenedConfig>;
  /** Opens a conflicted file of this worktree in the editor of Orca. */
  openConflict(from: Workspace, id: string, path: string, signal?: AbortSignal): Promise<OpenedConflict>;
  /** Looks everything up again the next time, because a request has failed. */
  forget(id: string): void;
};

export function createWorkspaces(orca: OrcaWorkerApi): Workspaces {
  /**
   * Workspaces on other hosts, where looking them up takes `orca` commands and a round trip. Those of this machine are
   * looked up every time: the folder can change at any time.
   */
  const remembered = new Map<string, Workspace>();

  async function locate(id: string, signal?: AbortSignal): Promise<{ path: string; machine: Machine }> {
    const { workspaces, truncated } = await orca.host.call("workspace.list");
    const workspace = workspaces.find((candidate) => candidate.id === id);
    if (!workspace) {
      const context = `workspace ${id} is not among the ${workspaces.length} of workspace.list${truncated ? " (truncated)" : ""}`;
      return locateOnServers(id, context, signal);
    }
    const { path, hostId } = workspace;
    if (hostId === null || hostId === "local") return { path, machine: THIS_MACHINE };
    if (hostId.startsWith("ssh:")) return { path, machine: await sshMachine(hostId.slice("ssh:".length), signal) };
    const environment = (await listEnvironments(signal)).find((each) => hostId === `runtime:${each.id}`);
    if (environment) return { path, machine: await serverMachine(environment, signal) };
    throw new AppFailure(
      { code: "host_unsupported", message: "MinimalGit does not know the host of this workspace." },
      `workspace ${id} is on ${hostId}`,
    );
  }

  async function load(id: string, checksGit: boolean, signal?: AbortSignal): Promise<Workspace> {
    const { path, machine } = await locate(id, signal);
    const { runner, key, host } = machine;
    const workspace = await withHost(host, async () => {
      // Not at the same time: over SSH the first command opens the connection that the second one uses.
      if (checksGit) await requireGit(runner, signal);
      return { repo: await openRepo(runner, key, path, signal), host, machine: key };
    });
    if (host !== null) remembered.set(id, workspace);
    else remembered.delete(id);
    return workspace;
  }

  /**
   * The folders that a worktree of the repository can be listed with, or null when there is no such worktree at `path`.
   * `top` is its folder as Git names it.
   */
  async function findWorktree(
    { repo, machine }: Workspace,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ top: string; isFolder(path: string): boolean } | null> {
    // What Git says about its worktrees can be old or wrong, so this looks at the folder itself.
    const target = await openRepo(repo.runner, machine, path, signal).catch((cause: unknown) => {
      if (cause instanceof AppFailure && cause.error.code === "not_a_repo") return null;
      throw cause;
    });
    if (target?.key !== repo.key) return null;
    // A worktree that has lost its `.git` file is only a folder of the worktree around it.
    const prefix = await readGit({ runner: repo.runner, cwd: path }, ["rev-parse", "--show-prefix"], { signal });
    if (prefix.trim() !== "") return null;
    const folders = [path, target.cwd].map(plainPath);
    return { top: target.cwd, isFolder: (each) => folders.includes(plainPath(each)) };
  }

  async function openWorktree(from: Workspace, path: string, signal?: AbortSignal): Promise<OpenedWorktree> {
    const worktree = await findWorktree(from, path, signal);
    if (!worktree) return { kind: "gone" };
    const { id: workspaceId, truncated } = await findWorkspaceAt(from.machine, worktree.isFolder, { signal });
    if (workspaceId === null) return { kind: "notListed", ...(truncated && { truncated }) };
    try {
      await orca.host.call("workspace.open", { workspaceId });
    } catch (cause) {
      throw new AppFailure(
        { code: "git_failed", message: "Orca could not open this workspace.", detail: reasonOf(cause) },
        `workspace.open failed for ${workspaceId}`,
      );
    }
    return { kind: "opened" };
  }

  async function openConfig(from: Workspace, id: string, signal?: AbortSignal): Promise<OpenedConfig> {
    const { commonDir } = from.repo;
    const path = join(commonDir, "config");
    // Orca opens only files inside a workspace. The main worktree is the one that has the `.git` folder in it.
    if (basename(commonDir) !== ".git") return { kind: "outside", path };
    try {
      const main = await findWorktree(from, dirname(commonDir), signal);
      if (!main || join(main.top, ".git") !== commonDir) return { kind: "outside", path };
      const { id: workspaceId, truncated } = await findWorkspaceAt(from.machine, main.isFolder, {
        preferred: id,
        signal,
      });
      if (workspaceId === null) return { kind: truncated ? "listTruncated" : "notListed", path };
      if (workspaceId !== id) await orca.host.call("workspace.open", { workspaceId });
      await orca.host.call("editor.open", { workspaceId, path: ".git/config" });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      orca.log(`config.open: ${reasonOf(cause)}`);
      // As after any other failure.
      remembered.delete(id);
      const { message, detail } = cause instanceof AppFailure ? cause.error : { detail: reasonOf(cause) };
      return { kind: "refused", path, detail: [message, detail].filter(Boolean).join("\n") };
    }
    return { kind: "opened" };
  }

  async function openConflict(
    from: Workspace,
    id: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<OpenedConflict> {
    try {
      await orca.host.call("editor.open", { workspaceId: id, path });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      orca.log(`conflict.open: ${reasonOf(cause)}`);
      remembered.delete(id);
      const { message, detail } = cause instanceof AppFailure ? cause.error : { detail: reasonOf(cause) };
      return { kind: "refused", path: join(from.repo.cwd, path), detail: [message, detail].filter(Boolean).join("\n") };
    }
    return { kind: "opened" };
  }

  /**
   * The id of the workspace in a folder of a machine, or null. If there are several, `preferred` comes first.
   * `truncated`: Orca did not list all of its workspaces.
   */
  async function findWorkspaceAt(
    machine: string,
    isFolder: (path: string) => boolean,
    { preferred, signal }: { preferred?: string; signal?: AbortSignal },
  ): Promise<{ id: string | null; truncated: boolean }> {
    const { workspaces, truncated } = await orca.host.call("workspace.list");
    const candidates = workspaces.filter(({ path }) => isFolder(path));
    const onMachine = candidates.filter(({ hostId }) => (hostId ?? THIS_MACHINE.key) === machine);
    const listed = onMachine.find(({ id }) => id === preferred) ?? onMachine[0];
    if (listed) return { id: listed.id, truncated };
    if (machine !== THIS_MACHINE.key) {
      // A paired server is the same machine as the SSH host that Orca reaches it through.
      const servers = (await listEnvironments(signal)).filter(({ sshTargetId }) => `ssh:${sshTargetId}` === machine);
      const onServer = candidates.find(({ hostId }) => servers.some(({ id }) => hostId === `runtime:${id}`));
      if (onServer) return { id: onServer.id, truncated };
      for (const server of servers) {
        const id = await findRemoteWorkspace(server, isFolder, signal);
        if (id !== null) return { id, truncated };
      }
    }
    return { id: null, truncated };
  }

  return {
    openWorktree,
    openConfig,
    openConflict,
    open: (id, signal) => load(id, true, signal),
    find: async (id, signal) => remembered.get(id) ?? load(id, false, signal),
    forget: (id) => void remembered.delete(id),
  };
}

/** Why a call to Orca failed. */
const reasonOf = (cause: unknown) => toDetail(cause instanceof Error ? cause.message : String(cause));

const plainPath = (path: string) => normalize(path).replace(/(?<=.)\/$/, "");

/** `workspace.list` leaves out the workspaces of paired Orca servers. */
async function locateOnServers(
  id: string,
  context: string,
  signal?: AbortSignal,
): Promise<{ path: string; machine: Machine }> {
  const environments = await listEnvironments(signal);
  // A server that is off can take long to fail, so the first one that has the workspace ends the search.
  const search = new AbortController();
  const stop = signal ? AbortSignal.any([signal, search.signal]) : search.signal;
  const failures: { name: string; reason: string }[] = [];
  const found = await Promise.any(
    environments.map(async (environment) => {
      const path = await findRemotePath(environment, id, stop).catch((cause: unknown) => {
        failures.push({ name: environment.name, reason: String(cause) });
        return null;
      });
      if (path === null) throw new Error(`${environment.name} does not have the workspace`);
      return { path, environment };
    }),
  ).catch(() => null);
  search.abort();
  if (signal?.aborted) throw hostError("cancelled", "The search for a workspace was cancelled");
  if (found) return { path: found.path, machine: await serverMachine(found.environment, signal) };
  if (failures.length > 0) {
    const [{ name }] = failures;
    const reasons = failures.map((failure) => `${failure.name}: ${failure.reason}`).join("; ");
    throw new AppFailure(
      { code: "host_unreachable", message: "Orca could not read the workspaces of this paired server.", host: name },
      `${context}, and not every paired server listed its own (${reasons})`,
    );
  }
  throw new AppFailure({ code: "git_failed", message: "Orca does not list this workspace." }, context);
}

async function serverMachine({ name, sshTargetId }: Environment, signal?: AbortSignal): Promise<Machine> {
  if (sshTargetId !== null) return sshMachine(sshTargetId, signal);
  throw new AppFailure(
    {
      code: "host_unsupported",
      message: `MinimalGit reaches a paired Orca server over SSH, and Orca has no SSH host for ${name}.`,
      host: name,
    },
    `the paired server ${name} has no sshTargetId`,
  );
}

async function sshMachine(targetId: string, signal?: AbortSignal): Promise<Machine> {
  const host = await readHostName(targetId, signal);
  return { runner: sshRunner(host), key: `ssh:${targetId}`, host };
}

/** Adds to a failure which host it happened on. */
async function withHost<T>(host: string | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (host === null || !(cause instanceof AppFailure)) throw cause;
    throw new AppFailure({ ...cause.error, host }, cause.message);
  }
}

export function describeWorkspace({ repo, host }: Workspace): RepoInfo {
  // `/code/app/.git` and `/code/app/.bare` are both `app`; a submodule has `.git/modules/<name>`.
  const folder = basename(repo.commonDir);
  const name = folder.startsWith(".") ? basename(dirname(repo.commonDir)) : folder.replace(/\.git$/, "");
  return { name, key: repo.key, host, worktreePath: repo.cwd };
}
