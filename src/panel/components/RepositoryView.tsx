import { useCallback, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Worktree } from "../../protocol";
import type { PanelHost, ViewSettings } from "../host/types";
import { defaultRemote, labelsByCommit, type Label } from "../state/labels";
import type { Refresh } from "../state/refresh";
import type { Repository, View } from "../state/repository";
import { useSearch } from "../state/search";
import {
  isUnpushed,
  lacksUpstream,
  nameOf,
  switchTargetOf,
  targetOf,
  updateOf,
  worktreeOf,
  type Action,
  type RefTarget,
} from "../state/targets";
import CommitDetail from "./CommitDetail";
import GraphView from "./GraphView";
import { BranchBar, RepoBar, SettingsButton } from "./Header";
import Icon from "./Icon";
import type { Point } from "./floating";
import Menu, { type MenuItem } from "./Menu";
import { Notice } from "./Notice";
import RefDialog from "./RefDialog";
import SettingsView, { type Drafts, type Section } from "./SettingsView";
import SearchBar, { SearchProgress } from "./SearchBar";
import StaleStrip, { PageErrorStrip } from "./StaleStrip";
import Toasts from "./Toast";
import ViewOptions from "./ViewOptions";
import WorktreePopover from "./WorktreePopover";

type Props = Pick<Repository, "loadMore" | "check"> & {
  host: PanelHost;
  view: Extract<View, { kind: "ready" }>;
  settings: ViewSettings;
  onToggleSetting(key: keyof ViewSettings): void;
  refresh: Refresh;
};

