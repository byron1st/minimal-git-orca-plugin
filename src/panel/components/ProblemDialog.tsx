import type { Problem } from "../state/dialogWork";
import Dialog from "./Dialog";

const NEXT: Record<NonNullable<Problem["next"]>, { text: string; closeLabel: "Cancel" | "Close" }> = {
  review: { text: "Review again", closeLabel: "Cancel" },
  refresh: { text: "Refresh", closeLabel: "Close" },
  push: { text: "Push again", closeLabel: "Close" },
  "review force push": { text: "Review force push…", closeLabel: "Cancel" },
};

type Props = {
  problem: Problem;
  /** While something is read for the next step. */
  busy: boolean;
  onNext(next: NonNullable<Problem["next"]>): void;
  onClose(): void;
};

/** Says what went wrong, and offers what the user can do about it. */
export default function ProblemDialog({ problem: { title, text, detail, next }, busy, onNext, onClose }: Props) {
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
            onClick={() => !busy && onNext(next)}
          >
            {busy ? "Reading…" : NEXT[next].text}
          </button>
        )
      }
    >
      <p>{text}</p>
      {detail && (
        <details className="git-output" open={next !== "review"}>
          <summary>Git output</summary>
          <pre>{detail}</pre>
        </details>
      )}
    </Dialog>
  );
}
