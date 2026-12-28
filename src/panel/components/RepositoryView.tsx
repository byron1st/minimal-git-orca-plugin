import { useCallback, useMemo, useRef, useState } from "react";
import type { PanelHost, ViewSettings } from "../host/types";
import { defaultRemote, labelsByCommit, type Label } from "../state/labels";
import type { Refresh } from "../state/refresh";
import type { Repository, View } from "../state/repository";
import { useSearch } from "../state/search";
import { isUnpushed, nameOf, targetOf, type Action, type RefTarget } from "../state/targets";
import CommitDetail from "./CommitDetail";
import GraphView from "./GraphView";
import { BranchBar, RepoBar } from "./Header";
import Icon from "./Icon";
import Menu, { type MenuItem, type Point } from "./Menu";
import { Notice } from "./Notice";
import RefDialog from "./RefDialog";
import SearchBar, { SearchProgress } from "./SearchBar";
import StaleStrip, { PageErrorStrip } from "./StaleStrip";
import Toasts from "./Toast";
import ViewOptions from "./ViewOptions";

type Props = Pick<Repository, "loadMore" | "check"> & {
  host: PanelHost;
  view: Extract<View, { kind: "ready" }>;
  settings: ViewSettings;
  onToggleSetting(key: keyof ViewSettings): void;
  refresh: Refresh;
};

/** A menu or a dialog. `workspaceId` is the one it was opened in, and `commit` the row it belongs to. */
type Overlay = { workspaceId: string; commit: string } & (
  { kind: "menu"; at: Point; target: RefTarget | null } | { kind: "dialog"; action: Action }
);

const ALL_LABELS: ViewSettings = { showRemoteBranches: true, showTags: true };

