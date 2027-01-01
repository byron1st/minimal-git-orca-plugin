import { render, screen } from "@testing-library/react";
import { mockHost, mountWorker } from "orca/testing";
import { vi } from "vitest";
import App from "../src/panel/components/App";
import { createOrcaHost } from "../src/panel/host/orcaHost";
import * as main from "../src/worker/main";
import type { TestRepo } from "./gitRepo";

/** Every step runs several Git commands, one after another. */
export const SLOW = { timeout: 8_000 };
const WORKSPACE = "w0";

/** Shows the panel with the worker behind it, on a real repository. */
export async function openPanel(repo: TestRepo): Promise<void> {
  const workspaces = [{ id: WORKSPACE, kind: "worktree", name: "w0", branch: null, path: repo.path, hostId: "local" }];
  const context = { branch: "main", displayName: "orders", terminals: [], workspaceId: WORKSPACE };
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.readContext": context,
        "workspace.list": { workspaces, truncated: false },
      },
    }),
  });
  vi.stubGlobal("orca", {
    plugin: { request: (name: string, input: unknown) => worker.request(name as never, input as never) },
    on(_event: string, handler: (payload: unknown) => void) {
      handler({ context });
      return { dispose: () => undefined };
    },
    settings: { get: async () => ({}), onDidChange: () => ({ dispose: () => undefined }) },
  });
  render(<App host={createOrcaHost()} />);
  await screen.findByRole("main", { name: "Commit graph" }, SLOW);
}
