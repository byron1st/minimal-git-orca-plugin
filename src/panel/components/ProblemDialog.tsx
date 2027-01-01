import type { Problem, ProblemStep } from "../state/dialogWork";
import Dialog from "./Dialog";
import FileList from "./FileList";
import Icon from "./Icon";

const NEXT: Record<ProblemStep, { text: string; closeLabel: "Cancel" | "Close" }> = {
  review: { text: "Review again", closeLabel: "Cancel" },
  refresh: { text: "Refresh", closeLabel: "Close" },
  push: { text: "Push again", closeLabel: "Close" },
  "open workspace": { text: "Open workspace", closeLabel: "Cancel" },
  "review force push": { text: "Review force push…", closeLabel: "Cancel" },
  stash: { text: "Stash changes…", closeLabel: "Cancel" },
  merge: { text: "Merge…", closeLabel: "Cancel" },
  rebase: { text: "Rebase…", closeLabel: "Cancel" },
  resolve: { text: "Resolve", closeLabel: "Close" },
  settings: { text: "Open settings", closeLabel: "Cancel" },
  "open file": { text: "Open file", closeLabel: "Cancel" },
};

type Props = {
  problem: Problem;
  /** While something is read for the next step. */
  busy?: boolean;
  /** For a problem with a `next`. */
  onNext?(next: ProblemStep): void;
  onClose(): void;
};

/** Says what went wrong, and offers what the user can do about it. */
export default function ProblemDialog({ problem, busy = false, onNext, onClose }: Props) {
  const { title, text, detail, files, filesTruncated, filesLabel = "Files in the way", path, next, also } = problem;
  return (
    <Dialog
      key={title}
      title={title}
      closeLabel={next ? NEXT[next].closeLabel : "Close"}
      onClose={onClose}
      buttons={
        (next || also) && (
          <>
            {also && (
              <button
                type="button"
                className="button button-outline"
                aria-disabled={busy}
                onClick={() => !busy && onNext?.(also)}
              >
                {NEXT[also].text}
              </button>
            )}
            {next && (
              <button
                type="button"
                className={`button ${next === "review force push" || next === "stash" || next === "merge" ? "button-outline" : "button-primary"}`}
                aria-disabled={busy}
                onClick={() => !busy && onNext?.(next)}
              >
                {next === "open workspace" && <Icon name="folder" size={14} />}
                {next === "stash" && <Icon name="stash" size={14} />}
                {next === "settings" && <Icon name="settings" size={14} />}
                {busy ? (next === "open workspace" ? "Opening…" : "Reading…") : NEXT[next].text}
              </button>
            )}
          </>
        )
      }
    >
      <p>{text}</p>
      {path !== undefined && <p className="dialog-path mono">{path}</p>}
      {files && <FileList files={files} truncated={filesTruncated} label={filesLabel} />}
      {detail && (
        <details className="git-output" open={next !== "review"}>
          <summary>Git output</summary>
          <pre>{detail}</pre>
        </details>
      )}
    </Dialog>
  );
}
