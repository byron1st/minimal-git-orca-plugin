import { useEffect, useState } from "react";
import { layout, type GraphLayout } from "../../graph/layout";
import {
  MAX_PAGE_COMMITS,
  type AppError,
  type Commit,
  type GraphPage,
  type RepoInfo,
  type RepoState,
  type Result,
} from "../../protocol";
import type { FocusedWorkspace, PanelHost } from "../host/types";
import { ask } from "./ask";

const PAGE_COMMITS = 300;
const CHECK_INTERVAL_MS = { local: 3_000, remote: 10_000 };
const MAX_CHECK_INTERVAL_MS = 300_000;

/** A workspace whose id is known, so that the worker can be asked about it. */
type Workspace = { id: string; name: string };

export type Graph = { commits: Commit[]; layout: GraphLayout; done: boolean; tips: string };

/** Why the screen may be out of date, and when it last was not (Unix milliseconds). */
export type Stale = { error: AppError; checkedAt: number };

/** What the screen can name before the repository is open: `name` is then the one of the workspace. */
type RepoTitle = Pick<RepoInfo, "name" | "host">;

export type View =
  /** Orca names no workspace: none is focused, or it cannot look it up yet. */
  | { kind: "none" }
  | { kind: "loading"; repo: RepoTitle }
  | { kind: "failed"; repo: RepoTitle; error: AppError }
  | {
      kind: "ready";
      /** The workspace that `repo` was opened for. */
      workspaceId: string;
      repo: RepoInfo;
      state: RepoState;
      graph: Graph;
      /** The last check failed. */
      stale: Stale | null;
      /** The next page of the graph could not be read. Lasts until it is read, however many checks work. */
      pageError: AppError | null;
    };

type Action =
  | { type: "closed" }
  | { type: "opening"; repo: RepoTitle }
  | { type: "failed"; repo: RepoTitle; error: AppError }
  | { type: "loaded"; workspaceId: string; repo: RepoInfo; state: RepoState; graph: Graph }
  | { type: "extended"; page: GraphPage }
  | { type: "page failed"; error: AppError }
  | { type: "checked" }
  | { type: "check failed"; stale: Stale };

