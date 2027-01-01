import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
  type RefObject,
} from "react";
import { MAX_PAGE_COMMITS, type RepoState, type SearchPart } from "../../protocol";
import { countFiles } from "../state/files";
import type { Label } from "../state/labels";
import { titleOfOperation } from "../state/operation";
import type { Graph } from "../state/repository";
import CommitRow from "./CommitRow";
import { gutterWidth, ROW_HEIGHT } from "./geometry";
import GraphLines from "./GraphLines";
import Icon from "./Icon";
import { useNow, useSize } from "./hooks";
import { isMenuKey, type Point } from "./floating";

/** Rows drawn above and below the visible ones. */
const OVERSCAN_ROWS = 10;
/** The next page is read when this many rows or fewer are left. */
const PREFETCH_ROWS = 100;
const ROW_PADDING_RIGHT = 12;

type Props = {
  graph: Graph;
  state: RepoState;
  labels: Map<string, Label[]>;
  selected: string | null;
  /** The commit that a menu or a dialog is about. */
  marked: string | null;
  /** Marked in the subjects. */
  query: string;
  /** The rows that stay clear while the others fade; null when nothing is searched. */
  matches: SearchPart["matches"] | null;
  /** Each new object scrolls once to `targetHash`, as soon as there is one and its page has been read. */
  target: object | null;
  targetHash: string | null;
  /** The last read failed. The next page is asked for again when this ends. */
  paused: boolean;
  scroller: RefObject<HTMLElement | null>;
  onLoadMore(limit?: number): void;
  onSelect(hash: string): void;
  /** Opens the menu of a commit, or of one of its labels. */
  onMenu(at: Point, hash: string, label: Label | null): void;
  onWorktree(at: Point, hash: string, label: Label): void;
  /** For the button of the uncommitted changes. An operation in progress has none. */
  onStash(): void;
  /** Opens the list of the uncommitted changes. */
  onChanges(): void;
  /** The button that does so. */
  changesButton: Ref<HTMLButtonElement>;
};

/** What the row above the commits stands for: the operation in progress, or any changes. */
function Uncommitted({ state: { operation, changedFiles } }: { state: RepoState }) {
  // `git am` and bisect are named, but their files are like any others.
  if (!operation || operation.kind === "am" || operation.kind === "bisect") {
    return (
      <span className="ellipsis">
        Uncommitted<span className="wide-only"> changes</span> ({changedFiles})
      </span>
    );
  }
  return (
    <span className="ellipsis">
      {titleOfOperation(operation)}
      {changedFiles > 0 && ` (${countFiles(changedFiles)})`}
    </span>
  );
}

