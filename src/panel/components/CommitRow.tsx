import type { MouseEvent } from "react";
import type { Commit } from "../../protocol";
import { fittingLabels, type Label } from "../state/labels";
import Age from "./Age";
import Marked from "./Marked";
import RefLabel from "./RefLabel";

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
  return (
    <>
      <span className="row-line">
        <span className={current ? "row-subject row-subject-current ellipsis" : "row-subject ellipsis"}>
          <Marked text={commit.subject} query={query} />
        </span>
        <Age className="row-time" at={commit.committedAt} now={now} />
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
