import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type { AppError, Result } from "../../protocol";
import {
  behindOrdersApi,
  detachedOrdersApi,
  detailsOf,
  emptyOrdersApi,
  largeOrdersApi,
  ordersApi,
  originTags,
  refAnswers,
  refsOrdersApi,
  searchCommits,
  type DevRepository,
  type ServedRepository,
} from "./devData";
import { manyChanges, mergedChanges, noChanges, partialChanges, setChanges, type DevChanges } from "./devChanges";
import { historyAnswers } from "./devHistory";
import { designSettings, readOnlySettings, settingsAnswers } from "./devSettings";
import "./devTheme.css";
import type { PanelHost, RequestName, ViewSettings } from "./types";

type Handlers = {
  [K in RequestName]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

/**
 * What `?scenario=` in the address opens. Without it, the repository of the design screens. Its merge commit `c8e52f1`
 * makes a cherry-pick or a revert ask for a side.
 */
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
  /** `origin/hotfix/mask-tokens` has two commits of someone else. */
  "push-diverged": diverged,
  /** The same, and someone pushes once more during the first review. */
  "push-lease-stale": () => {
    const handlers = diverged();
    let isFirst = true;
    return {
      ...handlers,
      "branch.forcePush"(input) {
        if (!isFirst) return handlers["branch.forcePush"](input);
        isFirst = false;
        return fail({
          code: "lease_stale",
          message: `${input.name} has changed on ${input.remote} since you checked it.`,
        })();
      },
    };
  },
  /** The remote has two more commits, and the local branch none of its own. */
  "push-behind": () => ({
    ...diverged(),
    "branch.reviewForcePush": async () => ok({ kind: "behind", ahead: { total: 2 } }),
  }),
  /** A clone that has only the newest commits. */
  "push-shallow": () => {
    const handlers = diverged();
    return {
      ...handlers,
      async "branch.reviewForcePush"(input) {
        const review = await handlers["branch.reviewForcePush"](input);
        if (!review.ok || review.value.kind !== "read") return review;
        return ok({ ...review.value, lost: { ...review.value.lost, isPartial: true } });
      },
    };
  },
  "push-protected": () => ({
    ...serve(ordersApi()),
    "ref.push": fail({
      code: "push_rejected_remote",
      message: "origin did not accept the push.",
      detail:
        "remote: error: GH006: Protected branch update failed for refs/heads/main.\nremote: Changes must be made through a pull request.",
    }),
  }),
  "two-remotes": () => {
    const orders = ordersApi();
    return serve({ ...orders, state: { ...orders.state, remotes: ["fork", "origin"] } });
  },
  /** `develop` can be updated. */
  behind: () => serve(behindOrdersApi()),
  /** Files that are not committed are in the way of a switch and of an update. */
  dirty: () => {
    const refuse = fail({
      code: "dirty_conflict",
      message: "Files with changes are in the way.",
      files: ["internal/webhook/sender.go", "internal/log/redact.go"],
    });
    return { ...serve(ordersApi()), "head.switch": refuse, "branch.update": refuse };
  },
  /** Someone has pushed a commit to `feature/webhook-retry`: that of `hotfix/mask-tokens`. */
  "update-diverged": () => {
    const orders = ordersApi();
    const { commit } = orders.state.branches[3];
    const remoteBranches = orders.state.remoteBranches.map((each) =>
      each.branch === "feature/webhook-retry" ? { ...each, commit } : each,
    );
    return {
      ...serve({ ...orders, state: { ...orders.state, remoteBranches } }),
      "branch.update": async () =>
        ok({ kind: "diverged", ahead: 2, behind: 1, detail: "fatal: Not possible to fast-forward, aborting." }),
    };
  },
  /** Someone else is faster than the user. */
  moved: () => ({
    ...serve(ordersApi()),
    "head.switch": async () => ok({ kind: "moved" }),
    "branch.update": async () => ok({ kind: "moved" }),
  }),
  /** Another worktree takes the branch after the graph was read. */
  elsewhere: () => ({
    ...serve(ordersApi()),
    "head.switch": async () => ok({ kind: "elsewhere", path: "/code/orders-api-totals" }),
    "branch.update": async () => ok({ kind: "elsewhere", path: "/code/orders-api-totals" }),
  }),
  "hook-fails": () => {
    const handlers = serve(ordersApi());
    return {
      ...handlers,
      async "head.switch"(input) {
        const switched = await handlers["head.switch"](input);
        if (!switched.ok || switched.value.kind !== "switched") return switched;
        return ok({
          ...switched.value,
          warning: { code: "git_failed", message: "A Git hook failed after the switch.", detail: "hook: exit 1" },
        });
      },
    };
  },
  "worktree-unlisted": () => ({
    ...serve(ordersApi()),
    "worktree.open": async () => ok({ kind: "notListed" }),
  }),
  "worktree-gone": () => ({ ...serve(ordersApi()), "worktree.open": async () => ok({ kind: "gone" }) }),
  /** The branches and tags of the design screens that list them. */
  refs: () => serve(refsOrdersApi()),
  "no-tags": () => {
    const orders = ordersApi();
    return serve({ ...orders, state: { ...orders.state, tags: [] } });
  },
  "no-remote": () => {
    const { repo, commits, state, changes } = ordersApi();
    const branches = state.branches.map(({ name, commit, at }) => ({ name, commit, at }));
    const settings = { ...designSettings(), remotes: [] };
    return serve({ repo, commits, changes, state: { ...state, branches, remoteBranches: [], remotes: [] } }, settings);
  },
  "settings-read-only": () => serve(ordersApi(), readOnlySettings()),
  /** An editor is faster than the user. */
  "settings-moved": () => {
    const isLate = async () => ok({ kind: "moved" as const });
    return {
      ...serve(ordersApi()),
      "settings.write": isLate,
      "remote.edit": isLate,
      "remote.remove": isLate,
      "branch.follow": isLate,
    };
  },
  "settings-locked": () => {
    const refuse = fail({
      code: "repo_locked",
      message: "Another Git process is using this repository.",
      detail: "error: could not lock config file .git/config: File exists",
    });
    return { ...serve(ordersApi()), "settings.write": refuse, "remote.edit": refuse, "remote.remove": refuse };
  },
  "settings-unreadable": () => ({
    ...serve(ordersApi()),
    "settings.read": fail({
      code: "git_failed",
      message: "Git could not complete the request.",
      detail: "fatal: bad config line 12 in file .git/config",
    }),
  }),
  "settings-long": () => {
    const orders = ordersApi();
    const { state } = orders;
    const long = "feature/a-very-long-branch-name-that-does-not-fit-in-a-narrow-sidebar";
    const branches = Array.from({ length: 300 }, (_, index) => ({ ...state.branches[2], name: `${long}-${index}` }));
    const lost = { ...state.branches[1], name: "lost", upstream: { ...state.branches[1].upstream!, branch: long } };
    const local = { ...lost, name: "local", upstream: { ...lost.upstream, remote: ".", branch: "develop" } };
    return serve({ ...orders, state: { ...state, branches: [...state.branches, lost, local, ...branches] } });
  },
  "config-unlisted": () => ({
    ...serve(ordersApi()),
    "config.open": async () => ok({ kind: "notListed", path: "/code/orders-api/.git/config" }),
  }),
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
  /** A merge of `develop` with the three conflicts of the design screens. */
  merging: () => {
    const orders = ordersApi();
    const operation = { kind: "merge" as const, target: orders.state.branches[1].commit, conflicts: 3 };
    return serve(withChanges({ ...orders, state: { ...orders.state, operation } }, mergedChanges()));
  },
  stashes: () => {
    const orders = ordersApi();
    return serve({ ...orders, state: { ...orders.state, stashCount: 1 } });
  },
  /** A rebase onto `develop` that stopped at a conflict in its second of three commits. */
  rebasing: () => {
    const orders = detachedOrdersApi();
    const onto = orders.state.branches[1].commit;
    const operation = {
      kind: "rebase" as const,
      onto,
      branch: "feature/webhook-retry",
      step: 2,
      total: 3,
      conflicts: 1,
    };
    return serve(withChanges({ ...orders, state: { ...orders.state, operation } }, noChanges()));
  },
  /** A cherry-pick of `hotfix/mask-tokens` that would change nothing. */
  "empty-pick": () => {
    const orders = ordersApi();
    const commit = orders.state.branches[3].commit;
    const operation = { kind: "cherryPick" as const, commit, conflicts: 0 };
    return serve(withChanges({ ...orders, state: { ...orders.state, operation } }, noChanges()));
  },
  /** A stash was applied with conflicts, and is still in the list. */
  "stash-conflicts": () => {
    const orders = ordersApi();
    const operation = { kind: "conflicts" as const, conflicts: 2 };
    return serve(withChanges({ ...orders, state: { ...orders.state, operation, stashCount: 1 } }, noChanges()));
  },
  /** A file with staged and unstaged changes, and one of every other kind. */
  partial: () => serve(withChanges(ordersApi(), partialChanges())),
  many: () => serve(withChanges(ordersApi(), manyChanges())),
  /** The last change goes away while its screen is open. */
  clean: () => serve(withChanges(ordersApi(), { ...noChanges(), unstaged: ordersApi().changes.unstaged })),
  "detached-changes": () => serve(withChanges(detachedOrdersApi(), ordersApi().changes)),
  bisecting: () => {
    const orders = detachedOrdersApi();
    const state = { ...orders.state, operation: { kind: "bisect" as const } };
    return serve(withChanges({ ...orders, state }, ordersApi().changes));
  },
  "commit-hook": () => ({
    ...serve(ordersApi()),
    "changes.commit": async () =>
      ok({
        kind: "refused",
        isHook: true,
        detail: "pre-commit: golangci-lint found 1 issue\ninternal/webhook/sender.go:42: unused variable",
      }),
  }),
  "no-identity": () => ({ ...serve(ordersApi()), "changes.commit": async () => ok({ kind: "noIdentity" }) }),
  /** Someone else stages a file before the commit. */
  "staged-moved": () => {
    const handlers = serve(ordersApi());
    let isFirst = true;
    return {
      ...handlers,
      async "changes.commit"(input) {
        if (!isFirst) return handlers["changes.commit"](input);
        isFirst = false;
        const pick = { files: [], all: ["unstaged" as const] };
        await handlers["changes.stage"]({ workspaceId: input.workspaceId, pick });
        return ok({ kind: "moved" });
      },
    };
  },
  /** An editor saves the file after the first review. */
  "discard-moved": () => {
    const handlers = serve(ordersApi());
    let isFirst = true;
    return {
      ...handlers,
      async "changes.discard"(input) {
        if (!isFirst) return handlers["changes.discard"](input);
        isFirst = false;
        return ok({ kind: "moved" });
      },
    };
  },
};

