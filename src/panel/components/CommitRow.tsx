import type { MouseEvent, ReactNode } from "react";
import type { Commit } from "../../protocol";
import { fittingLabels, type Label } from "../state/labels";
import RefLabel from "./RefLabel";
import { age } from "./time";

type Props = {
  commit: Commit;
  labels: Label[];
  /** Marked in the subject; empty when nothing is searched. */
  query: string;
  /** HEAD of this worktree points here. */
  current: boolean;
  /** Pixels for the labels and the author. */
  width: number;
  /** Unix seconds. */
  now: number;
  onLabelMenu(event: MouseEvent, label: Label): void;
  /** For the label of another worktree. */
  onWorktree(event: MouseEvent, label: Label): void;
};

export default function CommitRow({ commit, labels, query, current, width, now, onLabelMenu, onWorktree }: Props) {
  const shown = fittingLabels(labels, width);
  const hidden = labels.slice(shown.length);
  const committed = new Date(commit.committedAt * 1000);
  return (
    <>
      <span className="row-line">
        <span className={current ? "row-subject row-subject-current ellipsis" : "row-subject ellipsis"}>
          {markMatches(commit.subject, query)}
        </span>
        <time className="row-time" dateTime={committed.toISOString()} title={committed.toLocaleString("en-GB")}>
          {age(commit.committedAt, now)}
        </time>
      </span>
      <span className="row-details">
        {shown.map((label, index) => (
          // Two detached worktrees can have the same name.
          <RefLabel
            key={index}
            label={label}
            onClick={label.path === undefined ? undefined : (event) => onWorktree(event, label)}
            onContextMenu={(event) => onLabelMenu(event, label)}
          />
        ))}
        {hidden.length > 0 && (
          <span className="label label-more" title={hidden.map(({ name }) => name).join("\n")}>
            +{hidden.length}
          </span>
        )}
        <span className="row-author ellipsis">{commit.author}</span>
      </span>
    </>
  );
}

function markMatches(text: string, query: string): ReactNode {
  if (query === "") return text;
  // Not `indexOf` on lower-case copies: some characters change their length in lower case.
  const pattern = new RegExp(`(${query.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")})`, "giu");
  // With a group in the pattern, `split` also returns what it splits at, in every second place.
  return text.split(pattern).map((part, index) => (index % 2 === 1 ? <mark key={index}>{part}</mark> : part));
}
