import { useState } from "react";
import type { RepoState, StashEntry, StashPlace, StashResult } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, type DialogWork } from "../state/dialogWork";
import { busyProblem } from "../state/operation";
import { NameField, useName } from "./CreateDialog";
import Dialog from "./Dialog";
import FileList from "./FileList";
import ProblemDialog from "./ProblemDialog";

type Common = {
  host: PanelHost;
  workspaceId: string;
  state: RepoState;
  work: DialogWork;
  onStopped(): void;
  onClose(): void;
};

type Outcome = {
  /** The message when it worked. */
  done: string;
  /** Completes "Nothing was …" for a stash list that changed. */
  verb: "stashed" | "applied" | "deleted" | "changed";
  /** What is left to say when conflicts stop it and the stash is kept. */
  kept?: string;
};

/** Ends the dialog, or tells why the stash request did not do what was asked. */
function settle(
  { state, work, onStopped, onClose }: Common,
  value: StashResult,
  { done, verb, kept = "The stash is still in Stashes." }: Outcome,
): void {
  switch (value.kind) {
    case "done":
      return work.finish(done, value.warning);
    case "nothing":
      return work.finish("Nothing to stash");
    case "busy":
      return work.fail(busyProblem(state));
    case "moved":
      // A deletion only depends on the list. The others also on HEAD and the current branch.
      return work.fail(
        verb === "deleted"
          ? {
              title: "The stash list changed",
              text: "Nothing was deleted. This is the new list, so pick the stash again.",
            }
          : {
              title: "The repository has changed",
              text: `Nothing was ${verb}. The stashes, HEAD or the current branch are not what you saw, so pick the stash again.`,
            },
      );
    case "overlap":
      return work.fail({
        title: "This stash overlaps your changes",
        text: "These files are in the way. Nothing was changed. Commit, stash or move them, then try again.",
        files: value.files,
        filesTruncated: value.filesTruncated,
      });
    case "stopped": {
      const isOpen = work.isOpen();
      if (value.kept) work.finish("Stopped on conflicts", { code: "git_failed", message: kept });
      else if (isOpen) onClose();
      // Without the dialog, nothing is left to lead to the conflicts.
      if (isOpen) onStopped();
      return;
    }
    default: {
      const _exhaustive: never = value;
      return _exhaustive;
    }
  }
}

/** The problem of a stash dialog. Its only next step is to the operation in progress. */
function StashProblem({ work, onStopped, onClose }: Common) {
  return work.problem && <ProblemDialog problem={work.problem} onNext={() => onStopped()} onClose={onClose} />;
}

/** Where a stash would go, as the dialog shows it. */
const placeOf = ({ head }: RepoState): StashPlace => ({
  head: head.kind === "unborn" ? "" : head.commit,
  branch: head.kind === "detached" ? null : head.name,
});

const changes = (count: number) => (count === 1 ? "1 change" : `${count} changes`);

export function StashSaveDialog(props: Common) {
  const { host, workspaceId, state, work, onClose } = props;
  const [message, setMessage] = useState("");
  const [untracked, setUntracked] = useState(false);
  if (work.problem) return <StashProblem {...props} />;
  const busy = work.busy !== null;
  const { changedFiles, untrackedFiles } = state;
  // What the request would put into the stash.
  const count = untracked ? changedFiles : changedFiles - untrackedFiles;
  const cannot = busy || count === 0;
  const save = async () => {
    const result = await work.change(host.request("stash.save", { workspaceId, message, includeUntracked: untracked }));
    if (!result.ok) {
      const action = { action: "stash", done: "stashed the changes", place: "Stashes" };
      return work.fail(describeFailure(result.error, action));
    }
    settle(props, result.value, { done: "Stashed the changes", verb: "stashed" });
  };
  // No form: the message is optional, so a double click on what opened this could stash at once.
  return (
    <Dialog
      title={count === 0 ? "Stash changes" : `Stash ${changes(count)}`}
      locked={work.busy === "changing"}
      buttons={
        <button
          type="button"
          className="button button-primary"
          aria-disabled={cannot}
          onClick={() => !cannot && void save()}
        >
          {busy ? "Stashing…" : "Stash"}
        </button>
      }
      onClose={onClose}
    >
      <NameField label="Message (optional)" value={message} error={null} onChange={setMessage} />
      {untrackedFiles > 0 && (
        <label className="choice">
          <input type="checkbox" checked={untracked} onChange={(event) => setUntracked(event.target.checked)} />
          <span>
            Include {untrackedFiles === 1 ? "1 untracked file" : `${untrackedFiles} untracked files`}
            <span className="choice-note">Ignored files are never stashed</span>
          </span>
        </label>
      )}
      <p className="dialog-note">Your files go back to the last commit. Apply the stash to bring the changes back.</p>
    </Dialog>
  );
}

