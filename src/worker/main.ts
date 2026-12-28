import type { OrcaWorkerApi, PanelRequestContext } from "orca/worker";
import {
  MAX_PAGE_COMMITS,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_COMMITS,
  type Result,
  type SearchInput,
  type WorkspaceInput,
} from "../protocol";
import { AppFailure, hostError, maskCredentials } from "./errors";
import { field } from "./field";
import { readCommit } from "./git/commit";
import { fetchRemote, readRemoteTags, remoteDeadline } from "./git/remote";
import { readFingerprint, readGraphPage, readState, searchGraph } from "./git/state";
import { createWorkspaces, describeWorkspace, type Workspace } from "./workspaces";

/** Git reads `--skip` as a 32-bit number. */
const MAX_SKIP = 2 ** 31 - 1;

/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
export default function activate(orca: OrcaWorkerApi): void {
  const workspaces = createWorkspaces(orca);

  /** Turns an expected failure of `run` into a `Result`, and logs every failure. */
  async function settle<T>(name: string, signal: AbortSignal, run: () => Promise<T>): Promise<Result<T>> {
    try {
      return { ok: true, value: await run() };
    } catch (cause) {
      if (cause instanceof AppFailure) {
        const { code, detail = "" } = cause.error;
        orca.log(`${name}: ${code}: ${cause.message}${detail && `\n${detail}`}`);
        return { ok: false, error: cause.error };
      }
      if (!signal.aborted) orca.log(`${name}: ${maskCredentials(String(cause))}`);
      throw cause;
    }
  }

  /** Checks the input, finds the workspace, and answers with what `run` makes of them. */
  function answer<I extends WorkspaceInput, T>(
    name: string,
    parse: (input: unknown) => I,
    run: (workspace: Workspace, input: I, signal: AbortSignal) => T | Promise<T>,
    find = workspaces.find,
  ) {
    return async (rawInput: unknown, { signal }: PanelRequestContext): Promise<Result<T>> => {
      const input = parse(rawInput);
      const result = await settle(name, signal, async () => run(await find(input.workspaceId, signal), input, signal));
      if (!result.ok) workspaces.forget(input.workspaceId);
      return result;
    };
  }

  orca.panels.handle("repo.open", answer("repo.open", parseWorkspace, describeWorkspace, workspaces.open));
  orca.panels.handle(
    "repo.state",
    answer("repo.state", parseWorkspace, ({ repo }, _input, signal) => readState(repo, signal)),
  );
  orca.panels.handle(
    "repo.check",
    answer("repo.check", parseCheck, async ({ repo }, { fingerprint }, signal) => ({
      changed: (await readFingerprint(repo, signal)) !== fingerprint,
    })),
  );
  orca.panels.handle(
    "graph.page",
    answer(
      "graph.page",
      (input) => parsePage(input),
      ({ repo }, input, signal) => readGraphPage(repo, input, signal),
    ),
  );
  orca.panels.handle(
    "graph.search",
    answer("graph.search", parseSearch, ({ repo }, input, signal) => searchGraph(repo, input, signal)),
  );
  orca.panels.handle(
    "commit.details",
    answer("commit.details", parseCommit, ({ repo }, { hash }, signal) => readCommit(repo, hash, signal)),
  );
  orca.panels.handle(
    "remote.fetch",
    answer("remote.fetch", parseRemote, async ({ repo }, { remote, deadline }, signal) => {
      await fetchRemote(repo, remote, deadline, signal);
      const readTags = () => readRemoteTags(repo, remote, deadline, signal);
      return { remoteTags: await settle("remote.fetch, tags", signal, readTags) };
    }),
  );
}

function parseWorkspace(input: unknown): WorkspaceInput {
  const workspaceId = field(input, "workspaceId");
  if (typeof workspaceId !== "string" || workspaceId === "") throw invalid("workspaceId");
  return { workspaceId };
}

function parseCheck(input: unknown): WorkspaceInput & { fingerprint: string } {
  const fingerprint = field(input, "fingerprint");
  if (typeof fingerprint !== "string") throw invalid("fingerprint");
  return { ...parseWorkspace(input), fingerprint };
}

function parsePage(input: unknown, maxLimit = MAX_PAGE_COMMITS): WorkspaceInput & { skip: number; limit: number } {
  const skip = field(input, "skip");
  const limit = field(input, "limit");
  if (!isIntegerBetween(skip, 0, MAX_SKIP)) throw invalid("skip");
  if (!isIntegerBetween(limit, 1, maxLimit)) throw invalid("limit");
  return { ...parseWorkspace(input), skip, limit };
}

function parseSearch(input: unknown): SearchInput {
  const query = field(input, "query");
  if (typeof query !== "string" || query === "" || query.length > MAX_QUERY_LENGTH) throw invalid("query");
  return { ...parsePage(input, MAX_SEARCH_COMMITS), query };
}

function parseCommit(input: unknown): WorkspaceInput & { hash: string } {
  const hash = field(input, "hash");
  if (!isHash(hash)) throw invalid("hash");
  return { ...parseWorkspace(input), hash };
}

/** `deadline` counts from here, because finding the workspace takes a part of the time that Orca gives a request. */
function parseRemote(input: unknown): WorkspaceInput & { remote: string; deadline: number } {
  const remote = field(input, "remote");
  if (typeof remote !== "string" || remote === "") throw invalid("remote");
  return { ...parseWorkspace(input), remote, deadline: remoteDeadline() };
}

/** A full SHA-1 or SHA-256 hash. */
function isHash(value: unknown): value is string {
  return typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function invalid(name: string): Error {
  return hostError("invalid_params", `Invalid ${name}`);
}
