import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { AppFailure } from "./errors";
import { runProcess } from "./exec/process";
import { field } from "./field";

const TIMEOUT_MS = 15_000;

/** A paired Orca server. `sshTargetId` is the SSH host that Orca reaches it through, null when there is none. */
export type Environment = { id: string; name: string; sshTargetId: string | null };

/** The name of an SSH host of Orca, which is also what `ssh` takes. */
export async function readHostName(targetId: string, signal?: AbortSignal): Promise<string> {
  const rows = await readRows(["host", "list"], "hosts", signal);
  const row = rows.find((candidate) => [targetId, `ssh:${targetId}`].includes(textOf(candidate, "id") ?? ""));
  if (row === undefined) {
    throw unsupported("Orca does not list the SSH host of this workspace anymore.", `no SSH host ${targetId}`);
  }
  const name = textOf(row, "name");
  if (!name) throw unsupported("Orca does not say the name of this SSH host.", `SSH host ${targetId} has no name`);
  return name;
}

/** Takes only these fields: the rest of the output is pairing data. */
export async function listEnvironments(signal?: AbortSignal): Promise<Environment[]> {
  const rows = await readRows(["environment", "list"], "environments", signal);
  return rows.map((row) => {
    const id = textOf(row, "id");
    if (!id) throw unsupported("Orca lists a paired server without an id.", "an environment has no id");
    return {
      id,
      name: textOf(row, "name") || id,
      sshTargetId: textOf(field(row, "orcadDeployment"), "sshTargetId") || null,
    };
  });
}

/** The folder of a workspace on a paired server, or null when the server does not have that workspace. */
export async function findRemotePath(
  { id }: Environment,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const row = (await listRemoteRows(id, signal)).find((candidate) => textOf(candidate, "id") === workspaceId);
  if (row === undefined) return null;
  const path = textOf(row, "path");
  if (!path) throw unsupported("Orca does not say in which folder this workspace is.", "a worktree has no path");
  return path;
}

/** The id of the workspace on a paired server whose folder is the one that `isFolder` knows, or null. */
export async function findRemoteWorkspace(
  { id }: Environment,
  isFolder: (path: string) => boolean,
  signal?: AbortSignal,
): Promise<string | null> {
  const row = (await listRemoteRows(id, signal)).find((candidate) => isFolder(textOf(candidate, "path") ?? ""));
  return textOf(row, "id") ?? null;
}

const listRemoteRows = (environmentId: string, signal?: AbortSignal) =>
  readRows(["worktree", "list", "--environment", environmentId], "worktrees", signal);

/**
 * Runs `orca … --json` and returns the list called `key`, which can be in a `result`. What the command prints never goes
 * into an error, because it can be pairing data.
 */
export async function readRows(
  argv: string[],
  key: string,
  signal?: AbortSignal,
  folders = searchFolders(),
): Promise<unknown[]> {
  const orca = findProgram("orca", folders);
  if (!orca) {
    throw unsupported("The orca command, which knows the other hosts, was not found.", "orca is in no known folder");
  }
  const name = `orca ${argv.slice(0, 2).join(" ")}`;
  const outcome = await runProcess(orca, [...argv, "--json"], {
    name,
    env: process.env,
    timeoutMs: TIMEOUT_MS,
    signal,
  });
  if (outcome.kind !== "exited" || outcome.exitCode !== 0) {
    const reason = outcome.kind === "exited" ? `exited with ${outcome.exitCode}` : outcome.kind;
    throw unsupported(`The command "${name}" failed.`, `${name}: ${reason}`);
  }
  const output = parseJson(outcome.stdout.toString());
  const result = field(output, "result") ?? output;
  const rows = Array.isArray(result) ? result : field(result, key);
  if (!Array.isArray(rows)) {
    throw unsupported(`MinimalGit does not understand the answer of "${name}".`, `${name} printed no ${key}`);
  }
  return rows;
}

/** Orca can have been started without the PATH of a terminal, so this also looks where Orca puts its command. */
function searchFolders(): string[] {
  return [
    ...(process.env.PATH ?? "").split(delimiter),
    "/usr/local/bin",
    join(homedir(), ".local/bin"),
    "/Applications/Orca.app/Contents/Resources/bin",
    join(homedir(), "Applications/Orca.app/Contents/Resources/bin"),
  ];
}

function findProgram(name: string, folders: string[]): string | undefined {
  return folders
    .filter(isAbsolute)
    .map((folder) => join(folder, name))
    .find((path) => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        // Not there, or not a program: look in the next folder.
        return false;
      }
    });
}

/** Returns undefined for what is not JSON. The error of `JSON.parse` would quote the text. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function textOf(value: unknown, name: string): string | undefined {
  const text = field(value, name);
  return typeof text === "string" ? text : undefined;
}

function unsupported(message: string, context: string): AppFailure {
  return new AppFailure({ code: "host_unsupported", message }, context);
}
