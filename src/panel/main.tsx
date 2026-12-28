import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./components/App";
import { createOrcaHost } from "./host/orcaHost";
import type { PanelHost } from "./host/types";
import "./styles/panel.css";

/** The dev server has no Orca around it; the production build leaves the dev host out. */
async function createHost(): Promise<PanelHost> {
  if (import.meta.env.DEV) return (await import("./host/devHost")).createDevHost();
  return createOrcaHost();
}

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");
const host = await createHost();
createRoot(root).render(
  <StrictMode>
    <App host={host} />
  </StrictMode>,
);
