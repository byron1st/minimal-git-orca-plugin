import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type { AppError, Result } from "../../protocol";
import { detachedOrdersApi, emptyOrdersApi, largeOrdersApi, ordersApi, type DevRepository } from "./devData";
import "./devTheme.css";
import type { PanelHost, RequestName, ViewSettings } from "./types";

type Handlers = {
  [K in RequestName]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

/** What `?scenario=` in the address opens. Without it, the repository of the design screens. */
const SCENARIOS: Record<string, () => Partial<Handlers>> = {
  detached: () => serve(detachedOrdersApi()),
  large: () => serve(largeOrdersApi(10_000)),
  "no-commits": () => serve(emptyOrdersApi()),
  "no-repo": () => ({
    "repo.open": fail({ code: "not_a_repo", message: "Not a Git repository.", detail: "fatal: not a git repository" }),
  }),
  "git-old": () => ({
    "repo.open": fail({ code: "git_missing", message: "Git is too old.", detail: "git version 2.25.1" }),
  }),
  loading: () => ({ ...serve(remoteOrdersApi()), "repo.state": () => new Promise(() => undefined) }),
  remote: () => serve(remoteOrdersApi()),
  stale: () => ({
    ...serve(remoteOrdersApi()),
    "repo.check": fail({ code: "host_unreachable", message: "The host does not answer." }),
  }),
};

function applyScheme(dark: boolean): void {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.classList.toggle("light", !dark);
}

/** In-memory stand-in for Orca and the worker (Vite dev server, Playwright). Follows the system color scheme. */
export function createDevHost(): PanelHost {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  applyScheme(dark.matches);
  dark.addEventListener("change", (event) => applyScheme(event.matches));

  const scenario = SCENARIOS[new URLSearchParams(window.location.search).get("scenario") ?? ""];
  const handlers: Partial<Handlers> = scenario ? scenario() : serve(ordersApi());
  let settings: ViewSettings = { showRemoteBranches: true, showTags: true };

  return {
    request(name, input) {
      const handler = handlers[name];
      return handler ? handler(input) : Promise.reject(new Error(`The scenario has no answer for ${name}`));
    },
    onWorkspace(handler) {
      handler({ id: "dev", name: "orders-api" });
      return () => undefined;
    },
    readSettings: async () => settings,
    async writeSetting(key, value) {
      settings = { ...settings, [key]: value };
    },
  };
}

/** Answers like the worker would for this repository. */
function serve({ repo, state, commits }: DevRepository): Handlers {
  const version = { fingerprint: "1", tips: "1" };
  return {
    "repo.open": async () => ok(repo),
    "repo.state": async () => ok({ ...state, ...version }),
    "repo.check": async ({ fingerprint }) => ok({ changed: fingerprint !== version.fingerprint }),
    "graph.page": async ({ skip, limit }) =>
      ok({ commits: commits.slice(skip, skip + limit), done: skip + limit >= commits.length, tips: version.tips }),
  };
}

function remoteOrdersApi(): DevRepository {
  const orders = ordersApi();
  return { ...orders, repo: { ...orders.repo, key: "build-01:/code/orders-api/.git", host: "build-01" } };
}

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function fail(error: AppError): () => Promise<Result<never>> {
  return async () => ({ ok: false, error });
}
