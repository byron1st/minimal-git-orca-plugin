import { useMemo } from "react";
import type { Edge } from "../../graph/layout";
import type { Commit } from "../../protocol";
import type { Graph } from "../state/repository";
import { LANE_COLORS, laneX, ROW_HEIGHT } from "./geometry";

type Props = {
  graph: Graph;
  /** The commit that HEAD points to. */
  head: string | null;
  /** The first row shows the uncommitted changes, so the commits start one row further down. */
  uncommitted: boolean;
  /** The rows to draw: `start` up to but not including `end`. */
  start: number;
  end: number;
  width: number;
};

/** The lines and dots of the visible rows, in one SVG that starts at the row `start`. */
export default function GraphLines({ graph, head, uncommitted, start, end, width }: Props) {
  const { commits, layout } = graph;
  const firstCommitRow = uncommitted ? 1 : 0;
  const lines = useMemo(() => {
    const open = [...layout.open.values()].flat();
    // A line without its parent runs on below the last commit.
    return [...layout.edges, ...open.map((edge) => ({ ...edge, to: commits.length, toLane: edge.lane }))];
  }, [layout, commits]);
  const headRow = useMemo(() => commits.findIndex(({ hash }) => hash === head), [commits, head]);
  const headLane = headRow === -1 ? 0 : layout.lanes[headRow];
  // Dashes on top of another line would say that the changes belong to that line.
  const isFreeAboveHead = useMemo(
    () =>
      headRow !== -1 &&
      !lines.some(({ from, lane }) => lane === headLane && from < headRow) &&
      !layout.lanes.slice(0, headRow).includes(headLane),
    [lines, layout, headRow, headLane],
  );

  /** The middle of a row. */
  const y = (row: number) => (row - start + 0.5) * ROW_HEIGHT;
  const isVisible = (from: number, to: number) => from < end && to >= start;

  const linePath = ({ from, to, fromLane, lane, toLane }: Edge) => {
    const top = y(from + firstCommitRow);
    const bottom = y(to + firstCommitRow);
    const leave = fromLane === lane ? "" : curve(laneX(fromLane), laneX(lane), top);
    const arrive =
      lane === toLane
        ? `V${bottom}`
        : `V${bottom - ROW_HEIGHT}${curve(laneX(lane), laneX(toLane), bottom - ROW_HEIGHT)}`;
    return `M${laneX(fromLane)} ${top}${leave}${arrive}`;
  };

  const visibleCommits: { commit: Commit; row: number; index: number }[] = [];
  for (let row = Math.max(start, firstCommitRow); row < end; row++) {
    const index = row - firstCommitRow;
    visibleCommits.push({ commit: commits[index], row, index });
  }

  return (
    <svg className="graph-lines" aria-hidden="true" width={width} height={(end - start) * ROW_HEIGHT}>
      {uncommitted && isFreeAboveHead && isVisible(0, headRow + 1) && (
        <path
          className="graph-line graph-line-uncommitted"
          stroke={color(headLane)}
          d={`M${laneX(headLane)} ${y(0)}V${y(headRow + 1)}`}
        />
      )}
      {lines
        .filter(({ from, to }) => isVisible(from + firstCommitRow, to + firstCommitRow))
        .map((edge) => (
          <path
            key={`${edge.from} ${edge.lane} ${edge.toLane}`}
            className="graph-line"
            stroke={color(edge.lane)}
            d={linePath(edge)}
          />
        ))}
      {uncommitted && start === 0 && (
        <circle
          className="graph-dot-open graph-dot-uncommitted"
          stroke={color(headLane)}
          cx={laneX(headLane)}
          cy={y(0)}
          r="4.5"
        />
      )}
      {visibleCommits.map(({ commit, row, index }) => {
        const lane = layout.lanes[index];
        const place = { cx: laneX(lane), cy: y(row) };
        if (commit.hash === head) {
          return (
            <g key={commit.hash}>
              <circle className="graph-dot-open" stroke={color(lane)} {...place} r="7" />
              <circle fill={color(lane)} {...place} r="3.5" />
            </g>
          );
        }
        return commit.parents.length > 1 ? (
          <circle key={commit.hash} className="graph-dot-open" stroke={color(lane)} {...place} r="4.5" />
        ) : (
          <circle key={commit.hash} fill={color(lane)} {...place} r="4.5" />
        );
      })}
    </svg>
  );
}

/** Changes lanes between a row whose middle is at `y` and the next one. */
function curve(fromX: number, toX: number, y: number): string {
  return `C${fromX} ${y + 26} ${toX} ${y + 18} ${toX} ${y + ROW_HEIGHT}`;
}

function color(lane: number): string {
  return `var(--mg-lane-${lane % LANE_COLORS})`;
}
