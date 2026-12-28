import { expect, test } from "vitest";
import { layout, type GraphNode } from "./layout";

/** "c: a b" is commit c with the parents a and b. */
function graph(...lines: string[]): GraphNode[] {
  return lines.map((line) => {
    const [hash, parents] = line.split(":");
    return { hash, parents: parents.split(" ").filter(Boolean) };
  });
}

/** The history of the approved design. */
const ORDERS = graph("a:b", "b:d", "c:e f", "f:g", "d:e", "e:h", "g:h", "h:j", "i:k", "j:k", "k:l", "l:m", "m:");

test("a line of commits stays in one lane", () => {
  const { lanes, edges, open } = layout(graph("c:b", "b:a", "a:"));
  expect(lanes).toEqual([0, 0, 0]);
  expect(edges).toEqual([
    { from: 0, to: 1, fromLane: 0, lane: 0, toLane: 0 },
    { from: 1, to: 2, fromLane: 0, lane: 0, toLane: 0 },
  ]);
  expect(open.size).toBe(0);
});

test("places branches and a merge like the design", () => {
  const { lanes, edges } = layout(ORDERS);
  //                    a  b  c  f  d  e  g  h  i  j  k  l  m
  expect(lanes).toEqual([0, 0, 1, 2, 0, 1, 2, 1, 3, 1, 1, 1, 1]);
  // The merged branch leaves in the first gap, the others come back in the last one.
  expect(edges).toContainEqual({ from: 2, to: 3, fromLane: 1, lane: 2, toLane: 2 });
  expect(edges).toContainEqual({ from: 4, to: 5, fromLane: 0, lane: 0, toLane: 1 });
  expect(edges).toContainEqual({ from: 8, to: 10, fromLane: 3, lane: 3, toLane: 1 });
});

test("a merge joins the line that already runs to its second parent", () => {
  const { lanes, edges, laneEnds } = layout(graph("x:a", "m:b a", "b:a", "a:"));
  // The merge makes the right line the main one, so the left one ends there.
  expect(lanes).toEqual([0, 1, 1, 1]);
  expect(edges).toContainEqual({ from: 1, to: 2, fromLane: 1, lane: 0, toLane: 0 });
  expect(edges).toContainEqual({ from: 0, to: 3, fromLane: 0, lane: 0, toLane: 1 });
  expect(laneEnds).toHaveLength(2);
});

test("an octopus merge opens one lane for every further parent", () => {
  const { lanes } = layout(graph("m:a b c", "a:", "b:", "c:"));
  expect(lanes).toEqual([0, 0, 1, 2]);
});

test("unrelated roots get their own lanes, and a lane is used again after a rest", () => {
  const roots = graph("a:", "b:", "c:", "d:", "e:", "f:");
  expect(layout(roots).lanes).toEqual([0, 1, 2, 3, 0, 1]);
});

test("laying out page by page gives the same result as at once, and leaves the earlier layout alone", () => {
  const commits = randomHistory(500);
  const whole = layout(commits);
  for (const size of [1, 7, 300]) {
    let paged = layout([]);
    for (let start = 0; start < commits.length; start += size) {
      const before = structuredClone(paged);
      const next = layout(commits.slice(start, start + size), paged);
      expect(paged).toEqual(before);
      expect(next.lanes.slice(0, before.lanes.length)).toEqual(before.lanes);
      paged = next;
    }
    expect(paged).toEqual(whole);
  }
});

test("no two commits or lines share a place", () => {
  const { lanes, edges } = layout(randomHistory(500));
  for (const { from, to, lane, fromLane, toLane } of edges) {
    expect(lanes[from]).toBe(fromLane);
    // A line that joins another one ends in that lane, not at a commit.
    if (lanes[to] !== toLane) expect([to, lane]).toEqual([from + 1, toLane]);
    // Only the ends of a line touch commits.
    if (to > from + 1) expect(lanes.slice(from + 1, to)).not.toContain(lane);
  }
});

test.each([
  ["criss-cross merges", graph("x:m n", "m:a b", "n:b a", "a:r", "b:r", "r:")],
  ["a merge of a commit and its own parent", graph("m:a b", "a:b", "b:")],
  ["several merges of one commit", graph("m:a c", "n:b c", "o:d c", "a:c", "b:c", "d:c", "c:")],
  ["a merge just above a commit that moves to a busier line", graph("x:a", "y:a z", "m:b a", "a:", "b:", "z:")],
  ["random histories", randomHistory(2_000)],
])("every line ends at its parent or on a line that goes on: %s", (_, commits) => {
  const { lanes, edges, open } = layout(commits);
  const loose = edges.filter(({ to, toLane }) => {
    if (lanes[to] === toLane) return false;
    const goesOn = edges.some((other) => other.lane === toLane && other.from < to && other.to > to);
    return !goesOn && ![...open.values()].flat().some((other) => other.lane === toLane && other.from < to);
  });
  expect(loose).toEqual([]);
});

test("a line to a commit that never comes stays open and keeps its lane to itself", () => {
  const first = layout(graph("a:gone", "b:c", "c:"));
  expect(first.open.get("gone")).toEqual([{ from: 0, fromLane: 0, lane: 0 }]);
  const { lanes, open } = layout(graph("d:", "e:", "f:", "g:", "h:"), first);
  expect(lanes.slice(1)).not.toContain(0);
  expect([...open.keys()]).toEqual(["gone"]);
});

test("lays out 10,000 commits within 100 ms", () => {
  const commits = randomHistory(10_000);
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    layout(commits);
    return performance.now() - start;
  });
  const { laneEnds, edges } = layout(commits);
  console.info(
    `layout of 10,000 commits: ${times.map((time) => time.toFixed(1)).join(", ")} ms ` +
      `(${laneEnds.length} lanes, ${edges.length} edges)`,
  );
  expect(Math.min(...times)).toBeLessThan(100);
});

/** Commits with about one merge in four, always the same ones. */
function randomHistory(count: number): GraphNode[] {
  let seed = 1;
  const random = (max: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  return Array.from({ length: count }, (_, index) => {
    const parents = [index + 1 + random(3)];
    if (random(4) === 0) parents.push(parents[0] + 1 + random(40));
    return { hash: String(index), parents: parents.filter((parent) => parent < count).map(String) };
  });
}
