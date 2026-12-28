export const ROW_HEIGHT = 44;
/** `--mg-lane-0` to `--mg-lane-4` in tokens.css. */
export const LANE_COLORS = 5;

const FIRST_LANE_X = 14;
const LANE_GAP = 14;
const MIN_GUTTER = 66;
/** All lanes from here on share one place, so that a busy graph leaves room for the text in a 280px sidebar. */
const MAX_LANES = 10;

/** The middle of a lane. */
export function laneX(lane: number): number {
  return FIRST_LANE_X + LANE_GAP * Math.min(lane, MAX_LANES - 1);
}

/** The width of the graph, where the text of the rows starts. */
export function gutterWidth(lanes: number): number {
  return Math.max(MIN_GUTTER, laneX(lanes - 1) + 10);
}
