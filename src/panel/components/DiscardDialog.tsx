import { useEffect, useState } from "react";
import type { AppError, ChangePick, ChangeSection, DiscardReview } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "../state/ask";
import { countFiles, fileName } from "../state/files";
import Dialog from "./Dialog";
import FileList from "./FileList";

/** What to discard: one file, or all files that are not staged. */
export type DiscardTarget =
  | {
      kind: "file";
      section: Exclude<ChangeSection, "staged">;
      path: string;
      /** It also has a staged version, which it goes back to. */
      isStaged: boolean;
    }
  | { kind: "all"; files: string[]; count: number; untracked: number };

type Reviewed = Extract<DiscardReview, { kind: "ready" }>;

type Props = {
  host: PanelHost;
  workspaceId: string;
  target: DiscardTarget;
  /** While the files are discarded. */
  busy: boolean;
  /** The files are not there anymore, or the repository is busy. */
  onRefused(kind: "moved" | "busy"): void;
  onFailed(error: AppError): void;
  onStash(): void;
  onDiscard(pick: ChangePick, reviewed: Reviewed): void;
  onClose(): void;
};

/** What the dialog asks for, with the new files when `withUntracked`. */
const pickOf = (target: DiscardTarget, withUntracked: boolean): ChangePick =>
  target.kind === "file"
    ? { files: [{ section: target.section, path: target.path }], all: [] }
    : { files: [], all: withUntracked ? ["unstaged", "untracked"] : ["unstaged"] };

/** Asks before edits are thrown away. The button works once the worker has read what is in the files now. */
export default function DiscardDialog(props: Props) {
  const { host, workspaceId, target, busy, onRefused, onFailed, onStash, onDiscard, onClose } = props;
  const [withUntracked, setWithUntracked] = useState(false);
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);

  useEffect(() => {
    let isLate = false;
    const pick = pickOf(target, withUntracked);
    void ask(host.request("changes.review", { workspaceId, pick })).then((result) => {
      if (isLate) return;
      if (!result.ok) onFailed(result.error);
      else if (result.value.kind === "ready") setReviewed(result.value);
      else onRefused(result.value.kind);
    });
    return () => {
      isLate = true;
    };
    // The callbacks are new with each render. A target stays the same as long as the dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, workspaceId, target, withUntracked]);

  const seen = target.kind === "file" ? { files: [target.path], count: 1 } : target;
  const { files, count } = reviewed ?? seen;
  const untracked = reviewed?.untrackedCount ?? (target.kind === "all" ? target.untracked : 0);
  // Until the new files are read too, `count` is without them.
  const { title, text, button } = wordsOf(target, count, withUntracked && reviewed ? untracked : 0, reviewed);
  const canDiscard = reviewed !== null && !busy;
  return (
    <Dialog
      title={title}
      locked={busy}
      buttons={
        <button
          // Other files, or something else in them, are another question.
          key={reviewed?.token}
          type="button"
          className="button button-danger"
          aria-disabled={!canDiscard}
          onClick={() => canDiscard && onDiscard(pickOf(target, withUntracked), reviewed)}
        >
          {busy ? "Discarding…" : button}
        </button>
      }
      onClose={onClose}
    >
      <FileList files={files} truncated={count > files.length} label="Files to discard" />
      <p>{text}</p>
      {target.kind === "all" && untracked > 0 && (
        <label className="option option-alone">
          <input
            type="checkbox"
            checked={withUntracked}
            disabled={busy}
            onChange={(event) => {
              setReviewed(null);
              setWithUntracked(event.target.checked);
            }}
          />
          <span>
            Also delete {countFiles(untracked, "untracked file")}
            <span className="option-note">Ignored files are never touched</span>
          </span>
        </label>
      )}
      {target.kind === "all" && (
        <p className="dialog-note">
          To keep a copy,{" "}
          <button type="button" className="link-button" aria-disabled={busy} onClick={() => !busy && onStash()}>
            stash the changes
          </button>{" "}
          instead.
        </p>
      )}
    </Dialog>
  );
}

function wordsOf(
  target: DiscardTarget,
  count: number,
  untracked: number,
  reviewed: Reviewed | null,
): { title: string; text: string; button: string } {
  if (target.kind === "all") {
    return {
      title: `Discard unstaged edits in ${countFiles(count - untracked)}?`,
      text: "Staged files stay as they are. This cannot be undone.",
      button: `Discard ${countFiles(count)}`,
    };
  }
  const name = fileName(target.path);
  if (target.section === "untracked") {
    return {
      title: `Delete ${name}?`,
      text: "Git has never saved this file, so discarding it deletes it. This cannot be undone.",
      button: "Delete file",
    };
  }
  return (reviewed ? reviewed.stagedCount > 0 : target.isStaged)
    ? {
        title: `Discard unstaged edits in ${name}?`,
        text: "The file goes back to the version you staged, which stays staged. This cannot be undone.",
        button: "Discard edits",
      }
    : {
        title: `Discard your changes in ${name}?`,
        text: "The file goes back to the last commit. This cannot be undone.",
        button: "Discard changes",
      };
}
