import type { OrcaWorkerApi } from "orca/worker";

/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle("app.ping", () => ({ ok: true }));
}
