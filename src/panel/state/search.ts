import { useEffect, useMemo, useState } from "react";
import { MAX_SEARCH_COMMITS, type AppError, type RepoState, type SearchPart } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "./ask";

/** Wait for this pause in typing before Git starts. */
const TYPING_PAUSE_MS = 200;
/** Wait this long before searching again a graph that is not the one on screen. */
const OUTDATED_PAUSE_MS = 3_000;

export type SearchResult = {
  query: string;
  /** In the order of the graph. Grows while older commits are searched. */
  matches: SearchPart["matches"];
  scanned: number;
  /** null until the first part has counted them. */
  total: number | null;
  done: boolean;
  /** Why the search stopped before the end. */
  error: AppError | null;
};

/**
 * Searches the whole graph, part by part, and starts again when the graph or a matching ref changes. Returns null
 * without a query and until the first part has arrived.
 */
export function useSearch(
  host: PanelHost,
  { workspaceId, state, query, onOutdated }: SearchTarget,
): { result: SearchResult | null; retry(): void } {
  const [latest, setLatest] = useState<SearchResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { tips } = state;
  // As text, because an equal list must not start the search again.
  const include = useMemo(() => commitsOfRefs(state, query).join(" "), [state, query]);

  useEffect(() => {
    if (query === "") return;
    let isCurrent = true;
    const run = async () => {
      const start: SearchResult = { query, matches: [], scanned: 0, total: null, done: false, error: null };
      let result = start;
      while (!result.done) {
        const part = await ask(
          host.request("graph.search", {
            workspaceId,
            query,
            include: include.split(" ").filter(Boolean),
            skip: result.scanned,
            limit: MAX_SEARCH_COMMITS,
          }),
        );
        if (!isCurrent) return;
        if (!part.ok) return setLatest({ ...result, error: part.error });
        const { matches, scanned, total, done } = part.value;
        if (part.value.tips !== tips) {
          // This part is of another graph. Once that one is on screen, this search ends and a new one starts. The
          // repository can also change back before that, so go on trying.
          onOutdated();
          await new Promise((resolve) => setTimeout(resolve, OUTDATED_PAUSE_MS));
          if (!isCurrent) return;
          result = start;
          continue;
        }
        result = {
          ...result,
          matches: [...result.matches, ...matches],
          scanned: result.scanned + scanned,
          total: total ?? result.total,
          done,
        };
        setLatest(result);
      }
    };
    const timer = setTimeout(() => void run(), TYPING_PAUSE_MS);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [host, workspaceId, query, include, tips, onOutdated, attempt]);

  return {
    result: query !== "" && latest?.query === query ? latest : null,
    retry: () => setAttempt(attempt + 1),
  };
}

type SearchTarget = {
  workspaceId: string;
  state: RepoState;
  query: string;
  /** The repository has changed since `state` was read. */
  onOutdated(): void;
};

/** The commits with a branch or a tag whose name has `query` in it. */
function commitsOfRefs({ branches, remoteBranches, tags }: RepoState, query: string): string[] {
  if (query === "") return [];
  const text = query.toLowerCase();
  const refs = [
    ...branches,
    ...remoteBranches.map(({ remote, branch, commit }) => ({ name: `${remote}/${branch}`, commit })),
    ...tags,
  ];
  const commits = refs.flatMap(({ name, commit }) => (commit && name.toLowerCase().includes(text) ? commit : []));
  return [...new Set(commits)].sort();
}
