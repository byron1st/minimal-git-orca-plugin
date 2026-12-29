import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from "orca";

export type RequestName = keyof PluginRequests;

/**
 * The focused Orca workspace. `name` is Orca's name for it, not the repository's. `id` is null when Orca keeps it from
 * the panel; the worker can find it out (`workspace.focused`).
 */
export type FocusedWorkspace = { id: string | null; name: string };

/** The settings that `orca-plugin.json` declares. */
export type ViewSettings = { showRemoteBranches: boolean; showTags: boolean };

/** Everything the panel needs from Orca. Only `orcaHost.ts` touches `window.orca`; `devHost.ts` stands in for it. */
export interface PanelHost {
  /** Asks the worker. Expected failures are in the `Result`; it rejects when the worker does not answer. */
  request<K extends RequestName>(name: K, input: PluginRequestInput<K>): Promise<PluginRequestOutput<K>>;
  /**
   * Calls `handler` with the focused workspace now and after every change, null when there is none. It can repeat the
   * same workspace. Returns the function that stops it.
   */
  onWorkspace(handler: (workspace: FocusedWorkspace | null) => void): () => void;
  readSettings(): Promise<ViewSettings>;
  /** Calls `handler` when the settings have changed, also here. Returns the function that stops it. */
  onSettings(handler: () => void): () => void;
  writeSetting(key: keyof ViewSettings, value: boolean): Promise<void>;
}