/** Returns the same view when nothing changes, so that a check without news draws nothing. */
function reduce(view: View, action: Action): View {
  switch (action.type) {
    case "closed":
      return { kind: "none" };
    case "opening":
      return { kind: "loading", repo: action.repo };
    case "failed":
      return { kind: "failed", repo: action.repo, error: action.error };
    case "loaded": {
      const { workspaceId, repo, state, graph } = action;
      const pageError = view.kind === "ready" && view.graph === graph ? view.pageError : null;
      return { kind: "ready", workspaceId, repo, state, graph, stale: null, pageError };
    }
    case "extended":
      return view.kind === "ready" ? { ...view, graph: extend(view.graph, action.page), pageError: null } : view;
    case "page failed":
      return view.kind === "ready" && view.pageError?.message !== action.error.message
        ? { ...view, pageError: action.error }
        : view;
    case "checked":
      return view.kind === "ready" && view.stale ? { ...view, stale: null } : view;
    case "check failed":
      return view.kind === "ready" && view.stale?.error.message !== action.stale.error.message
        ? { ...view, stale: action.stale }
        : view;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function extend(graph: Graph, { commits, done }: GraphPage): Graph {
  return { ...graph, commits: [...graph.commits, ...commits], layout: layout(commits, graph.layout), done };
}

export type Repository = {
  view: View;
  /** Reads the next page of the graph, `limit` commits long. Does nothing while one is on its way. */
  loadMore(limit?: number): void;
  /** Checks for changes now instead of at the next interval, or as soon as the running check has ended. */
  check(): void;
  /** Opens the workspace again after a failure. */
  retry(): void;
};

/** Follows the focused workspace and keeps its repository up to date. */
export function useRepository(host: PanelHost): Repository {
  const [view, setView] = useState<View>({ kind: "loading", repo: { name: "", host: null } });
  const [watcher] = useState(() => createWatcher(host, view, setView));
  useEffect(() => watcher.start(), [watcher]);
  return { view, loadMore: watcher.loadMore, check: watcher.check, retry: watcher.retry };
}

function createWatcher(host: PanelHost, initial: View, publish: (view: View) => void) {
  let view = initial;
  let workspace: Workspace | null = null;
  /** What Orca said last. */
  let focused: FocusedWorkspace | null = null;
  /** Goes up whenever `focused` is followed. The id of a workspace that was looked up under an older number is dropped. */
  let following = 0;
  /** Goes up with every opened workspace. An answer that started under an older number is dropped. */
  let generation = 0;
  /** The last try to open `workspace` failed. The screen cannot tell, as it keeps the failure while an event tries again. */
  let openFailed = false;
  /** The generation whose repository is on screen. While it is behind, the screen still shows the one before. */
  let shown = 0;
  /** The generation whose check is running, so that checks never overlap. */
  let checking = 0;
  /** Someone asked for a check during the running one, which may have looked too early. */
  let checkAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkedAt = 0;
  /** How many checks in a row did not reach the host. */
  let missed = 0;
  /** The graph whose next page is on its way. */
  let extending: Graph | null = null;

  function dispatch(action: Action): void {
    view = reduce(view, action);
    publish(view);
  }

  function schedule(host: string | null): void {
    const interval = host === null ? CHECK_INTERVAL_MS.local : CHECK_INTERVAL_MS.remote;
    timer = setTimeout(
      () => {
        if (document.visibilityState === "hidden") schedule(host);
        else void check();
      },
      // Every try signs in anew, and a server can lock out who fails too often.
      Math.min(interval * 2 ** missed, MAX_CHECK_INTERVAL_MS),
    );
  }

  /** Leaves the open workspace, and drops every answer about it. */
  function leave(): void {
    generation++;
    clearTimeout(timer);
    workspace = null;
  }

  /** Opens the focused workspace unless it is open already, and asks the worker for its id if Orca did not tell it. */
  async function follow(): Promise<void> {
    const current = ++following;
    let target: Workspace | null = null;
    if (focused && focused.id !== null) {
      target = { id: focused.id, name: focused.name };
    } else if (focused) {
      const repo = { name: focused.name, host: null };
      if (view.kind === "none") dispatch({ type: "opening", repo });
      // This can be the open workspace, so nothing about that is dropped before the answer.
      const found = await ask(host.request("workspace.focused", undefined));
      if (current !== following) return;
      if (!found.ok) {
        // Most likely only a terminal of the open workspace changed, so the screen and what is typed there stay.
        if (repo.name === workspace?.name && !openFailed) {
          return dispatch({ type: "check failed", stale: { error: found.error, checkedAt } });
        }
        leave();
        return dispatch({ type: "failed", repo, error: found.error });
      }
      target = found.value;
    }
    // The event also comes when a terminal opens or closes. After a failure that is a reason to look again.
    if (target && target.id === workspace?.id && !openFailed) {
      // Its name can have changed.
      workspace = target;
      return;
    }
    if (target && target.id !== workspace?.id && view.kind !== "ready") {
      dispatch({ type: "opening", repo: { name: target.name, host: null } });
    }
    await open(target);
  }

  async function open(target: Workspace | null): Promise<void> {
    const current = ++generation;
    clearTimeout(timer);
    workspace = target;
    openFailed = false;
    if (!target) return dispatch({ type: "closed" });

    const opened = await ask(host.request("repo.open", { workspaceId: target.id }));
    if (current !== generation) return;
    if (!opened.ok) {
      const { error } = opened;
      openFailed = true;
      return dispatch({ type: "failed", repo: { name: target.name, host: error.host ?? null }, error });
    }
    const repo = opened.value;
    // Another worktree of the same repository has the same graph.
    const known = view.kind === "ready" && view.repo.key === repo.key ? view.graph : null;
    // An event that tries again after a failure keeps that on screen until there is something better to show.
    if (!known && view.kind !== "failed") dispatch({ type: "opening", repo });
    const loaded = await read(target.id, known);
    if (current !== generation) return;
    if (!loaded.ok) {
      openFailed = true;
      return dispatch({ type: "failed", repo, error: loaded.error });
    }
    checkedAt = Date.now();
    shown = current;
    missed = 0;
    dispatch({ type: "loaded", workspaceId: target.id, repo, ...loaded.value });
    schedule(repo.host);
  }

  /** Reads the state, and the graph unless `known` still fits. */
  async function read(
    workspaceId: string,
    known: Graph | null,
  ): Promise<Result<Pick<Extract<View, { kind: "ready" }>, "state" | "graph">>> {
    const [state, graph] = await Promise.all([
      ask(host.request("repo.state", { workspaceId })),
      known ? { ok: true as const, value: known } : readGraph(workspaceId),
    ]);
    if (!state.ok) return state;
    if (!graph.ok) return graph;
    if (graph.value.tips !== state.value.tips) {
      const reread = await readGraph(workspaceId);
      return reread.ok ? { ok: true, value: { state: state.value, graph: reread.value } } : reread;
    }
    // A page can have arrived in the meantime.
    const latest = graph.value === known && view.kind === "ready" ? view.graph : graph.value;
    return { ok: true, value: { state: state.value, graph: latest } };
  }

  /** Reads the first page, or as much as the screen has of this repository, to keep the scroll position valid. */
  async function readGraph(workspaceId: string): Promise<Result<Graph>> {
    // Counted again for every page, because the screen can get another page in the meantime.
    const wanted = () => (view.kind === "ready" ? Math.max(PAGE_COMMITS, view.graph.commits.length) : PAGE_COMMITS);
    let graph: Graph | null = null;
    while (!graph || (!graph.done && graph.commits.length < wanted())) {
      const skip: number = graph?.commits.length ?? 0;
      const limit = Math.min(MAX_PAGE_COMMITS, wanted() - skip);
      const page = await ask(host.request("graph.page", { workspaceId, skip, limit }));
      if (!page.ok) return page;
      const { commits, done, tips } = page.value;
      if (!graph) graph = { commits, layout: layout(commits), done, tips };
      // The repository changed between two pages: they do not fit together, so start again.
      else graph = tips === graph.tips ? extend(graph, page.value) : null;
    }
    return { ok: true, value: graph };
  }

  async function check(): Promise<void> {
    const current = generation;
    if (checking === current) checkAgain = true;
    if (checking === current || shown !== current || view.kind !== "ready" || !workspace) return;
    checking = current;
    checkAgain = false;
    clearTimeout(timer);
    const { repo, state, graph } = view;
    const workspaceId = workspace.id;

    let error: AppError | null = null;
    const checked = await ask(host.request("repo.check", { workspaceId, fingerprint: state.fingerprint }));
    if (current !== generation) return;
    if (!checked.ok) {
      error = checked.error;
    } else if (checked.value.changed) {
      const loaded = await read(workspaceId, graph);
      if (current !== generation) return;
      if (loaded.ok) dispatch({ type: "loaded", workspaceId, repo, ...loaded.value });
      else error = loaded.error;
    }
    missed = error?.code === "host_unreachable" ? missed + 1 : 0;
    if (error) {
      dispatch({ type: "check failed", stale: { error, checkedAt } });
    } else {
      checkedAt = Date.now();
      dispatch({ type: "checked" });
      if (view.pageError) void loadMore();
    }
    checking = 0;
    if (checkAgain) void check();
    else schedule(repo.host);
  }

  async function loadMore(limit = PAGE_COMMITS): Promise<void> {
    if (view.kind !== "ready" || view.graph.done || extending === view.graph) return;
    const { graph, workspaceId } = view;
    extending = graph;
    const page = await ask(host.request("graph.page", { workspaceId, skip: graph.commits.length, limit }));
    if (extending === graph) extending = null;
    // The page continues this graph and no other one.
    if (view.kind !== "ready" || view.graph !== graph) return;
    if (!page.ok) dispatch({ type: "page failed", error: page.error });
    else if (page.value.tips === graph.tips) dispatch({ type: "extended", page: page.value });
    else void check();
  }

  return {
    start(): () => void {
      const stop = host.onWorkspace((next) => {
        focused = next;
        void follow();
      });
      return () => {
        stop();
        following++;
        leave();
      };
    },
    loadMore: (limit?: number) => void loadMore(limit),
    check: () => void check(),
    retry() {
      // Without a workspace, looking up its id has failed.
      const target = workspace ?? focused;
      if (!target) return;
      dispatch({ type: "opening", repo: { name: target.name, host: null } });
      void (workspace ? open(workspace) : follow());
    },
  };
}
