// The panel <-> worker contract, declared once: `orca.plugin.request` in the panel and
// `orca.panels.handle` in the worker are both typed from it.
export {};

declare module "orca" {
  interface PluginRequests {
    /** Answers when the worker is running. */
    "app.ping": { output: { ok: boolean } };
  }
}
