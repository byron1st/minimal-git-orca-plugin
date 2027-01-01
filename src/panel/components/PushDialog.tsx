import { useId, useState } from "react";
import type { AppError, ForcePushReview, RepoState } from "../../protocol";
import { describeFailure, useStart, type Problem } from "../state/dialogWork";
import { objectIdOf, pushRef, refusedProblem, type PushContext } from "../state/push";
import { findAgain, isListCut, pushRemoteOf, type PushTarget } from "../state/targets";
import { capitalize } from "../text";
import CommitList, { countCommits } from "./CommitList";
import Dialog from "./Dialog";
import Icon from "./Icon";
import ProblemDialog from "./ProblemDialog";

type RemoteFieldProps = {
  label: string;
  remotes: string[];
  /** The remote of the upstream, and how the list marks it. */
  upstream?: { remote: string; note: string };
  value: string;
  locked: boolean;
  onChange(remote: string): void;
};

export function RemoteField({ label, remotes, upstream, value, locked, onChange }: RemoteFieldProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <span className="select">
        <select id={id} value={value} disabled={locked} onChange={(event) => onChange(event.target.value)}>
          {remotes.map((remote) => (
            <option key={remote} value={remote}>
              {remote === upstream?.remote ? `${remote} (${upstream.note})` : remote}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" />
      </span>
    </div>
  );
}

type Props = PushContext & {
  /** As it was when the dialog opened. */
  state: RepoState;
  target: PushTarget;
  /** The push of a new tag to this remote has just failed. */
  retry: { remote: string } | undefined;
  /** The repository may have changed. */
  onChanged(): void;
  /** Fetches all remotes. */
  onRefresh(): void;
  /** Goes to where a remote can be added. */
  onAddRemote(): void;
  onClose(): void;
};

/** Without a remote there is nothing to push to, and otherwise one to start with. */
export default function PushDialog(props: Props) {
  const remote = props.retry?.remote ?? pushRemoteOf(props.target, props.state);
  if (remote !== null) return <PushToRemote {...props} firstRemote={remote} />;
  return (
    <Dialog
      title="There is no remote to push to"
      closeLabel="Close"
      buttons={
        <button type="button" className="button button-primary" onClick={props.onAddRemote}>
          Open settings
        </button>
      }
      onClose={props.onClose}
    >
      <p>Add a remote to this repository first, in its settings.</p>
    </Dialog>
  );
}

/**
 * Asks for the remote when there are several, pushes, and tells why that did not work. Only when the remote has other
 * commits does it lead on to a force push, after a list of what that would remove.
 */
function PushToRemote(props: Props & { firstRemote: string }) {
  const { host, workspaceId, work, state, retry, onChanged, onRefresh, onClose } = props;
  const [target, setTarget] = useState(props.target);
  const [remote, setRemote] = useState(props.firstRemote);
  const [review, setReview] = useState<Extract<ForcePushReview, { kind: "read" }> | null>(null);
  const { kind, name } = target;
  const isOnlyRemote = state.remotes.length === 1;

  async function push(): Promise<void> {
    const problem = await pushRef(props, target, remote, { isNew: retry !== undefined });
    if (problem) work.fail(problem);
  }

  // With one remote there is nothing to ask.
  useStart(retry === undefined && isOnlyRemote, () => void push());

  const localChanged: Problem = {
    title: `${name} changed while you were reviewing`,
    text: "The local branch has moved or is gone. Nothing was replaced.",
    next: "review",
  };

  const reviewFailed = ({ message, detail }: AppError) =>
    work.fail({ title: `Could not review ${remote}/${name}`, text: message, detail, next: "review" });

  /** Asks the remote, and shows what a force push would remove. */
  async function startReview(branch: PushTarget): Promise<void> {
    const input = { workspaceId, name, objectId: objectIdOf(branch), remote };
    const found = await work.read(host.request("branch.reviewForcePush", input));
    onChanged();
    if (!found.ok) return reviewFailed(found.error);
    switch (found.value.kind) {
      case "moved":
        return work.fail(localChanged);
      case "notOnRemote":
        return work.fail({
          title: `${remote} does not have ${name} anymore`,
          text: "There is nothing to replace. Push again to create it there.",
          next: "push",
        });
      case "behind":
        return work.fail({
          title: `${name} is behind ${remote}`,
          text: `There is nothing to push. ${remote}/${name} has all commits of ${name} and is ahead by ${countCommits(found.value.ahead)}.`,
        });
      case "read":
        if (found.value.lost.total === 0) {
          return work.fail({
            title: `${remote} has no other commits anymore`,
            text: `${name} has all commits of ${remote}/${name} now, so there is nothing to replace.`,
            next: "push",
          });
        }
        setReview(found.value);
        return work.restart();
      default: {
        const _exhaustive: never = found.value;
        return _exhaustive;
      }
    }
  }

  /** The same with the local branch as it is now. */
  async function reviewAgain(): Promise<void> {
    const read = await work.read(host.request("repo.state", { workspaceId }));
    if (!read.ok) return reviewFailed(read.error);
    const found = findAgain(target, read.value);
    if (!found || found.kind === "remoteBranch") {
      return work.fail(
        isListCut(target, read.value)
          ? { title: `Could not find ${name}`, text: "This repository has too many branches to find it among them." }
          : { title: `${name} does not exist anymore`, text: "There is nothing left to push." },
      );
    }
    setTarget(found);
    return startReview(found);
  }

  async function replace(lease: string): Promise<void> {
    const input = { workspaceId, name, objectId: objectIdOf(target), remote, lease };
    const pushed = await work.change(host.request("branch.forcePush", input));
    if (pushed.ok) {
      switch (pushed.value.kind) {
        case "moved":
          return work.fail(localChanged);
        case "upToDate":
          return work.finish(`${remote} already has ${name}`);
        case "pushed":
          return work.finish(`Pushed ${name} to ${remote}`, pushed.value.warning);
        default: {
          const _exhaustive: never = pushed.value;
          return _exhaustive;
        }
      }
    }
    const { error } = pushed;
    if (error.code === "lease_stale") {
      const title = `${remote} changed while you were reviewing`;
      return work.fail({ title, text: `${error.message} Nothing was replaced.`, next: "review" });
    }
    if (error.code === "push_rejected_remote" && !error.unsettled) {
      return work.fail(refusedProblem(remote, `the push to ${name}`, "Nothing was replaced.", error.detail));
    }
    const branch = `${remote}/${name}`;
    work.fail(describeFailure(error, { action: `replace ${branch}`, done: `replaced ${branch}`, remote }));
  }

  if (work.problem) {
    return (
      <ProblemDialog
        problem={work.problem}
        busy={work.busy !== null}
        onNext={(next) => {
          switch (next) {
            case "push":
              work.restart();
              setReview(null);
              return void push();
            case "review force push":
              return void startReview(target);
            case "review":
              return void reviewAgain();
            case "refresh":
              onClose();
              return onRefresh();
            case "open workspace":
            case "stash":
            case "merge":
            case "rebase":
            case "resolve":
            case "settings":
            case "open file":
              // Only a switch or an update offers these.
              return;
            default: {
              const _exhaustive: never = next;
              return _exhaustive;
            }
          }
        }}
        onClose={onClose}
      />
    );
  }

  if (review) {
    const { commit, lost } = review;
    return (
      <Dialog
        key="replace"
        title="Replace the remote branch with yours?"
        locked={work.busy === "changing"}
        buttons={
          <button
            type="button"
            className="button button-danger"
            aria-disabled={work.busy !== null}
            onClick={() => void (work.busy === null && replace(commit))}
          >
            {work.busy === "changing" ? "Replacing…" : `Replace ${countCommits(lost)}`}
          </button>
        }
        onClose={onClose}
      >
        <p>
          {lost.total === 1 ? "This commit" : "These commits"} will no longer be on {remote}/{name}.
        </p>
        <CommitList title={`${capitalize(countCommits(lost))} to remove from ${remote}`} list={lost} />
        <p className="dialog-note">
          The push stops if anyone pushes again before you confirm. Checked against{" "}
          <span className="mono">{commit.slice(0, 7)}</span>. Yours is at{" "}
          <span className="mono">{objectIdOf(target).slice(0, 7)}</span>.
        </p>
      </Dialog>
    );
  }

  if (isOnlyRemote) {
    // It can be closed: the push goes on, and a message tells how it ended.
    return (
      <Dialog key="pushing" title={`Push ${name}`} closeLabel="Close" onClose={onClose}>
        <p role="status">Pushing to {remote}…</p>
      </Dialog>
    );
  }

  const upstream = kind === "branch" ? state.branches.find((branch) => branch.name === name)?.upstream : undefined;
  const count = state.remotes.length === 2 ? "two" : state.remotes.length;
  const isBusy = work.busy !== null;
  return (
    <Dialog
      key="choose"
      title={`Push ${name}`}
      locked={isBusy}
      buttons={
        <button
          type="button"
          className="button button-primary"
          aria-disabled={isBusy}
          onClick={() => void (!isBusy && push())}
        >
          <Icon name="upload" size={14} />
          {isBusy ? "Pushing…" : "Push"}
        </button>
      }
      onClose={onClose}
    >
      <p>
        This repository has {count} remotes. The {kind} keeps its name on the one you pick.
      </p>
      <RemoteField
        label="Remote"
        remotes={state.remotes}
        upstream={
          upstream && {
            remote: upstream.remote,
            note: upstream.branch === name ? "upstream" : `upstream: ${upstream.remote}/${upstream.branch}`,
          }
        }
        value={remote}
        locked={isBusy}
        onChange={setRemote}
      />
      <p className="dialog-note">Your current branch and files stay as they are.</p>
    </Dialog>
  );
}
