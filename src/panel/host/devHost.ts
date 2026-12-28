import "./devTheme.css";
import type { PanelHost } from "./types";

function applyScheme(dark: boolean): void {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.classList.toggle("light", !dark);
}

/** In-memory stand-in for Orca and the worker (Vite dev server, Playwright). Follows the system color scheme. */
export function createDevHost(): PanelHost {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  applyScheme(dark.matches);
  dark.addEventListener("change", (event) => applyScheme(event.matches));

  return { ping: async () => undefined };
}
