import { useEffect, useState } from "react";
import type { AppError, RepoState, StashEntry, StashList } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "../state/ask";
import { busyNote } from "../state/operation";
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
        <p className="muted">No stashes. Stash uncommitted changes to set them aside and bring them back later.</p>
      )}
      <ul className="stash-list">
        {list?.entries.map((entry) => (
          <li key={entry.hash}>
            <button
              type="button"
              className="stash-row"
              aria-expanded={open === entry.hash}
              onClick={() => setOpen(open === entry.hash ? null : entry.hash)}
            >
              <Icon name={open === entry.hash ? "chevronDown" : "chevronRight"} size={14} />
              <span className="ellipsis">{entry.message}</span>
              <span className="muted">
                {entry.branch ?? "detached"} · <Age at={entry.at} now={now} /> ·{" "}
                {counted(entry.fileCount, "file", "files")}
              </span>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={`Actions for ${entry.message}`}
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
                  onClick={() => !blocked && onApply(entry, false)}
                >
                  Apply
                </button>
                <button
                  type="button"
                  className="button button-outline"
                  aria-disabled={Boolean(blocked)}
                  onClick={() => !blocked && onApply(entry, true)}
                >
                  Apply and delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {list?.truncated && <p className="muted">Older stashes are not listed here.</p>}
      <p className="muted">Every worktree of {repoName} shares these stashes.</p>
      {menu && (
        <Menu
          title={menu.entry.message}
          items={[
            {
              icon: "stash",
              text: "Apply",
              note: blocked ?? "Keeps the stash",
              disabled: Boolean(blocked),
              onSelect: () => onApply(menu.entry, false),
            },
            {
              icon: "stash",
              text: "Apply and delete",
              note: blocked ?? "Keeps it if files conflict",
              disabled: Boolean(blocked),
              onSelect: () => onApply(menu.entry, true),
            },
            {
              icon: "branch",
              text: "Create branch from stash…",
              note: blocked,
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
