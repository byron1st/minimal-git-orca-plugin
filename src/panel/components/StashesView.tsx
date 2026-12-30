import { useEffect, useState, type KeyboardEvent } from "react";
import type { AppError, RepoState, StashEntry, StashList } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "../state/ask";
import { busyNote, waitNote } from "../state/operation";
import { titleOfStash } from "../state/targets";
import Age from "./Age";
import FilePath from "./FilePath";
import { useNow } from "./hooks";
import Icon from "./Icon";
import Menu from "./Menu";
import type { Point } from "./floating";

type Props = {
  host: PanelHost;
  workspaceId: string;
  repoName: string;
  state: RepoState;
  onSave(): void;
  onApply(entry: StashEntry, drop: boolean): void;
  onBranch(entry: StashEntry): void;
  onDrop(entry: StashEntry): void;
};

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The focus comes back to these buttons after an apply. An Enter that is still held, like the end of a double click,
 * would then apply the stash again, and say that nothing was applied.
 */
function dropHeldEnter(event: KeyboardEvent): void {
  if (event.repeat && event.key === "Enter") event.preventDefault();
}

/** The fourth tab: the stashes of this repository. */
export default function StashesView({ host, workspaceId, repoName, state, onSave, onApply, onBranch, onDrop }: Props) {
  const [list, setList] = useState<StashList | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [tries, setTries] = useState(0);
  /** By hash: the numbers move when a stash is saved or deleted. */
  const [open, setOpen] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ at: Point; entry: StashEntry } | null>(null);
  const blocked = busyNote(state);
  const now = useNow();

  useEffect(() => {
    let isLate = false;
    void ask(host.request("stash.list", { workspaceId })).then((result) => {
      if (isLate) return;
      setError(result.ok ? null : result.error);
      // A list from before the failure could be wrong by now.
      setList(result.ok ? result.value : null);
    });
    return () => {
      isLate = true;
    };
  }, [host, workspaceId, state.stashCount, state.fingerprint, tries]);

  const { changedFiles, untrackedFiles } = state;
  const trackedFiles = changedFiles - untrackedFiles;
  const untracked = counted(untrackedFiles, "untracked file", "untracked files");
  const canSave = changedFiles > 0 && !blocked;
  return (
    <main className="stashes" aria-label="Stashes">
      <div className="stashes-bar">
        <span>
          {changedFiles === 0
            ? "No uncommitted changes"
            : trackedFiles === 0
              ? untracked
              : counted(trackedFiles, "uncommitted change", "uncommitted changes")}
          {changedFiles === 0 && <span className="muted">Nothing to stash</span>}
          {trackedFiles > 0 && untrackedFiles > 0 && <span className="muted">And {untracked}</span>}
        </span>
        <button
          type="button"
          className="button button-outline"
          aria-disabled={!canSave}
          onClick={() => canSave && onSave()}
        >
          <Icon name="stash" size={14} />
          Stash…
        </button>
      </div>
      {error && (
        <div className="stashes-error" role="alert">
          <p>Could not read the stashes. {error.message}</p>
          {error.detail && (
            <details className="git-output" open>
              <summary>Git output</summary>
              <pre>{error.detail}</pre>
            </details>
          )}
          <button type="button" className="button button-outline" onClick={() => setTries(tries + 1)}>
            Try again
          </button>
        </div>
      )}
      {!list && !error && (
        <p className="muted" role="status">
          Reading…
        </p>
      )}
      {list && list.entries.length === 0 && (
        <div className="notice">
          <Icon name="stash" size={22} />
          <h2>No stashes</h2>
          <p>Stash uncommitted changes to set them aside and bring them back later.</p>
        </div>
      )}
      <ul className="stash-list">
        {list?.entries.map((entry) => (
          <li key={entry.hash} className={menu?.entry.hash === entry.hash ? "row-marked" : undefined}>
            <button
              type="button"
              className="stash-row"
              aria-expanded={open === entry.hash}
              onClick={() => setOpen(open === entry.hash ? null : entry.hash)}
            >
              <Icon name={open === entry.hash ? "chevronDown" : "chevronRight"} size={14} />
              <span className="ellipsis" title={titleOfStash(entry)}>
                {titleOfStash(entry)}
              </span>
              <span className="muted">
                {entry.branch ?? "detached"} · <Age at={entry.at} now={now} /> ·{" "}
                {counted(entry.fileCount, "file", "files")}
              </span>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={`Actions for ${titleOfStash(entry)}`}
              onClick={(event) => {
                const { left, bottom } = event.currentTarget.getBoundingClientRect();
                setMenu({ at: { x: left, y: bottom + 4 }, entry });
              }}
            >
              <Icon name="more" />
            </button>
            {open === entry.hash && (
              <div className="stash-detail">
                <ul>
                  {entry.files.map((file) => (
                    <li key={file}>
                      <FilePath path={file} />
                    </li>
                  ))}
                  {entry.filesTruncated && <li className="muted">There are more.</li>}
                </ul>
                <button
                  type="button"
                  className="button button-outline"
                  aria-disabled={Boolean(blocked)}
                  onKeyDown={dropHeldEnter}
                  onClick={(event) => event.detail < 2 && !blocked && onApply(entry, false)}
                >
                  Apply
                </button>
                <button
                  type="button"
                  className="button button-outline"
                  aria-disabled={Boolean(blocked)}
                  onKeyDown={dropHeldEnter}
                  onClick={(event) => event.detail < 2 && !blocked && onApply(entry, true)}
                >
                  Apply and delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {list?.truncated && <p className="muted">Older stashes are not listed here.</p>}
      {list?.entries.length !== 0 && <p className="muted">Every worktree of {repoName} shares these stashes.</p>}
      {menu && (
        <Menu
          title={titleOfStash(menu.entry)}
          showTitle={false}
          notice={waitNote(state)}
          items={[
            {
              icon: "check",
              text: "Apply",
              note: blocked ? undefined : "Keeps the stash",
              disabled: Boolean(blocked),
              onSelect: () => onApply(menu.entry, false),
            },
            {
              icon: "download",
              text: "Apply and delete",
              note: blocked ? undefined : "Keeps it if files conflict",
              disabled: Boolean(blocked),
              onSelect: () => onApply(menu.entry, true),
            },
            {
              icon: "branch",
              text: `Create branch from stash${blocked ? "" : "…"}`,
              disabled: Boolean(blocked),
              onSelect: () => onBranch(menu.entry),
            },
            { icon: "trash", text: "Delete…", danger: true, separated: true, onSelect: () => onDrop(menu.entry) },
          ]}
          at={menu.at}
          onClose={() => setMenu(null)}
        />
      )}
    </main>
  );
}
