import type { PluginRequestArgs, PluginRequestInput } from "orca";
import type { PanelHost, RequestName } from "./types";

/** The longest that Orca allows. The worker has its own, shorter limits and explains them better. */
const REQUEST_TIMEOUT_MS = 120_000;

export function createOrcaHost(): PanelHost {
  return {
    request<K extends RequestName>(name: K, input: PluginRequestInput<K>) {
      // TypeScript cannot resolve the conditional type of the arguments while K is open.
      const args = [input, { timeoutMs: REQUEST_TIMEOUT_MS }] as unknown as PluginRequestArgs<K>;
      return window.orca.plugin.request(name, ...args);
    },
    onWorkspace(handler) {
      const subscription = window.orca.on("workspace.changed", ({ context }) => {
        handler(context?.workspaceId ? { id: context.workspaceId, name: context.displayName } : null);
      });
      return () => subscription.dispose();
    },
    async readSettings() {
      const { showRemoteBranches, showTags } = await window.orca.settings.get();
      return { showRemoteBranches: showRemoteBranches !== false, showTags: showTags !== false };
    },
    onSettings(handler) {
      const subscription = window.orca.settings.onDidChange(() => handler());
      return () => subscription.dispose();
    },
    writeSetting: (key, value) => window.orca.settings.set(key, value),
  };
}
