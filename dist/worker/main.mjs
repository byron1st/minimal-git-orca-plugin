// src/worker/main.ts
/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
function activate(orca) {
	orca.panels.handle("app.ping", () => ({ ok: true }));
}
export { activate as default };