/** A menu, a dialog, or what is known of another worktree. `workspaceId` is the one it was opened in, and `commit` the row it belongs to. */
type Overlay = { workspaceId: string; commit: string } & (
  | { kind: "menu"; at: Point; target: RefTarget | null }
  | { kind: "worktree"; at: Point; name: string; worktree: Worktree }
  | { kind: "dialog"; action: Action }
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
  /** The settings screen, the workspace it was opened in, and the section to start with. */
  const [settingsAt, setSettingsAt] = useState<{ workspaceId: string; section: Section | null } | null>(null);
  if (settingsAt && settingsAt.workspaceId !== workspaceId) setSettingsAt(null);
  /** What is typed on the settings screen and not saved. It stays when that is closed. */
  const [drafts, setDrafts] = useState<Drafts>({});
  const settingsButton = useRef<HTMLButtonElement>(null);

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

  function openSettings(section: Section | null): void {
    setOverlay(null);
    setSettingsAt({ workspaceId, section });
  }

  const act = (commit: string, action: Action) => setOverlay({ kind: "dialog", workspaceId, commit, action });

  function openMenu(at: Point, commit: string, label: Label | null): void {
    const target = label && targetOf(label, commit, state);
    setOverlay({ kind: "menu", workspaceId, commit, at, target });
  }

  function showWorktree(at: Point, commit: string, { name, path }: Label): void {
    const worktree = state.worktrees.find((each) => each.path === path);
    if (worktree) setOverlay({ kind: "worktree", workspaceId, commit, at, name, worktree });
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

  const isDetachedAt = (commit: string) => state.head.kind === "detached" && state.head.commit === commit;
  const checkOut = (commit: string) => act(commit, { kind: "switch", target: { kind: "commit", commit } });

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
        ...(isDetachedAt(commit)
          ? []
          : [{ icon: "checkout" as const, text: "Check out commit…", onSelect: () => checkOut(commit) }]),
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
    const goTo = () => act(commit, { kind: "switch", target: switchTargetOf(target) });
    if (target.kind === "remoteBranch") {
      const note = "Creates a local branch if there is none";
      return [{ icon: "switch", text: "Switch to this branch", note, onSelect: goTo }, branch, remove];
    }
    const { remotes } = state;
    const push: MenuItem = {
      icon: "upload",
      text: remotes.length === 1 ? `Push to ${remotes[0]}` : "Push…",
      note: target.kind === "branch" ? "No checkout needed" : "Only this tag",
      onSelect: () => act(commit, { kind: "push", target }),
    };
    if (target.kind === "tag") {
      return [push, { icon: "checkout", text: "Check out tag…", onSelect: goTo }, branch, remove];
    }
    branch.separated = true;
    const { name } = target;
    const elsewhere = worktreeOf(state, name);
    const inUse = elsewhere && (elsewhere.prunable ? "Its worktree folder is gone" : "Open in another worktree");
    const update = updateOf(state, name);
    return [
      push,
      {
        icon: "download",
        text: update.source === null ? "Update" : `Update from ${update.source}`,
        note: update.reason ?? inUse ?? update.note,
        disabled: !update.target || elsewhere?.prunable,
        onSelect: () => update.target && act(commit, { kind: "update", target: update.target }),
      },
      ...(lacksUpstream(state, name)
        ? [{ icon: "settings" as const, text: "Set upstream…", onSelect: () => openSettings("upstreams") }]
        : []),
      ...(state.head.kind === "branch" && state.head.name === name
        ? []
        : [
            {
              icon: "switch" as const,
              text: "Switch to this branch",
              note: inUse,
              disabled: elsewhere?.prunable,
              onSelect: goTo,
            },
          ]),
      branch,
      { icon: "pencil", text: "Rename…", onSelect: () => act(commit, { kind: "rename", name }) },
      remove,
    ];
  }

  /** The current branch as the bar shows it. */
  function pushCurrent(): void {
    if (state.head.kind !== "branch") return;
    const { name, commit } = state.head;
    act(commit, { kind: "push", target: { kind: "branch", name, commit } });
  }

  function updateCurrent(): void {
    if (state.head.kind !== "branch") return;
    const { target } = updateOf(state, state.head.name);
    if (target) act(state.head.commit, { kind: "update", target });
  }

  function pushLabel(commit: string, label: Label): void {
    const target = targetOf(label, commit, state);
    if (target && target.kind !== "remoteBranch") act(commit, { kind: "push", target });
  }

  const isSearching = searchText !== null;
  const emptyScreen = (
    <>
      <div className="divided">
        <RepoBar repo={repo}>
          <SettingsButton ref={settingsButton} onOpen={() => openSettings(null)} />
        </RepoBar>
      </div>
      {stale && <StaleStrip stale={stale} host={repo.host} onRetry={check} />}
      <Notice
        icon="branch"
        title="No commits yet"
        text={`The graph starts with the first commit${state.head.kind === "unborn" ? ` on ${state.head.name}` : ""}. Settings are ready to use.`}
      />
    </>
  );
  const graphScreen = (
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
        <SettingsButton ref={settingsButton} onOpen={() => openSettings(null)} />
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
        <BranchBar
          state={state}
          onUpdate={updateCurrent}
          onPush={pushCurrent}
          onSetUpstream={() => openSettings("upstreams")}
          onCreateBranch={() => {
            if (state.head.kind !== "detached") return;
            act(state.head.commit, { kind: "createBranch", commit: state.head.commit });
          }}
        />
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
        onWorktree={showWorktree}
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
          onCheckOut={isDetachedAt(selected) ? null : () => checkOut(selected)}
          popupOf={(label) => {
            if (targetOf(label, selected, state) !== null) return "menu";
            // Without a branch, all that can be done with a worktree is to go there.
            return label.path === undefined ? null : "dialog";
          }}
          onPopup={(kind, at, label) => (kind === "dialog" ? showWorktree : openMenu)(at, selected, label)}
          canPush={(label) => isUnpushed(label, state)}
          onPush={(label) => pushLabel(selected, label)}
          onClose={() => {
            setSelected(null);
            graphElement.current?.focus();
          }}
        />
      )}
    </>
  );

  return (
    <>
      {/* It keeps its place behind the settings, out of reach. */}
      <div className="screen" inert={settingsAt !== null}>
        {graph.commits.length === 0 ? emptyScreen : graphScreen}
      </div>
      <SettingsView
        key={workspaceId}
        host={host}
        workspaceId={workspaceId}
        isOpen={settingsAt !== null}
        repo={repo}
        state={state}
        section={settingsAt?.section ?? null}
        drafts={drafts}
        onDraft={(key, draft, of) => setDrafts((all) => (of && all[key] !== of ? all : { ...all, [key]: draft }))}
        canRefresh={graph.commits.length > 0}
        onRemoteChanged={(name) => refresh.forgetTags(repo.key, name)}
        onChanged={check}
        say={(toast) => refresh.say(repo.key, toast)}
        onClose={() => {
          // Nothing behind the settings takes the focus before they are gone.
          flushSync(() => setSettingsAt(null));
          settingsButton.current?.focus();
        }}
      />
      {overlay?.kind === "menu" && (
        <Menu
          title={overlay.target ? nameOf(overlay.target) : overlay.commit.slice(0, 7)}
          items={menuItems(overlay.commit, overlay.target)}
          at={overlay.at}
          onClose={closeOverlay}
        />
      )}
      {overlay?.kind === "worktree" && (
        <WorktreePopover
          name={overlay.name}
          worktree={overlay.worktree}
          at={overlay.at}
          onOpen={() => act(overlay.commit, { kind: "openWorktree", path: overlay.worktree.path })}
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
          onAddRemote={() => openSettings("remotes")}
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