/** The screen of an open repository. Its `key` is the repository, so what is selected or typed stays with that. */
export default function RepositoryView({ host, view, settings, onToggleSetting, refresh, loadMore, check }: Props) {
  const { workspaceId, repo, state, graph, stale, pageError } = view;
  const [selected, setSelected] = useState<string | null>(null);
  /** What is typed into the search bar; null while it is closed. */
  const [searchText, setSearchText] = useState<string | null>(null);
  /** The match that was stepped to; null for the first one. */
  const [steppedTo, setSteppedTo] = useState<string | null>(null);
  /** What the graph should scroll to: a commit, or whichever match becomes the current one. */
  const [target, setTarget] = useState<{ kind: "commit"; hash: string } | { kind: "match" } | null>(null);
  const graphElement = useRef<HTMLElement>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  // Another worktree of the same repository is another place to act in.
  if (overlay && overlay.workspaceId !== workspaceId) setOverlay(null);
  const closeOverlay = useCallback(() => setOverlay(null), []);

  const query = searchText?.trim() ?? "";
  const { result, retry } = useSearch(host, { workspaceId, state, query, onOutdated: check });
  const matches = result?.matches ?? [];
  const matchIndex = Math.max(
    0,
    matches.findIndex((hash) => hash === steppedTo),
  );
  const match = matches[matchIndex] ?? null;

  const refreshState = refresh.stateOf(repo.key);
  const remote = defaultRemote(state);
  const remoteTags = remote === null ? undefined : refreshState.tags.get(remote);
  const labels = useMemo(() => labelsByCommit(state, settings, remoteTags), [state, settings, remoteTags]);
  const allLabels = useMemo(() => labelsByCommit(state, ALL_LABELS, remoteTags), [state, remoteTags]);
  const selectedCommit = useMemo(() => graph.commits.find(({ hash }) => hash === selected), [graph, selected]);

  function select(hash: string): void {
    setSelected(hash);
    setTarget({ kind: "commit", hash });
    if (matches.includes(hash)) setSteppedTo(hash);
  }

  function search(text: string | null): void {
    setSearchText(text);
    setSteppedTo(null);
    setTarget(text === null ? null : { kind: "match" });
    if (text === null) graphElement.current?.focus();
  }

  function step(by: 1 | -1): void {
    if (matches.length === 0) return;
    const hash = matches[(matchIndex + by + matches.length) % matches.length];
    setSteppedTo(hash);
    setTarget({ kind: "commit", hash });
    if (selected !== null) setSelected(hash);
  }

  const act = (commit: string, action: Action) => setOverlay({ kind: "dialog", workspaceId, commit, action });

  function openMenu(at: Point, commit: string, label: Label | null): void {
    const target = label && targetOf(label, commit, state);
    setOverlay({ kind: "menu", workspaceId, commit, at, target });
  }

  async function copyHash(hash: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(hash);
      refresh.say(repo.key, { kind: "done", title: `Copied ${hash.slice(0, 7)}` });
    } catch (cause) {
      console.error("[minimal-git] Could not copy the hash", cause);
      const text = "Orca does not allow copying here. Open the commit to select its hash.";
      refresh.say(repo.key, { kind: "failed", title: "Could not copy the hash", text });
    }
  }

  function menuItems(commit: string, target: RefTarget | null): MenuItem[] {
    const branch: MenuItem = {
      icon: "branch",
      text: target ? "Create branch from here…" : "Create branch…",
      onSelect: () => act(commit, { kind: "createBranch", commit }),
    };
    if (!target) {
      return [
        branch,
        { icon: "tag", text: "Create tag…", onSelect: () => act(commit, { kind: "createTag", commit }) },
        { icon: "copy", text: "Copy hash", separated: true, onSelect: () => void copyHash(commit) },
      ];
    }
    const remove: MenuItem = {
      icon: "trash",
      text: target.kind === "remoteBranch" ? `Delete from ${target.remote}…` : "Delete…",
      danger: true,
      separated: target.kind !== "branch",
      onSelect: () => act(commit, { kind: "delete", target }),
    };
    if (target.kind === "remoteBranch") return [branch, remove];
    const { remotes } = state;
    const push: MenuItem = {
      icon: "upload",
      text: remotes.length === 1 ? `Push to ${remotes[0]}` : "Push…",
      note: target.kind === "branch" ? "No checkout needed" : "Only this tag",
      onSelect: () => act(commit, { kind: "push", target }),
    };
    if (target.kind === "tag") return [push, branch, remove];
    branch.separated = true;
    const { name } = target;
    return [
      push,
      branch,
      { icon: "pencil", text: "Rename…", onSelect: () => act(commit, { kind: "rename", name }) },
      remove,
    ];
  }

  if (graph.commits.length === 0) {
    return (
      <>
        <div className="divided">
          <RepoBar repo={repo} />
        </div>
        {stale && <StaleStrip stale={stale} host={repo.host} onRetry={check} />}
        <Notice
          icon="branch"
          title="No commits yet"
          text={`The graph starts with the first commit${state.head.kind === "unborn" ? ` on ${state.head.name}` : ""}.`}
        />
      </>
    );
  }

  /** The current branch as the bar shows it. */
  function pushCurrent(): void {
    if (state.head.kind !== "branch") return;
    const { name, commit } = state.head;
    act(commit, { kind: "push", target: { kind: "branch", name, commit } });
  }

  function pushLabel(commit: string, label: Label): void {
    const target = targetOf(label, commit, state);
    if (target && target.kind !== "remoteBranch") act(commit, { kind: "push", target });
  }

  const isSearching = searchText !== null;
  return (
    <>
      <RepoBar repo={repo}>
        <button
          type="button"
          className="icon-button"
          aria-label="Find commits"
          aria-expanded={isSearching}
          onClick={() => search(isSearching ? null : "")}
        >
          <Icon name="search" />
        </button>
        <ViewOptions settings={settings} onToggle={onToggleSetting} />
        <button
          type="button"
          className={refreshState.running ? "icon-button spinning" : "icon-button"}
          aria-label="Fetch all remotes"
          aria-disabled={refreshState.running}
          onClick={() => refresh.start({ workspaceId, repo, remotes: state.remotes })}
        >
          <Icon name="refresh" />
        </button>
      </RepoBar>
      {isSearching ? (
        <SearchBar
          text={searchText}
          result={result}
          index={matchIndex}
          onChange={search}
          onStep={step}
          onClose={() => search(null)}
        />
      ) : (
        <BranchBar state={state} onPush={pushCurrent} />
      )}
      {stale ? (
        <StaleStrip stale={stale} host={repo.host} onRetry={check} />
      ) : (
        pageError && <PageErrorStrip error={pageError} onRetry={() => loadMore()} />
      )}
      <GraphView
        scroller={graphElement}
        graph={graph}
        state={state}
        labels={labels}
        selected={target?.kind === "match" ? (match ?? selected) : (selected ?? match)}
        marked={overlay?.commit ?? null}
        query={query}
        matches={result?.matches ?? null}
        target={target}
        targetHash={target?.kind === "commit" ? target.hash : target && match}
        paused={stale !== null || pageError !== null}
        onLoadMore={loadMore}
        onSelect={select}
        onMenu={openMenu}
      />
      {result && !result.done && <SearchProgress result={result} onRetry={retry} />}
      {selected !== null && (
        <CommitDetail
          host={host}
          workspaceId={workspaceId}
          hash={selected}
          commit={selectedCommit}
          labels={allLabels.get(selected) ?? []}
          remote={remote}
          onSelect={select}
          onCreate={(kind) => act(selected, { kind, commit: selected })}
          hasMenu={(label) => targetOf(label, selected, state) !== null}
          onMenu={(at, label) => openMenu(at, selected, label)}
          canPush={(label) => isUnpushed(label, state)}
          onPush={(label) => pushLabel(selected, label)}
          onClose={() => {
            setSelected(null);
            graphElement.current?.focus();
          }}
        />
      )}
      {overlay?.kind === "menu" && (
        <Menu
          title={overlay.target ? nameOf(overlay.target) : overlay.commit.slice(0, 7)}
          items={menuItems(overlay.commit, overlay.target)}
          at={overlay.at}
          onClose={closeOverlay}
        />
      )}
      {overlay?.kind === "dialog" && (
        <RefDialog
          host={host}
          workspaceId={overlay.workspaceId}
          state={state}
          remoteTags={remoteTags}
          action={overlay.action}
          subjectOf={(hash) => graph.commits.find((commit) => commit.hash === hash)?.subject}
          onChanged={check}
          onRefresh={() => refresh.start({ workspaceId, repo, remotes: state.remotes })}
          onRemoteTags={(remote, change) => refresh.updateTags(repo.key, remote, change)}
          say={(toast) => refresh.say(repo.key, toast)}
          onClose={closeOverlay}
        />
      )}
      {refreshState.toasts.length > 0 && (
        <Toasts toasts={refreshState.toasts} onDismiss={(toast) => refresh.dismiss(repo.key, toast)} />
      )}
    </>
  );
}