export function StashApplyDialog(props: Common & { entry: StashEntry; drop: boolean }) {
  const { host, workspaceId, state, work, entry, drop, onClose } = props;
  if (work.problem) return <StashProblem {...props} />;
  const busy = work.busy !== null;
  const apply = async () => {
    const result = await work.change(
      host.request("stash.apply", { workspaceId, index: entry.index, hash: entry.hash, ...placeOf(state), drop }),
    );
    if (!result.ok) {
      const action = { action: "apply the stash", done: "applied the stash", place: "your files and Stashes" };
      return work.fail(describeFailure(result.error, action));
    }
    const done = drop ? "Applied and deleted the stash" : "Applied the stash";
    settle(props, result.value, { done, verb: "applied" });
  };
  return (
    <Dialog
      title={drop ? "Apply and delete this stash?" : "Apply this stash?"}
      locked={work.busy === "changing"}
      buttons={
        <button
          type="button"
          className="button button-primary"
          aria-disabled={busy}
          onClick={() => !busy && void apply()}
        >
          {busy ? "Applying…" : drop ? "Apply and delete" : "Apply"}
        </button>
      }
      onClose={onClose}
    >
      <p>{entry.message}</p>
      {drop && <p className="dialog-note">If files conflict, the stash is kept.</p>}
    </Dialog>
  );
}

export function StashDropDialog(props: Common & { entry: StashEntry }) {
  const { host, workspaceId, work, entry, onClose } = props;
  if (work.problem) return <StashProblem {...props} />;
  const busy = work.busy !== null;
  const drop = async () => {
    const result = await work.change(host.request("stash.drop", { workspaceId, index: entry.index, hash: entry.hash }));
    if (!result.ok) {
      const action = { action: "delete the stash", done: "deleted the stash", place: "Stashes" };
      return work.fail(describeFailure(result.error, action));
    }
    settle(props, result.value, { done: "Deleted the stash", verb: "deleted" });
  };
  return (
    <Dialog
      title="Delete this stash?"
      locked={work.busy === "changing"}
      buttons={
        <button
          type="button"
          className="button button-danger"
          aria-disabled={busy}
          onClick={() => !busy && void drop()}
        >
          {busy ? "Deleting…" : "Delete stash"}
        </button>
      }
      onClose={onClose}
    >
      <p>{entry.message}</p>
      <FileList files={entry.files} truncated={entry.filesTruncated} label="Files in the stash" />
      <p>These changes are not saved anywhere else.</p>
    </Dialog>
  );
}

export function StashBranchDialog(props: Common & { entry: StashEntry }) {
  const { host, workspaceId, state, work, entry, onClose } = props;
  const taken = state.branches.map(({ name }) => name);
  const { text, setText, name, error } = useName("", taken, "branch");
  if (work.problem) return <StashProblem {...props} />;
  const busy = work.busy !== null;
  const create = async () => {
    if (error) return;
    const result = await work.change(
      host.request("stash.branch", { workspaceId, index: entry.index, hash: entry.hash, ...placeOf(state), name }),
    );
    if (!result.ok) {
      const action = { action: "create the branch", done: "created the branch", place: "your branches and Stashes" };
      return work.fail(describeFailure(result.error, action));
    }
    settle(props, result.value, {
      done: `Created and switched to ${name}`,
      verb: "changed",
      kept: `The branch ${name} was created and is checked out. The stash is still in Stashes.`,
    });
  };
  return (
    <Dialog
      title="Create a branch from this stash"
      locked={work.busy === "changing"}
      onSubmit={() => !busy && void create()}
      buttons={
        <button type="submit" className="button button-primary" aria-disabled={busy || name === "" || error !== null}>
          {busy ? "Creating…" : "Create and switch"}
        </button>
      }
      onClose={onClose}
    >
      <p>{entry.message}</p>
      <NameField label="Name" value={text} error={error} onChange={setText} />
      <p>
        The branch starts at the commit where you stashed. You switch to it, and the stash is applied. A stash that
        applies cleanly is then deleted.
      </p>
    </Dialog>
  );
}
