import type { Problem } from "../state/dialogWork";
import Dialog from "./Dialog";
import FilePath from "./FilePath";
import Icon from "./Icon";

const NEXT: Record<NonNullable<Problem["next"]>, { text: string; closeLabel: "Cancel" | "Close" }> = {
  review: { text: "Review again", closeLabel: "Cancel" },
  refresh: { text: "Refresh", closeLabel: "Close" },
  push: { text: "Push again", closeLabel: "Close" },
  "open workspace": { text: "Open workspace", closeLabel: "Cancel" },
  "review force push": { text: "Review force push…", closeLabel: "Cancel" },
};

type Props = {
  problem: Problem;
  /** While something is read for the next step. */
  busy?: boolean;
  /** For a problem with a `next`. */
  onNext?(next: NonNullable<Problem["next"]>): void;
  onClose(): void;
};

/** Says what went wrong, and offers what the user can do about it. */
export default function ProblemDialog({ problem, busy = false, onNext, onClose }: Props) {
  const { title, text, detail, files, filesTruncated, path, next } = problem;
  return (
    <Dialog
      key={title}
      title={title}
      closeLabel={next ? NEXT[next].closeLabel : "Close"}
      onClose={onClose}
      buttons={
        next && (
          <button
            type="button"
            className={`button ${next === "review force push" ? "button-outline" : "button-primary"}`}
            aria-disabled={busy}
            onClick={() => !busy && onNext?.(next)}
          >
            {next === "open workspace" && <Icon name="folder" size={14} />}
            {busy ? (next === "open workspace" ? "Opening…" : "Reading…") : NEXT[next].text}
          </button>
        )
      }
    >
      <p>{text}</p>
      {path !== undefined && <p className="dialog-path mono">{path}</p>}
      {files && (
        // It can scroll, so the keyboard has to reach it.
        <ul className="file-list" tabIndex={0} aria-label="Files in the way">
          {files.map((file) => (
            <li key={file}>
              <FilePath path={file} />
            </li>
          ))}
          {filesTruncated && <li className="muted">There are more.</li>}
        </ul>
      )}
      {detail && (
        <details className="git-output" open={next !== "review"}>
          <summary>Git output</summary>
          <pre>{detail}</pre>
        </details>
      )}
    </Dialog>
  );
}
