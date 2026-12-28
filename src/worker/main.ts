import type { OrcaWorkerApi, PanelRequestContext } from "orca/worker";
import { MAX_PAGE_COMMITS, type Result, type WorkspaceInput } from "../protocol";
import { AppFailure, hostError, maskCredentials } from "./errors";
import { readFingerprint, readGraphPage, readState } from "./git/state";
import { describeWorkspace, findWorkspace, type Workspace } from "./workspaces";

/** Git reads `--skip` as a 32-bit number. */
const MAX_SKIP = 2 ** 31 - 1;

/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
export default function activate(orca: OrcaWorkerApi): void {
  /** Checks the input, finds the workspace, and turns expected failures into a `Result`. */
  function answer<I extends WorkspaceInput, T>(
    name: string,
    parse: (input: unknown) => I,
    run: (workspace: Workspace, input: I, signal: AbortSignal) => T | Promise<T>,
  ) {
    return async (rawInput: unknown, { signal }: PanelRequestContext): Promise<Result<T>> => {
      const input = parse(rawInput);
      try {
        const workspace = await findWorkspace(orca, input.workspaceId, signal);
        return { ok: true, value: await run(workspace, input, signal) };
      } catch (cause) {
        if (cause instanceof AppFailure) {
          const { code, detail = "" } = cause.error;
          orca.log(`${name}: ${code}: ${cause.message}${detail && `\n${detail}`}`);
          return { ok: false, error: cause.error };
        }
        if (!signal.aborted) orca.log(`${name}: ${maskCredentials(String(cause))}`);
        throw cause;
      }
    };
  }

  orca.panels.handle("app.ping", () => ({ ok: true }));
  orca.panels.handle("repo.open", answer("repo.open", parseWorkspace, describeWorkspace));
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
    answer("graph.page", parsePage, ({ repo }, input, signal) => readGraphPage(repo, input, signal)),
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

function parsePage(input: unknown): WorkspaceInput & { skip: number; limit: number } {
  const skip = field(input, "skip");
  const limit = field(input, "limit");
  if (!isIntegerBetween(skip, 0, MAX_SKIP)) throw invalid("skip");
  if (!isIntegerBetween(limit, 1, MAX_PAGE_COMMITS)) throw invalid("limit");
  return { ...parseWorkspace(input), skip, limit };
}

function field(input: unknown, name: string): unknown {
  return typeof input === "object" && input !== null ? Reflect.get(input, name) : undefined;
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function invalid(name: string): Error {
  return hostError("invalid_params", `Invalid ${name}`);
}
