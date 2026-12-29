import type { LostCommits } from "../../protocol";

type Commit = LostCommits["commits"][number];

type Props<T> = {
  title: string;
  list: Omit<LostCommits, "commits"> & { commits: T[] };
  /** What is at the end of a row; the author when it is missing. */
  noteOf?(commit: T): string;
  /** The word before the number of those that are left out. */
  more?: "and" | "And";
};

/** The commits that an action would lose, add or move. */
export default function CommitList<T extends Commit>({
  title,
  list: { commits, total, isPartial },
  noteOf = ({ author }) => author,
  more = "and",
}: Props<T>) {
  return (
    <div className="commit-list">
      <h3 className="ellipsis">{title}</h3>
      {/* It can scroll, so the keyboard has to reach it. */}
      <ul tabIndex={0} aria-label={title}>
        {commits.map((commit) => (
          <li key={commit.hash}>
            <span className="mono">{commit.hash.slice(0, 7)}</span>
            <span className="commit-list-subject ellipsis" title={commit.subject}>
              {commit.subject}
            </span>
            {noteOf(commit) && <span className="muted ellipsis">{noteOf(commit)}</span>}
          </li>
        ))}
        {total > commits.length && (
          <li className="muted">
            {more} {(total - commits.length).toLocaleString("en-US")} more
          </li>
        )}
        {isPartial && <li className="muted">This clone has only a part of the history, so this list can be wrong.</li>}
      </ul>
    </div>
  );
}

/** Such as `2 commits` or `about 1 commit`. */
export function countCommits({ total, isPartial }: Pick<LostCommits, "total" | "isPartial">): string {
  const count = total === 1 ? "1 commit" : `${total.toLocaleString("en-US")} commits`;
  return isPartial ? `about ${count}` : count;
}
