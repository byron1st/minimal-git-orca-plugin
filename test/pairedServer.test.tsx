import { render, screen } from "@testing-library/react";
import { mockHost, mountWorker } from "orca/testing";
import { expect, test, vi } from "vitest";
import App from "../src/panel/components/App";
import { createOrcaHost } from "../src/panel/host/orcaHost";
import * as main from "../src/worker/main";
import { fakeOrca, fakeSsh } from "./fakePrograms";
import { initRepo } from "./gitRepo";

/** The panel and the worker together, because Orca tells the two different things about the same workspace. */
test("shows the graph of a workspace on a paired server, whose id Orca tells only the worker", async () => {
  const repo = initRepo();
  repo.commit("Commit on the server");
  const workspaceId = `5c1e::${repo.path}`;
  fakeOrca({
    hosts: [{ id: "t1", name: "build-01" }],
    environments: [{ id: "e1", name: "studio", orcadDeployment: { sshTargetId: "t1" } }],
    worktrees: { e1: [{ id: workspaceId, path: repo.path }] },
  });
  fakeSsh();

  const context = { branch: "main", displayName: "orders", terminals: [] };
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.readContext": { ...context, workspaceId },
        "workspace.list": { workspaces: [], truncated: false },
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

  expect(await screen.findByText("Commit on the server", undefined, { timeout: 4_000 })).toBeTruthy();
  expect(screen.getByText("build-01")).toBeTruthy();
}, 20_000);
