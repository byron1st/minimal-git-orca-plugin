import type { PanelHost } from "./types";

export function createOrcaHost(): PanelHost {
  return {
    async ping() {
      await window.orca.plugin.request("app.ping");
    },
  };
}
