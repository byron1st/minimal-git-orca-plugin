/** What the layout needs to know of a commit. */
export type GraphNode = { hash: string; parents: string[] };

/**
 * A line from a commit down to one of its parents. It leaves the commit in `fromLane`, runs in `lane`, and arrives in
 * `toLane`. It changes lanes only between the first two rows or between the last two.
 */
export type Edge = { from: number; to: number; fromLane: number; lane: number; toLane: number };

/** A line whose parent is not among the commits yet. */
export type OpenEdge = Pick<Edge, "from" | "fromLane" | "lane">;

export type GraphLayout = {
  /** The lane of every commit, by row. */
  lanes: number[];
  edges: Edge[];
  /** By the hash of the missing parent. */
  open: ReadonlyMap<string, readonly OpenEdge[]>;
  /** The row where the last line of each lane ended, or `IN_USE`. Its length is the number of lanes. */
  laneEnds: number[];
  /** The number of merge commits on the line in each lane. */
  laneMerges: number[];
};

const IN_USE = Infinity;

/** A lane stays empty for this many rows after a line ended, so that two unrelated lines do not look like one. */
const REST_ROWS = 4;

export const EMPTY_LAYOUT: GraphLayout = { lanes: [], edges: [], open: new Map(), laneEnds: [], laneMerges: [] };

/**
 * Places commits, children before parents, below those of `previous`. The rows of `previous` keep their lanes, so a
 * graph that is laid out page by page looks the same as one laid out at once.
 */
export function layout(commits: readonly GraphNode[], previous: GraphLayout = EMPTY_LAYOUT): GraphLayout {
  const lanes = previous.lanes.slice();
  const edges = previous.edges.slice();
  const open = new Map(previous.open);
  const laneEnds = previous.laneEnds.slice();
  const laneMerges = previous.laneMerges.slice();

  const takeLane = (row: number): number => {
    const rested = laneEnds.findIndex((end) => row - end >= REST_ROWS);
    const lane = rested === -1 ? laneEnds.length : rested;
    laneEnds[lane] = IN_USE;
    laneMerges[lane] = 0;
    return lane;
  };

  // Branches are merged into the main line, so the line with the most merges goes on straight; else the leftmost one.
  const mainLane = (lines: readonly OpenEdge[]): number =>
    lines.map((line) => line.lane).reduce((a, b) => ((laneMerges[b] - laneMerges[a] || a - b) > 0 ? b : a));

  for (const { hash, parents } of commits) {
    const row = lanes.length;
    const arriving = open.get(hash);
    const lane = arriving ? mainLane(arriving) : takeLane(row);
    lanes.push(lane);
    if (parents.length > 1) laneMerges[lane] += 1;

    for (const edge of arriving ?? []) {
      edges.push({ ...edge, to: row, toLane: lane });
      laneEnds[edge.lane] = row;
    }
    open.delete(hash);
    laneEnds[lane] = parents.length > 0 ? IN_USE : row;

    parents.forEach((parent, index) => {
      const waiting = open.get(parent);
      if (index === 0) {
        open.set(parent, [...(waiting ?? []), { from: row, fromLane: lane, lane }]);
      } else if (waiting) {
        // Joins the line that already runs to this parent, in the lane where the parent is if it comes next.
        const joined = mainLane(waiting);
        edges.push({ from: row, to: row + 1, fromLane: lane, lane: joined, toLane: joined });
      } else {
        open.set(parent, [{ from: row, fromLane: lane, lane: takeLane(row) }]);
      }
    });
  }
  return { lanes, edges, open, laneEnds, laneMerges };
}