/** The repository with other files, and counts that fit them. */
function withChanges(repository: DevRepository, changes: DevChanges): DevRepository {
  const served = { ...repository, fingerprint: "", tips: "" };
  setChanges(served, changes);
  return { ...repository, state: served.state, changes };
}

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

  type WorkspaceHandler = Parameters<PanelHost["onWorkspace"]>[0];
  let showWorkspace: WorkspaceHandler = () => undefined;
  const openWorktree = handlers["worktree.open"];
  if (openWorktree) {
    handlers["worktree.open"] = async (input) => {
      const opened = await openWorktree(input);
      // Orca shows the workspace, and the panel follows.
      if (opened.ok && opened.value.kind === "opened") {
        showWorkspace({ id: input.path, name: input.path.slice(input.path.lastIndexOf("/") + 1) });
      }
      return opened;
    };
  }

  return {
    request(name, input) {
      const handler = handlers[name];
      return handler ? handler(input) : Promise.reject(new Error(`The scenario has no answer for ${name}`));
    },
    onWorkspace(handler) {
      showWorkspace = handler;
      handler({ id: "dev", name: "orders-api" });
      return () => undefined;
    },
    readSettings: async () => settings,
    onSettings: () => () => undefined,
    async writeSetting(key, value) {
      settings = { ...settings, [key]: value };
    },
  };
}

/** Answers like the worker would for this repository. */
function serve(initial: DevRepository, settings = designSettings()): Handlers {
  const repository: ServedRepository = { ...initial, fingerprint: "1", tips: "1" };
  const remoteTags = originTags(initial);
  return {
    "workspace.focused": async () => ok({ id: "dev", name: "orders-api" }),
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
    ...settingsAnswers(repository, settings),
    ...historyAnswers(repository),
  };
}

function diverged(): Handlers {
  const handlers = serve(ordersApi());
  return {
    ...handlers,
    async "ref.push"(input) {
      if (input.name !== "hotfix/mask-tokens") return handlers["ref.push"](input);
      return fail({
        code: "push_rejected_non_ff",
        message: "origin has commits that hotfix/mask-tokens does not have.",
        detail: "! refs/heads/hotfix/mask-tokens:refs/heads/hotfix/mask-tokens [rejected] (non-fast-forward)",
      })();
    },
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