export default function GraphView(props: Props) {
  const { graph, state, labels, selected, marked, query, matches, target, targetHash, paused } = props;
  const { scroller, onLoadMore, onSelect, onMenu, onWorktree, onStash, onChanges, changesButton } = props;
  /** The last `target` that was scrolled to. */
  const reached = useRef<object>(null);
  const size = useSize(scroller);
  const [firstVisible, setFirstVisible] = useState(0);
  const now = useNow();

  const { commits, layout, done } = graph;
  const uncommitted = state.changedFiles > 0;
  const firstCommitRow = uncommitted ? 1 : 0;
  const rows = commits.length + firstCommitRow;
  const start = Math.min(Math.max(0, firstVisible - OVERSCAN_ROWS), rows);
  const end = Math.min(rows, firstVisible + Math.ceil(size.height / ROW_HEIGHT) + 1 + OVERSCAN_ROWS);

  const indexes = useMemo(() => new Map(commits.map(({ hash }, index) => [hash, index])), [commits]);
  const targetIndex = targetHash === null ? undefined : indexes.get(targetHash);
  // After the first render of the row, when the details below may have made the graph smaller.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !target || targetIndex === undefined || reached.current === target) return;
    reached.current = target;
    const top = (targetIndex + firstCommitRow) * ROW_HEIGHT;
    const { scrollTop, clientHeight } = element;
    if (top >= scrollTop && top + ROW_HEIGHT <= scrollTop + clientHeight) return;
    element.scrollTo({ top: top - (clientHeight - ROW_HEIGHT) / 2 });
  }, [scroller, target, targetIndex, firstCommitRow]);

  const canLoad = !done && !paused;
  const nearEnd = end + PREFETCH_ROWS >= rows;
  useEffect(() => {
    if (!canLoad) return;
    const isLooking = targetHash !== null && targetIndex === undefined && reached.current !== target;
    if (isLooking) onLoadMore(MAX_PAGE_COMMITS);
    else if (nearEnd) onLoadMore();
    // `graph` is here because one more page can leave the end just as near.
  }, [canLoad, nearEnd, target, targetHash, targetIndex, graph, onLoadMore]);

  const matching = useMemo(() => matches && new Set(matches), [matches]);
  const gutter = gutterWidth(layout.laneEnds.length);
  const head = state.head.kind === "unborn" ? null : state.head.commit;

  function openMenu(event: MouseEvent, hash: string, label: Label | null): void {
    event.preventDefault();
    // The label is inside the row, which has a menu too.
    event.stopPropagation();
    onMenu({ x: event.clientX, y: event.clientY }, hash, label);
  }

  function onRowKeyDown(event: KeyboardEvent, hash: string): void {
    if (!isMenuKey(event)) return;
    event.preventDefault();
    const { left, bottom } = event.currentTarget.getBoundingClientRect();
    onMenu({ x: left + gutter, y: bottom }, hash, null);
  }

  const items = [];
  for (let row = start; row < end; row++) {
    const commit = commits[row - firstCommitRow];
    const isSelected = commit !== undefined && commit.hash === selected;
    const isFaded = matching !== null && !(commit && matching.has(commit.hash));
    items.push(
      <li
        key={commit?.hash ?? "uncommitted"}
        className={`row${isSelected || (commit && commit.hash === marked) ? " row-selected" : ""}${isFaded ? " row-faded" : ""}`}
        aria-posinset={row + 1}
        aria-setsize={done ? rows : -1}
      >
        {commit ? (
          <button
            type="button"
            className="row-content"
            style={{ paddingLeft: gutter }}
            aria-current={isSelected || undefined}
            aria-keyshortcuts="Shift+F10"
            onClick={() => onSelect(commit.hash)}
            onContextMenu={(event) => openMenu(event, commit.hash, null)}
            onKeyDown={(event) => onRowKeyDown(event, commit.hash)}
          >
            <CommitRow
              commit={commit}
              labels={labels.get(commit.hash) ?? []}
              query={query}
              current={commit.hash === head}
              width={size.width - gutter - ROW_PADDING_RIGHT}
              now={now}
              onLabelMenu={(event, label) => openMenu(event, commit.hash, label)}
              onWorktree={(event, label) => {
                // The click is not for the row.
                event.stopPropagation();
                const { left, bottom } = event.currentTarget.getBoundingClientRect();
                onWorktree({ x: left, y: bottom + 4 }, commit.hash, label);
              }}
            />
          </button>
        ) : (
          <div className="row-content row-uncommitted">
            <button
              ref={changesButton}
              type="button"
              className="uncommitted-open"
              style={{ paddingLeft: gutter }}
              title="See the changed files"
              onClick={onChanges}
            >
              <Uncommitted state={state} />
              <Icon name="chevronRight" size={14} />
            </button>
            {!state.operation && (
              <button type="button" className="button button-outline" onClick={onStash}>
                Stash…
              </button>
            )}
          </div>
        )}
      </li>,
    );
  }

  return (
    <main
      ref={scroller}
      className="graph"
      aria-label="Commit graph"
      tabIndex={0}
      onScroll={(event) => setFirstVisible(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <div className="graph-rows" style={{ height: rows * ROW_HEIGHT }}>
        <div className="graph-window" style={{ top: start * ROW_HEIGHT }}>
          <GraphLines graph={graph} head={head} uncommitted={uncommitted} start={start} end={end} width={gutter} />
          <ol>{items}</ol>
        </div>
      </div>
    </main>
  );
}
