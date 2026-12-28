import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RepoState } from "../../protocol";
import type { ViewSettings } from "../host/types";
import { labelsByCommit } from "../state/labels";
import type { Graph } from "../state/repository";
import CommitRow from "./CommitRow";
import { gutterWidth, ROW_HEIGHT } from "./geometry";
import GraphLines from "./GraphLines";

/** Rows drawn above and below the visible ones. */
const OVERSCAN_ROWS = 10;
/** The next page is read when this many rows or fewer are left. */
const PREFETCH_ROWS = 100;
const ROW_PADDING_RIGHT = 12;

type Props = {
  graph: Graph;
  state: RepoState;
  settings: ViewSettings;
  /** The last read failed. The next page is asked for again when this ends. */
  stale: boolean;
  onNearEnd(): void;
};

export default function GraphView({ graph, state, settings, stale, onNearEnd }: Props) {
  const scroller = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [firstVisible, setFirstVisible] = useState(0);
  const now = useNow();

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { commits, layout, done } = graph;
  const uncommitted = state.changedFiles > 0;
  const firstCommitRow = uncommitted ? 1 : 0;
  const rows = commits.length + firstCommitRow;
  const start = Math.min(Math.max(0, firstVisible - OVERSCAN_ROWS), rows);
  const end = Math.min(rows, firstVisible + Math.ceil(size.height / ROW_HEIGHT) + 1 + OVERSCAN_ROWS);

  const nearEnd = !done && !stale && end + PREFETCH_ROWS >= rows;
  useEffect(() => {
    if (nearEnd) onNearEnd();
    // `graph` is here because one more page can leave the end just as near.
  }, [nearEnd, graph, onNearEnd]);

  const labels = useMemo(() => labelsByCommit(state, settings), [state, settings]);
  const gutter = gutterWidth(layout.laneEnds.length);
  const head = state.head.kind === "unborn" ? null : state.head.commit;

  const items = [];
  for (let row = start; row < end; row++) {
    const commit = commits[row - firstCommitRow];
    items.push(
      <li
        key={commit?.hash ?? "uncommitted"}
        className="row"
        style={{ paddingLeft: gutter }}
        aria-posinset={row + 1}
        aria-setsize={done ? rows : -1}
      >
        {commit ? (
          <CommitRow
            commit={commit}
            labels={labels.get(commit.hash) ?? []}
            current={commit.hash === head}
            width={size.width - gutter - ROW_PADDING_RIGHT}
            now={now}
          />
        ) : (
          <span className="row-uncommitted ellipsis">Uncommitted changes ({state.changedFiles})</span>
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

/** The time in Unix seconds, moving on once a minute. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now / 1000;
}
