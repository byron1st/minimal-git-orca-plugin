import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type { AppError, Result } from "../../protocol";
import {
  detachedOrdersApi,
  detailsOf,
  emptyOrdersApi,
  largeOrdersApi,
  ordersApi,
  originTags,
  refAnswers,
  searchCommits,
  type DevRepository,
  type ServedRepository,
} from "./devData";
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
    "repo.open": fail({ code: "git_missing", message: "Git is too old.", gitVersion: "2.25.1", host: "build-01" }),
  }),
  unreachable: () => ({
    "repo.open": fail({
      code: "host_unreachable",
      message: "SSH asked for a password, and MinimalGit only signs in with keys.",
      host: "build-01",
      command: "ssh -o BatchMode=yes build-01 true",
    }),
  }),
  "fetch-partial": () => {
    const orders = ordersApi();
    const handlers = serve({ ...orders, state: { ...orders.state, remotes: ["origin", "mirror"] } });
    const refuse = fail({
      code: "auth_failed",
      message: "The remote did not accept the Git login of the machine with this repository.",
      detail: "git@mirror.example.com: Permission denied (publickey).",
    });
    return {
      ...handlers,
      "remote.fetch": (input) => (input.remote === "mirror" ? refuse() : handlers["remote.fetch"](input)),
    };
  },
  /** Someone pushes between the first look at a remote branch and its deletion. */
  "lease-stale": () => {
    const handlers = serve(ordersApi());
    let isFirst = true;
    return {
      ...handlers,
      "ref.delete"(input) {
        if (!isFirst || !input.remote) return handlers["ref.delete"](input);
        isFirst = false;
        return fail({
          code: "lease_stale",
          message: `${input.remote.name} has changed on ${input.remote.remote} since you checked it.`,
        })();
      },
    };
  },
  loading: () => ({ ...serve(remoteOrdersApi()), "repo.state": () => new Promise(() => undefined) }),
  remote: () => serve(remoteOrdersApi()),
  /** The search never gets past its first part. */
  searching: () => {
    const handlers = serve(largeOrdersApi(10_000));
    return {
      ...handlers,
      "graph.search": (input) => (input.skip > 0 ? new Promise(() => undefined) : handlers["graph.search"](input)),
    };
  },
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
function serve(initial: DevRepository): Handlers {
  const repository: ServedRepository = { ...initial, fingerprint: "1", tips: "1" };
  const remoteTags = originTags();
  return {
    "repo.open": async () => ok(repository.repo),
    "repo.state": async () => {
      const { state, fingerprint, tips } = repository;
      return ok({ ...state, fingerprint, tips });
    },
    "repo.check": async ({ fingerprint }) => ok({ changed: fingerprint !== repository.fingerprint }),
    "graph.page": async ({ skip, limit }) => {
      const { commits, tips } = repository;
      return ok({ commits: commits.slice(skip, skip + limit), done: skip + limit >= commits.length, tips });
    },
    "graph.search": async (input) => ok({ ...searchCommits(repository, input), tips: repository.tips }),
    "commit.details": async ({ hash }) => ok(detailsOf(repository, hash)),
    "remote.fetch": async ({ remote }) =>
      ok({ remoteTags: ok(remote === "origin" ? { ...remoteTags } : { tags: [], truncated: false }) }),
    ...refAnswers(repository, remoteTags),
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
