import { basename, dirname } from "node:path";
import type { OrcaWorkerApi } from "orca/worker";
import type { RepoInfo } from "../protocol";
import { AppFailure, hostError } from "./errors";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { sshRunner } from "./exec/ssh";
import { openRepo, requireGit, type Repo } from "./git/repo";
import { findRemotePath, listEnvironments, readHostName, type Environment } from "./orcaCli";

export type Workspace = { repo: Repo; host: string | null };

/** A machine that runs Git. `key` tells it from the others, and `host` is its name, null for this one. */
type Machine = { runner: Runner; key: string; host: string | null };

const THIS_MACHINE: Machine = { runner: localRunner, key: "local", host: null };

export type Workspaces = {
  /** Finds the repository of an Orca workspace and checks that the Git there can be used. */
  open(id: string, signal?: AbortSignal): Promise<Workspace>;
  /** The same for a workspace that is already open. */
  find(id: string, signal?: AbortSignal): Promise<Workspace>;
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
      return { repo: await openRepo(runner, key, path, signal), host };
    });
    if (host !== null) remembered.set(id, workspace);
    else remembered.delete(id);
    return workspace;
  }

  return {
    open: (id, signal) => load(id, true, signal),
    find: async (id, signal) => remembered.get(id) ?? load(id, false, signal),
    forget: (id) => void remembered.delete(id),
  };
}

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
