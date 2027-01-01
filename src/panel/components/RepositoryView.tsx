import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { HistoryAction, Worktree } from "../../protocol";
import type { PanelHost, ViewSettings } from "../host/types";
import { defaultRemote, labelsByCommit, type Label } from "../state/labels";
import type { Message } from "../state/messages";
import { busyNote, inProgress, waitNote } from "../state/operation";
import type { Problem } from "../state/dialogWork";
import type { Refresh } from "../state/refresh";
import type { RefListKind, RefRow } from "../state/refs";
import type { Repository, View } from "../state/repository";
import { useSearch } from "../state/search";
import {
  containedIn,
  noPushReason,
  isUnpushed,
  lacksUpstream,
  nameOf,
  refOf,
  switchTargetOf,
  targetOf,
  updateOf,
  worktreeOf,
  type Action,
  type RefTarget,
  type UpdateTarget,
} from "../state/targets";
import ChangesView from "./ChangesView";
import CommitDetail from "./CommitDetail";
import ConflictsView from "./ConflictsView";
import GraphView from "./GraphView";
import { BranchBar, RepoBar, SettingsButton } from "./Header";
import Icon from "./Icon";
import type { Point } from "./floating";
import Menu, { type MenuItem } from "./Menu";
import { Notice } from "./Notice";
import OperationStrip from "./OperationStrip";
import RefDialog from "./RefDialog";
import RefList from "./RefList";
import SettingsView, { type Drafts, type Section } from "./SettingsView";
import SearchBar, { SearchProgress } from "./SearchBar";
import StaleStrip, { PageErrorStrip } from "./StaleStrip";
import StashesView from "./StashesView";
import Toasts from "./Toast";
import ViewOptions from "./ViewOptions";
import ViewTabs, { type ViewName } from "./ViewTabs";
import WorktreePopover from "./WorktreePopover";

type Props = Pick<Repository, "loadMore" | "check"> & {
  host: PanelHost;
  view: Extract<View, { kind: "ready" }>;
  settings: ViewSettings;
  onToggleSetting(key: keyof ViewSettings): void;
  refresh: Refresh;
  /** What is typed for the next commit of this worktree. */
  message: Message;
};

/** The row that something was opened from: the one of `commit` in the graph, or of `ref`, a full name, in a list. */
type Place = { commit: string | null; ref?: string };

/** A menu, a dialog, or what is known of another worktree. `workspaceId` is the one it was opened in. */
type Overlay = { workspaceId: string; place: Place } & (
  | { kind: "commitMenu"; at: Point; commit: string }
  | { kind: "refMenu"; at: Point; target: RefTarget }
  | { kind: "worktree"; at: Point; name: string; worktree: Worktree }
  | { kind: "dialog"; action: Action }
);

/** The height of the buttons at the bottom of the conflict screen. */
const CONFLICT_ACTIONS_PX = 57;
const ALL_LABELS: ViewSettings = { showRemoteBranches: true, showTags: true };

