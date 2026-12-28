import { expect, test, vi } from "vitest";
import { createOrcaHost } from "./orcaHost";

test("passes requests, the focused workspace and settings through window.orca", async () => {
  const request = vi.fn(async () => ({ ok: true }));
  const dispose = vi.fn();
  const set = vi.fn(async () => undefined);
  let emit: (payload: unknown) => void = () => undefined;
  vi.stubGlobal("orca", {
    plugin: { request },
    on: (_event: string, handler: typeof emit) => {
      emit = handler;
      return { dispose };
    },
    settings: { get: async () => ({ showTags: false }), set },
  });
  const host = createOrcaHost();

  await host.request("repo.open", { workspaceId: "w" });
  expect(request).toHaveBeenCalledWith("repo.open", { workspaceId: "w" }, { timeoutMs: 120_000 });

  const handler = vi.fn();
  const stop = host.onWorkspace(handler);
  emit({ context: { workspaceId: "w", displayName: "orders", branch: "main", terminals: [] } });
  emit({ context: { displayName: "no id", branch: "", terminals: [] } });
  emit({ context: null });
  expect(handler.mock.calls).toEqual([[{ id: "w", name: "orders" }], [null], [null]]);
  stop();
  expect(dispose).toHaveBeenCalled();

  expect(await host.readSettings()).toEqual({ showRemoteBranches: true, showTags: false });
  await host.writeSetting("showTags", true);
  expect(set).toHaveBeenCalledWith("showTags", true);
  vi.unstubAllGlobals();
});
