import { useMemo, useRef, useState } from "react";
import type { PanelHost, ViewSettings } from "../host/types";
import { defaultRemote, labelsByCommit } from "../state/labels";
import type { Refresh } from "../state/refresh";
import type { Repository, View } from "../state/repository";
import { useSearch } from "../state/search";
import CommitDetail from "./CommitDetail";
import GraphView from "./GraphView";
import { BranchBar, RepoBar } from "./Header";
import Icon from "./Icon";
import { Notice } from "./Notice";
import SearchBar, { SearchProgress } from "./SearchBar";
import StaleStrip, { PageErrorStrip } from "./StaleStrip";
import Toast from "./Toast";
import ViewOptions from "./ViewOptions";

type Props = Pick<Repository, "loadMore" | "check"> & {
  host: PanelHost;
  view: Extract<View, { kind: "ready" }>;
  settings: ViewSettings;
  onToggleSetting(key: keyof ViewSettings): void;
  refresh: Refresh;
};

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

  const query = searchText?.trim() ?? "";
  const { result, retry } = useSearch(host, { workspaceId, state, query, onOutdated: check });
  const matches = result?.matches ?? [];
  const matchIndex = Math.max(
    0,
    matches.findIndex(({ hash }) => hash === steppedTo),
  );
  const match = matches[matchIndex]?.hash ?? null;

  const refreshState = refresh.stateOf(repo.key);
  const remote = defaultRemote(state);
  const remoteTags = remote === null ? undefined : refreshState.tags.get(remote);
  const labels = useMemo(() => labelsByCommit(state, settings, remoteTags), [state, settings, remoteTags]);
  const allLabels = useMemo(() => labelsByCommit(state, ALL_LABELS, remoteTags), [state, remoteTags]);
  const selectedCommit = useMemo(() => graph.commits.find(({ hash }) => hash === selected), [graph, selected]);

  function select(hash: string): void {
    setSelected(hash);
    setTarget({ kind: "commit", hash });
    if (matches.some((each) => each.hash === hash)) setSteppedTo(hash);
  }

  function search(text: string | null): void {
    setSearchText(text);
    setSteppedTo(null);
    setTarget(text === null ? null : { kind: "match" });
    if (text === null) graphElement.current?.focus();
  }

  function step(by: 1 | -1): void {
    if (matches.length === 0) return;
    const { hash } = matches[(matchIndex + by + matches.length) % matches.length];
    setSteppedTo(hash);
    setTarget({ kind: "commit", hash });
    if (selected !== null) setSelected(hash);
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
          onClick={() => refresh.start({ workspaceId, repoKey: repo.key, remotes: state.remotes })}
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
        <BranchBar state={state} />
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
        query={query}
        matches={result?.matches ?? null}
        target={target}
        targetHash={target?.kind === "commit" ? target.hash : target && match}
        paused={stale !== null || pageError !== null}
        onLoadMore={loadMore}
        onSelect={select}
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
          onClose={() => {
            setSelected(null);
            graphElement.current?.focus();
          }}
        />
      )}
      {refreshState.toast && <Toast toast={refreshState.toast} onDismiss={() => refresh.dismiss(repo.key)} />}
    </>
  );
}