/** The screen of an open repository. Its `key` is the repository, so what is selected or typed stays with that. */
export default function RepositoryView({
  host,
  view,
  settings,
  onToggleSetting,
  refresh,
  loadMore,
  check,
  message,
}: Props) {
  const { workspaceId, repo, state, graph, stale, pageError } = view;
  const [selected, setSelected] = useState<string | null>(null);
  /** What is typed into the search bar; null while it is closed. */
  const [searchText, setSearchText] = useState<string | null>(null);
  /** The match that was stepped to; null for the first one. */
  const [steppedTo, setSteppedTo] = useState<string | null>(null);
  /** What the graph should scroll to: a commit, or whichever match becomes the current one. */
  const [target, setTarget] = useState<{ kind: "commit"; hash: string } | { kind: "match" } | null>(null);
  /** The merge commit that was just made here. It is marked until another commit is selected. */
  const [merged, setMerged] = useState<string | null>(null);
  const graphElement = useRef<HTMLElement>(null);
  const [shownView, setShownView] = useState<ViewName>("graph");
  /** What is typed into the filters of the lists. */
  const [filters, setFilters] = useState<Record<RefListKind, string>>({ branches: "", tags: "" });
  /** The closed sections of the branches, by their remote. */
  const [closed, setClosed] = useState<ReadonlySet<string | null>>(new Set());
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  // Another worktree of the same repository is another place to act in.
  if (overlay && overlay.workspaceId !== workspaceId) setOverlay(null);
  const closeOverlay = useCallback(() => setOverlay(null), []);
  /** The settings screen, the workspace it was opened in, and the section to start with. */
  const [settingsAt, setSettingsAt] = useState<{ workspaceId: string; section: Section | null } | null>(null);
  if (settingsAt && settingsAt.workspaceId !== workspaceId) setSettingsAt(null);
  /** The conflict screen, the workspace it was opened in, and why the start that led there stopped. */
  const [conflictsAt, setConflictsAt] = useState<{ workspaceId: string; problem?: Problem } | null>(null);
  if (conflictsAt && conflictsAt.workspaceId !== workspaceId) setConflictsAt(null);
  /** The screen of the uncommitted changes: the workspace it was opened in. The two others can cover it. */
  const [changesAt, setChangesAt] = useState<string | null>(null);
  if (changesAt !== null && changesAt !== workspaceId) setChangesAt(null);
  /** The height of the bottom of that screen. */
  const [footer, setFooter] = useState(0);
  /** What is typed on the settings screen and not saved. It stays when that is closed. */
  const [drafts, setDrafts] = useState<Drafts>({});
  const settingsButton = useRef<HTMLButtonElement>(null);
  const resolveButton = useRef<HTMLButtonElement>(null);
  const changesButton = useRef<HTMLButtonElement>(null);
  /** Where the focus goes back to once the conflict screen is gone. */
  const focusBack = useRef<"resolve" | "settings" | null>(null);
  useLayoutEffect(() => {
    if (conflictsAt !== null || focusBack.current === null) return;
    const resolve = focusBack.current === "resolve" ? resolveButton.current : null;
    focusBack.current = null;
    // That screen takes the focus itself.
    if (changesAt !== null) return;
    // The strip goes away with the operation.
    (resolve ?? settingsButton.current)?.focus();
  }, [conflictsAt, changesAt]);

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
    setMerged(null);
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

  /** Goes from a list to a commit in the graph. */
  function showInGraph(commit: string): void {
    // The graph takes no focus while it is hidden, and a menu that closes gives the focus back to the list.
    flushSync(() => {
      setShownView("graph");
      select(commit);
    });
    graphElement.current?.focus();
  }

  function toggleSection(remote: string | null): void {
    const next = new Set(closed);
    if (!next.delete(remote)) next.add(remote);
    setClosed(next);
  }

  const act = (place: Place, action: Action) => setOverlay({ kind: "dialog", workspaceId, place, action });
  const placeOf = ({ commit, target }: RefRow): Place => ({ commit, ref: refOf(target) });
  const blocked = busyNote(state);
  const openConflicts = (problem?: Problem) => {
    setOverlay(null);
    setConflictsAt({ workspaceId, problem });
  };
  const openStash = () => {
    if (blocked) return;
    act({ commit: null }, { kind: "stashSave" });
  };
  const history = (place: Place, action: HistoryAction, commit: string, name: string, ref?: string) =>
    act(place, { kind: "history", action, commit, name, ref });

  /** An action that asks first. Dimmed while something is in progress, which the menu says once, or for `reason`. */
  const dimmed = (text: string, reason: string | false = false) =>
    blocked || reason
      ? { text, note: blocked ? undefined : reason || undefined, disabled: true }
      : { text: `${text}…` };

  /** `ref` is the full name of what the menu is about, unless that is a commit. */
  function historyItems(place: Place, commit: string | null, name: string, ref?: string): MenuItem[] {
    if (commit === null || state.head.kind === "unborn") return [];
    const detached = state.head.kind !== "branch";
    const { has, hasMerges } = containedIn(graph.commits, state.head.commit, commit);
    const isOnTop = has && !hasMerges;
    return [
      {
        icon: "merge",
        ...dimmed(detached ? "Merge into detached HEAD" : "Merge into current branch", has && "Already in it"),
        separated: true,
        onSelect: () => history(place, "merge", commit, name, ref),
      },
      detached
        ? { icon: "rebase", ...dimmed("Rebase", "Needs a current branch"), onSelect: () => undefined }
        : {
            icon: "rebase",
            ...dimmed("Rebase current branch onto this", isOnTop && "Already on top of it"),
            onSelect: () => history(place, "rebase", commit, name, ref),
          },
    ];
  }

  function commitOfUpdate(target: UpdateTarget): { commit: string; name: string; ref: string } | null {
    const { remote, branch } = target.upstream;
    if (remote === ".") {
      const found = state.branches.find((each) => each.name === branch);
      return found ? { commit: found.commit, name: branch, ref: refOf({ kind: "branch", ...found }) } : null;
    }
    const found = state.remoteBranches.find((each) => each.remote === remote && each.branch === branch);
    if (!found) return null;
    const ref = { kind: "remoteBranch" as const, ...found };
    return { commit: found.commit, name: nameOf(ref), ref: refOf(ref) };
  }

  function offer(next: "stash" | "merge" | "rebase" | "resolve"): void {
    if (next === "resolve") return openConflicts();
    if (next === "stash") {
      setOverlay(null);
      openStash();
      return;
    }
    if (overlay?.kind !== "dialog" || overlay.action.kind !== "update") return;
    const found = commitOfUpdate(overlay.action.target);
    if (!found) return;
    history({ commit: found.commit }, next, found.commit, found.name, found.ref);
  }

  function openMenu(at: Point, commit: string, label: Label | null): void {
    const target = label && targetOf(label, commit, state);
    const place = { commit };
    if (target) setOverlay({ kind: "refMenu", workspaceId, place, at, target });
    else setOverlay({ kind: "commitMenu", workspaceId, place, at, commit });
  }

  function showWorktree(at: Point, commit: string, { name, path }: Label): void {
    const worktree = state.worktrees.find((each) => each.path === path);
    if (worktree) setOverlay({ kind: "worktree", workspaceId, place: { commit }, at, name, worktree });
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
  const checkOut = (commit: string) => act({ commit }, { kind: "switch", target: { kind: "commit", commit } });
  const create = (kind: "createBranch" | "createTag", commit: string) => act({ commit }, { kind, commit });

  function commitItems(commit: string): MenuItem[] {
    const name = commit.slice(0, 7);
    return [
      { icon: "branch", text: "Create branch…", onSelect: () => create("createBranch", commit) },
      { icon: "tag", text: "Create tag…", onSelect: () => create("createTag", commit) },
      ...(isDetachedAt(commit)
        ? []
        : [{ icon: "checkout" as const, ...dimmed("Check out commit"), onSelect: () => checkOut(commit) }]),
      {
        icon: "pick",
        ...dimmed("Cherry-pick"),
        separated: true,
        onSelect: () => history({ commit }, "pick", commit, name),
      },
      { icon: "revert", ...dimmed("Revert"), onSelect: () => history({ commit }, "revert", commit, name) },
      ...historyItems({ commit }, commit, name),
      { icon: "copy", text: "Copy hash", separated: true, onSelect: () => void copyHash(commit) },
    ];
  }

  /** The menu of a row in a list: that of a label, and the way to the graph. */
  function listItems(place: Place, target: RefTarget): MenuItem[] {
    const { commit } = place;
    const [first, ...others] = refItems(place, target);
    if (commit === null) return [first, ...others];
    const show: MenuItem = { icon: "checkout", text: "Show in graph", onSelect: () => showInGraph(commit) };
    return [show, { ...first, separated: true }, ...others];
  }

  function refItems(place: Place, target: RefTarget): MenuItem[] {
    const { commit } = place;
    // A tag can name something else than a commit. Then there is nothing to check out either.
    const branch: MenuItem[] =
      commit === null
        ? []
        : [
            {
              icon: "branch",
              text: "Create branch from here…",
              separated: true,
              onSelect: () => act(place, { kind: "createBranch", commit }),
            },
          ];
    const remove: MenuItem = {
      icon: "trash",
      text: target.kind === "remoteBranch" ? `Delete from ${target.remote}…` : "Delete…",
      danger: true,
      separated: target.kind === "remoteBranch" || commit === null,
      onSelect: () => act(place, { kind: "delete", target }),
    };
    const goTo = () => act(place, { kind: "switch", target: switchTargetOf(target) });
    if (target.kind === "remoteBranch") {
      const note = blocked ? undefined : "Creates a local branch if there is none";
      return [
        { icon: "switch", text: "Switch to this branch", note, disabled: Boolean(blocked), onSelect: goTo },
        ...historyItems(place, commit, nameOf(target), refOf(target)),
        ...branch,
        remove,
      ];
    }
    const { remotes } = state;
    const noPush = target.kind === "branch" ? noPushReason(target.name, state) : null;
    const push: MenuItem = {
      icon: "upload",
      text: remotes.length === 1 ? `Push to ${remotes[0]}` : "Push…",
      ...(target.kind === "tag"
        ? { note: "Only this tag" }
        : noPush !== null
          ? { note: noPush, disabled: true }
          : { note: "No checkout needed" }),
      onSelect: () => act(place, { kind: "push", target }),
    };
    if (target.kind === "tag") {
      const checkOutTag: MenuItem = { icon: "checkout", ...dimmed("Check out tag"), onSelect: goTo };
      return [
        push,
        ...(commit === null ? [] : [checkOutTag]),
        ...historyItems(place, commit, target.name, refOf(target)),
        ...branch,
        remove,
      ];
    }
    const { name } = target;
    const elsewhere = worktreeOf(state, name);
    const inUse = elsewhere && (elsewhere.prunable ? "Its worktree folder is gone" : "Open in another worktree");
    const update = updateOf(state, name);
    // Only an update of the current branch changes files, so only that one waits for the operation.
    const isCurrent = state.head.kind === "branch" && state.head.name === name;
    const updateBlocked = isCurrent ? blocked : undefined;
    return [
      push,
      {
        icon: "download",
        text: update.source === null ? "Update" : `Update from ${update.source}`,
        note: updateBlocked
          ? undefined
          : (update.reason ?? inUse ?? update.note ?? (isCurrent ? undefined : "No checkout needed")),
        disabled: Boolean(updateBlocked) || !update.target || elsewhere?.prunable,
        onSelect: () => update.target && act(place, { kind: "update", target: update.target }),
      },
      ...(lacksUpstream(state, name)
        ? [{ icon: "settings" as const, text: "Set upstream…", onSelect: () => openSettings("upstreams") }]
        : []),
      ...(isCurrent
        ? []
        : [
            {
              icon: "switch" as const,
              text: "Switch to this branch",
              note: blocked ? undefined : inUse,
              disabled: Boolean(blocked) || elsewhere?.prunable,
              onSelect: goTo,
            },
          ]),
      ...historyItems(place, commit, name, refOf(target)),
      ...branch,
      { icon: "pencil", text: "Rename…", onSelect: () => act(place, { kind: "rename", name }) },
      remove,
    ];
  }

  /** The current branch as the bar shows it. */
  function pushCurrent(): void {
    if (state.head.kind !== "branch") return;
    const { name, commit } = state.head;
    act({ commit }, { kind: "push", target: { kind: "branch", name, commit } });
  }

  function updateCurrent(): void {
    if (state.head.kind !== "branch") return;
    const { target } = updateOf(state, state.head.name);
    if (target) act({ commit: state.head.commit }, { kind: "update", target });
  }

  function push(place: Place, target: RefTarget | null): void {
    if (target && target.kind !== "remoteBranch") act(place, { kind: "push", target });
  }

  /** Not from a row, so none is marked. */
  function createBranchAtHead(): void {
    const { head } = state;
    if (head.kind !== "unborn") act({ commit: null }, { kind: "createBranch", commit: head.commit });
  }

  const isSearching = searchText !== null;
  const staleStrip = stale && <StaleStrip stale={stale} host={repo.host} onRetry={check} />;
  const emptyScreen = (
    <>
      <div className="divided">
        <RepoBar repo={repo}>
          <SettingsButton ref={settingsButton} onOpen={() => openSettings(null)} />
        </RepoBar>
      </div>
      {staleStrip}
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
        {shownView === "graph" && (
          <>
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
          </>
        )}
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
        <div className="divided">
          <BranchBar
            state={state}
            onUpdate={updateCurrent}
            onPush={pushCurrent}
            onSetUpstream={() => openSettings("upstreams")}
            onCreateBranch={() => {
              if (state.head.kind === "detached") create("createBranch", state.head.commit);
            }}
          />
          <ViewTabs current={shownView} onSelect={setShownView} />
        </div>
      )}
      {staleStrip}
      {state.operation && (
        <OperationStrip ref={resolveButton} operation={state.operation} state={state} onResolve={openConflicts} />
      )}
      <div className="views">
        {/* Hidden like this, the graph keeps its size and so its scroll position. */}
        <div
          className="view"
          inert={shownView !== "graph"}
          style={{ visibility: shownView === "graph" ? undefined : "hidden" }}
        >
          {!stale && pageError && <PageErrorStrip error={pageError} onRetry={() => loadMore()} />}
          <GraphView
            scroller={graphElement}
            graph={graph}
            state={state}
            labels={labels}
            selected={target?.kind === "match" ? (match ?? selected) : (selected ?? match)}
            marked={overlay?.place.commit ?? merged}
            query={query}
            matches={result?.matches ?? null}
            target={target}
            targetHash={target?.kind === "commit" ? target.hash : target && match}
            paused={stale !== null || pageError !== null}
            onLoadMore={loadMore}
            onSelect={select}
            onMenu={openMenu}
            onWorktree={showWorktree}
            onStash={openStash}
            onChanges={() => setChangesAt(workspaceId)}
            changesButton={changesButton}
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
              onCreate={(kind) => create(kind, selected)}
              onCheckOut={isDetachedAt(selected) ? null : () => checkOut(selected)}
              checkOutBlocked={blocked}
              popupOf={(label) => {
                if (targetOf(label, selected, state) !== null) return "menu";
                // Without a branch, all that can be done with a worktree is to go there.
                return label.path === undefined ? null : "dialog";
              }}
              onPopup={(kind, at, label) => (kind === "dialog" ? showWorktree : openMenu)(at, selected, label)}
              canPush={(label) => isUnpushed(label, state)}
              onPush={(label) => push({ commit: selected }, targetOf(label, selected, state))}
              onClose={() => {
                setSelected(null);
                graphElement.current?.focus();
              }}
            />
          )}
        </div>
        {shownView === "stashes" && (
          <div className="view">
            <StashesView
              host={host}
              workspaceId={workspaceId}
              repoName={repo.name}
              state={state}
              onSave={openStash}
              onApply={(entry, drop) => act({ commit: null }, { kind: "stashApply", entry, drop })}
              onBranch={(entry) => act({ commit: null }, { kind: "stashBranch", entry })}
              onDrop={(entry) => act({ commit: null }, { kind: "stashDrop", entry })}
            />
          </div>
        )}
        {(shownView === "branches" || shownView === "tags") && (
          <div className="view">
            <RefList
              key={shownView}
              kind={shownView}
              state={state}
              remoteTags={remoteTags}
              text={filters[shownView]}
              closed={closed}
              marked={overlay?.place.ref ?? null}
              onFilter={(text) => setFilters({ ...filters, [shownView]: text })}
              onToggle={toggleSection}
              onShow={showInGraph}
              onMenu={(at, row) =>
                setOverlay({ kind: "refMenu", workspaceId, place: placeOf(row), at, target: row.target })
              }
              onPush={(row) => push(placeOf(row), row.target)}
              onCreateBranch={shownView === "branches" && state.head.kind !== "unborn" ? createBranchAtHead : null}
            />
          </div>
        )}
      </div>
    </>
  );

  return (
    <>
      {/* It keeps its place behind the settings, out of reach. */}
      <div className="screen" inert={settingsAt !== null || conflictsAt !== null || changesAt !== null}>
        {graph.commits.length === 0 ? emptyScreen : graphScreen}
      </div>
      {changesAt !== null && (
        <ChangesView
          host={host}
          workspaceId={workspaceId}
          hostName={repo.host}
          state={state}
          isCovered={settingsAt !== null || conflictsAt !== null}
          stale={staleStrip}
          message={message}
          onUpdate={updateCurrent}
          onPush={pushCurrent}
          onSetUpstream={() => openSettings("upstreams")}
          onCreateBranch={createBranchAtHead}
          onStash={openStash}
          onResolve={() => openConflicts()}
          onSettings={() => openSettings(null)}
          onChanged={check}
          say={(toast) => refresh.say(repo.key, toast)}
          onFooter={setFooter}
          onClose={() => {
            // Nothing behind the screen takes the focus before it is gone.
            flushSync(() => setChangesAt(null));
            // The graph can be scrolled by less than a row, and stays so.
            (changesButton.current ?? graphElement.current)?.focus({ preventScroll: true });
          }}
        />
      )}
      {conflictsAt !== null && (
        <ConflictsView
          host={host}
          workspaceId={workspaceId}
          hostName={repo.host}
          state={state}
          problem={conflictsAt.problem}
          onChanged={check}
          say={(toast) => refresh.say(repo.key, toast)}
          onClose={(isOver) => {
            focusBack.current = isOver ? "settings" : "resolve";
            setConflictsAt(null);
          }}
        />
      )}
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
          if (changesAt === null) settingsButton.current?.focus();
        }}
      />
      {overlay?.kind === "commitMenu" && (
        <Menu
          title={overlay.commit.slice(0, 7)}
          notice={waitNote(state)}
          items={commitItems(overlay.commit)}
          at={overlay.at}
          onClose={closeOverlay}
        />
      )}
      {overlay?.kind === "refMenu" && (
        <Menu
          title={nameOf(overlay.target)}
          showTitle={overlay.place.ref === undefined}
          notice={waitNote(state)}
          items={(overlay.place.ref === undefined ? refItems : listItems)(overlay.place, overlay.target)}
          at={overlay.at}
          onClose={closeOverlay}
        />
      )}
      {overlay?.kind === "worktree" && (
        <WorktreePopover
          name={overlay.name}
          worktree={overlay.worktree}
          at={overlay.at}
          onOpen={() => act(overlay.place, { kind: "openWorktree", path: overlay.worktree.path })}
          onClose={closeOverlay}
        />
      )}
      {overlay?.kind === "dialog" && (
        // A new action starts a new dialog, also when it replaces the one that is open.
        <RefDialog
          key={JSON.stringify(overlay.action)}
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
          onSettings={() => openSettings(null)}
          onStash={() => {
            closeOverlay();
            openStash();
          }}
          onStopped={openConflicts}
          onCreateBranch={createBranchAtHead}
          onMerged={(commit) => {
            setMerged(commit);
            // It is the newest commit there is.
            graphElement.current?.scrollTo({ top: 0 });
          }}
          onOffer={offer}
          onClose={closeOverlay}
        />
      )}
      {refreshState.toasts.length > 0 && (
        <Toasts
          toasts={refreshState.toasts}
          above={
            settingsAt !== null
              ? 0
              : conflictsAt === null
                ? footer
                : inProgress(state.operation)
                  ? CONFLICT_ACTIONS_PX
                  : 0
          }
          onDismiss={(toast) => refresh.dismiss(repo.key, toast)}
        />
      )}
    </>
  );
}
