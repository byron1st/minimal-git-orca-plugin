import type { LostCommits } from "../../protocol";

/** The commits that an action would lose. */
export default function CommitList({
  title,
  list: { commits, total, isPartial },
}: {
  title: string;
  list: LostCommits;
}) {
  return (
    <div className="commit-list">
      <h3 className="ellipsis">{title}</h3>
      {/* It can scroll, so the keyboard has to reach it. */}
      <ul tabIndex={0} aria-label={title}>
        {commits.map(({ hash, subject, author }) => (
          <li key={hash}>
            <span className="mono">{hash.slice(0, 7)}</span>
            <span className="commit-list-subject ellipsis" title={subject}>
              {subject}
            </span>
            <span className="muted ellipsis">{author}</span>
          </li>
        ))}
        {total > commits.length && (
          <li className="muted">and {(total - commits.length).toLocaleString("en-US")} more</li>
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

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
