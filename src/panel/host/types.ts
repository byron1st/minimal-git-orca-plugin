/** Everything the panel needs from Orca. Only `orcaHost.ts` touches `window.orca`; `devHost.ts` stands in for it. */
export interface PanelHost {
  /** Resolves when the plugin worker answers; rejects when it cannot. */
  ping(): Promise<void>;
}
