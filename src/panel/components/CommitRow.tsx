import type { Commit } from "../../protocol";
import { fittingLabels, type Label } from "../state/labels";
import RefLabel from "./RefLabel";
import { age } from "./time";

type Props = {
  commit: Commit;
  labels: Label[];
  /** HEAD of this worktree points here. */
  current: boolean;
  /** Pixels for the labels and the author. */
  width: number;
  /** Unix seconds. */
  now: number;
};

export default function CommitRow({ commit, labels, current, width, now }: Props) {
  const shown = fittingLabels(labels, width);
  const hidden = labels.slice(shown.length);
  const committed = new Date(commit.committedAt * 1000);
  return (
    <>
      <span className="row-line">
        <span className={current ? "row-subject row-subject-current ellipsis" : "row-subject ellipsis"}>
          {commit.subject}
        </span>
        <time className="row-time" dateTime={committed.toISOString()} title={committed.toLocaleString("en-GB")}>
          {age(commit.committedAt, now)}
        </time>
      </span>
      <span className="row-details">
        {shown.map((label, index) => (
          // Two detached worktrees can have the same name.
          <RefLabel key={index} label={label} />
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
