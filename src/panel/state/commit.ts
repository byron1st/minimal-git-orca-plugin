import { useEffect, useState } from "react";
import type { CommitDetails, Result } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "./ask";

/** Reads what the graph does not know about a commit. null while the answer is on its way. */
export function useCommit(
  host: PanelHost,
  workspaceId: string,
  hash: string,
): { result: Result<CommitDetails> | null; retry(): void } {
  const [latest, setLatest] = useState<{ hash: string; result: Result<CommitDetails> } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let isCurrent = true;
    void ask(host.request("commit.details", { workspaceId, hash })).then((result) => {
      if (isCurrent) setLatest({ hash, result });
    });
    return () => {
      isCurrent = false;
    };
  }, [host, workspaceId, hash, attempt]);

  return {
    result: latest?.hash === hash ? latest.result : null,
    retry() {
      setLatest(null);
      setAttempt(attempt + 1);
    },
  };
}
