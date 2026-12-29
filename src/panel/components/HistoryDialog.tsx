import { useId, useState } from "react";
import type { HistoryAction, HistoryParent, HistoryReview, RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, useStart, type DialogWork, type Problem } from "../state/dialogWork";
import { busyProblem, stoppedProblem, type InProgress } from "../state/operation";
import Dialog, { CommitChip } from "./Dialog";
import FileList from "./FileList";
import ProblemDialog from "./ProblemDialog";

type Props = {
  host: PanelHost;
  workspaceId: string;
  state: RepoState;
  action: HistoryAction;
  commit: string;
  name: string;
  /** The full name of the target when the user picked it by that. */
  targetRef?: string;
  work: DialogWork;
  /** The repository may have changed. */
  onChanged(): void;
  onSettings(): void;
  onStash(): void;
  onCreateBranch(): void;
  /** Goes to the conflicts, with why it stopped unless that is what Git does for the user. */
  onStopped(problem?: Problem): void;
  onClose(): void;
};

type Words = {
  /** The button, and the start of the title. */
  title: string;
  /** What `describeFailure` takes. */
  action: string;
  done: string;
  doing: string;
  kind: InProgress["kind"];
};

const WORDS: Record<HistoryAction, Words> = {
  merge: { title: "Merge", action: "merge", done: "merged it", doing: "Merging", kind: "merge" },
  rebase: { title: "Rebase", action: "rebase", done: "rebased", doing: "Rebasing", kind: "rebase" },
  pick: {
    title: "Cherry-pick",
    action: "cherry-pick",
    done: "cherry-picked the commit",
    doing: "Cherry-picking",
    kind: "cherryPick",
  },
  revert: { title: "Revert", action: "revert", done: "reverted the commit", doing: "Reverting", kind: "revert" },
};

/** Which side of a merge commit a cherry-pick or a revert takes: what `added` has and `base` has not. */
type Choice = { mainline: 1 | 2; added: string; base: string };

/** `-m 1` compares with the first parent, so it takes what the second one added, and the other way round. */
function choicesOf([first, second]: [HistoryParent, HistoryParent]): [Choice, Choice] {
  const titleOf = ({ hash, subject }: HistoryParent) => `${hash.slice(0, 7)} ${subject}`;
  const nameOf = (parent: HistoryParent) => parent.name ?? titleOf(parent);
  return [
    { mainline: 1, added: nameOf(second), base: titleOf(first) },
    { mainline: 2, added: nameOf(first), base: titleOf(second) },
  ];
}

/** Reviews a history action, then runs it after the user confirms. */
export default function HistoryDialog(props: Props) {
  const { host, workspaceId, state, action, commit, name, targetRef, work } = props;
  const { onChanged, onSettings, onStash, onCreateBranch, onStopped, onClose } = props;
  const [review, setReview] = useState<Exclude<HistoryReview, { kind: "busy" }> | null>(null);
  const [noFf, setNoFf] = useState(false);
  /** The side that the radio buttons are on, and the one that was confirmed with them. */
  const [picked, setPicked] = useState<Choice | null>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  const groupId = useId();
  const branch = state.head.kind === "branch" ? state.head.name : null;
  const current = branch ?? "HEAD";
  const words = WORDS[action];
  const seen = {
    workspaceId,
    action,
    commit,
    head: state.head.kind === "unborn" ? "" : state.head.commit,
    branch,
    ...(targetRef !== undefined && { ref: targetRef }),
  };
  const nothing =
    action === "merge"
      ? `${name} is already in ${current}`
      : action === "rebase"
        ? `${current} has no commits to move onto ${name}`
        : `Nothing to ${words.action}`;

  async function load(mainline?: 1 | 2): Promise<void> {
    const result = await work.read(host.request("history.review", { ...seen, ...(mainline && { mainline }) }));
    if (!result.ok) return work.fail(describeFailure(result.error, { action: words.action, done: words.done }));
    if (result.value.kind === "nothing") return work.finish(nothing);
    // These say that the repository is not as the panel last read it, and what they offer goes by that.
    const { kind } = result.value;
    if (kind === "moved" || kind === "dirty" || kind === "busy") onChanged();
    if (result.value.kind === "busy") return work.fail(busyProblem(state));
    setReview(result.value);
  }

  useStart(true, () => void load());

  if (work.problem) {
    // The only next step of these problems is to the operation in progress.
    return <ProblemDialog problem={work.problem} onNext={() => onStopped()} onClose={onClose} />;
  }
  if (!review) {
    return (
      <Dialog key="reading" title={words.title} closeLabel="Close" onClose={onClose}>
        <p role="status">Reading…</p>
      </Dialog>
    );
  }

  if (review.kind === "needsParent") {
    const { target, parents } = review;
    return (
      <Dialog
        key="parent"
        title={`${words.title} which side of this merge?`}
        buttons={
          <button
            type="button"
            className="button button-primary"
            aria-disabled={picked === null}
            onClick={() => {
              if (picked === null) return;
              setChoice(picked);
              setReview(null);
              void load(picked.mainline);
            }}
          >
            Continue
          </button>
        }
        onClose={onClose}
      >
        <CommitChip hash={target.hash} subject={target.subject} />
        <div role="radiogroup" className="choices" aria-labelledby={groupId}>
          <p id={groupId}>
            {action === "revert" ? "Undo on" : "Copy to"} {current}
          </p>
          {choicesOf(parents).map((each) => (
            <label key={each.mainline} className="choice">
              <input
                type="radio"
                name="mainline"
                checked={picked?.mainline === each.mainline}
                onChange={() => setPicked(each)}
              />
              <span>
                What {each.added} added
                <span className="choice-note">
                  {action === "revert" ? "Goes back to" : "Compared with"} {each.base}
                </span>
              </span>
            </label>
          ))}
        </div>
      </Dialog>
    );
  }

  if (review.kind !== "ready") {
    return (
      <Blocked review={review} words={words} name={name} onSettings={onSettings} onStash={onStash} onClose={onClose} />
    );
  }

  const run = async () => {
    const result = await work.change(
      host.request(`history.${action}`, {
        ...seen,
        ...(noFf && { noFf: true }),
        ...(choice && { mainline: choice.mainline }),
      }),
    );
    if (!result.ok) {
      return work.fail(describeFailure(result.error, { action: words.action, done: words.done }));
    }
    switch (result.value.kind) {
      case "done": {
        const n = review.commitCount;
        const title =
          action === "merge"
            ? `Merged ${name}`
            : action === "rebase"
              ? `Rebased ${n === 1 ? "1 commit" : `${n} commits`} onto ${name}`
              : `${action === "pick" ? "Cherry-picked" : "Reverted"} ${commit.slice(0, 7)}`;
        return work.finish(title, result.value.warning);
      }
      case "stopped": {
        const problem = result.value.error && stoppedProblem("continue", words.kind, result.value.error);
        // Without the dialog, nothing is left to lead to the conflicts.
        if (!work.isOpen()) return work.fail(problem ?? { title: `The ${words.action} stopped`, text: "" });
        onClose();
        onStopped(problem);
        return;
      }
      case "nothing":
        return work.finish(nothing);
      case "moved":
        return work.fail({
          title: "The repository has changed",
          text: "Nothing was changed. Look at the graph, then try again.",
        });
      case "busy":
        return work.fail(busyProblem(state));
      case "dirty":
      case "ignored":
      case "noIdentity":
      case "detachedRebase":
      case "needsParent":
        return setReview(result.value);
      default: {
        const _exhaustive: never = result.value;
        return _exhaustive;
      }
    }
  };

  const busy = work.busy !== null;
  const isFastForward = review.fastForward === true && !noFf;
  // A fast-forward makes no commit that could be lost.
  const isDetached = review.detached === true && !isFastForward;
  const title = isDetached
    ? `${words.title} without a current branch?`
    : action === "merge"
      ? `Merge ${name} into ${current}?`
      : action === "rebase"
        ? `Rebase ${current} onto ${name}?`
        : action === "pick"
          ? `Cherry-pick onto ${current}?`
          : `Revert ${commit.slice(0, 7)}?`;
  const onOrigin = review.onRemote && onRemoteOf(review.onRemote.name, state.remotes);
  return (
    <Dialog
      key="ready"
      title={title}
      locked={work.busy === "changing"}
      buttons={
        <>
          {isDetached && (
            <button type="button" className="button button-outline" aria-disabled={busy} onClick={onCreateBranch}>
              Create branch…
            </button>
          )}
          <button
            type="button"
            className="button button-primary"
            aria-disabled={busy}
            onClick={() => !busy && void run()}
          >
            {busy ? "Working…" : words.title}
          </button>
        </>
      }
      onClose={onClose}
    >
      <p>{summaryOf(review, { action, name, current, choice })}</p>
      {review.commits.map((each) => (
        <CommitChip
          key={each.hash}
          hash={each.hash}
          subject={each.subject}
          note={each.onRemote && onOrigin ? `on ${onOrigin}` : undefined}
        />
      ))}
      {review.commitCount > review.commits.length && <p>And {review.commitCount - review.commits.length} more</p>}
      {action === "merge" && !review.fastForward && <p>Both branches have new commits, so Git makes a merge commit.</p>}
      {review.flattensMerges && (
        <p className="dialog-warning">Merge commits go away. The commits they joined end up in one line.</p>
      )}
      {review.onRemote && (
        <p className="dialog-warning">
          {alreadyOn(review.onRemote.count, review.commitCount)} already on {onOrigin}, so the next push will need a
          force push.
        </p>
      )}
      {action === "rebase" && <p className="dialog-note">Other branches stay where they are.</p>}
      {isDetached && (
        <p className="dialog-warning">
          No branch is current, so the new commit will not belong to one. Create a branch first to keep it.
        </p>
      )}
      {review.fastForward && (
        <div role="radiogroup" className="choices" aria-labelledby={groupId}>
          <p id={groupId}>How to merge</p>
          <label className="choice">
            <input type="radio" name="ff" checked={!noFf} onChange={() => setNoFf(false)} />
            <span>
              Fast-forward
              <span className="choice-note">
                {current} moves to {name}, with no extra commit
              </span>
            </span>
          </label>
          <label className="choice">
            <input type="radio" name="ff" checked={noFf} onChange={() => setNoFf(true)} />
            <span>
              Always create a merge commit
              <span className="choice-note">The merge stays visible in the graph</span>
            </span>
          </label>
        </div>
      )}
    </Dialog>
  );
}

/** The remote of a remote branch such as `origin/main`. The name of a remote can contain `/`. */
function onRemoteOf(branch: string, remotes: string[]): string {
  return remotes.find((remote) => branch.startsWith(`${remote}/`)) ?? branch;
}

function alreadyOn(count: number, all: number): string {
  if (all === 1) return "It is";
  if (count === all) return `All ${all} are`;
  return count === 1 ? "1 of them is" : `${count} of them are`;
}

function summaryOf(
  review: Extract<HistoryReview, { kind: "ready" }>,
  { action, name, current, choice }: { action: HistoryAction; name: string; current: string; choice: Choice | null },
): string {
  const n = review.commitCount;
  const commits = n === 1 ? "1 commit" : `${n} commits`;
  switch (action) {
    case "merge":
      // The title does not name the target on a detached HEAD.
      return `Adds ${commits} from ${name}`;
    case "rebase":
      return `Moves ${commits}`;
    case "pick":
      if (choice) return `Copies what ${choice.added} added, compared with ${choice.base}.`;
      return `A copy of this commit is added to ${review.detached ? "HEAD" : "your current branch"}. The original stays where it is.`;
    case "revert":
      if (choice)
        return `A new commit on ${current} undoes what ${choice.added} added. It goes back to ${choice.base}.`;
      return `A new commit on ${current} undoes these changes. The original stays in the history.`;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** Why the action cannot start. */
function Blocked({
  review,
  words,
  name,
  onSettings,
  onStash,
  onClose,
}: {
  review: Exclude<HistoryReview, { kind: "ready" | "needsParent" | "busy" }>;
  words: Words;
  name: string;
  onSettings(): void;
  onStash(): void;
  onClose(): void;
}) {
  const cannot = (text: string) => (
    <Dialog key={review.kind} title="Cannot start" closeLabel="Close" onClose={onClose}>
      <p>{text}</p>
    </Dialog>
  );
  switch (review.kind) {
    case "dirty":
      return (
        <Dialog
          key={review.kind}
          title="Stash your changes first"
          buttons={
            <button type="button" className="button button-primary" onClick={onStash}>
              Stash changes…
            </button>
          }
          onClose={onClose}
        >
          <p>
            {words.doing} starts from a clean state, so that stopping halfway can bring everything back. These files
            have uncommitted changes:
          </p>
          <FileList files={review.files} truncated={review.filesTruncated} label="Changed files" />
        </Dialog>
      );
    case "ignored":
      return (
        <Dialog key={review.kind} title="Ignored files are in the way" closeLabel="Close" onClose={onClose}>
          <p>
            Git would overwrite or delete these ignored files. Move or rename them, then {words.action} again. Nothing
            was changed.
          </p>
          <FileList files={review.files} truncated={review.filesTruncated} label="Ignored files" />
        </Dialog>
      );
    case "noIdentity":
      return (
        <Dialog
          key={review.kind}
          title="Git needs your name and email"
          buttons={
            <button type="button" className="button button-primary" onClick={onSettings}>
              Open settings
            </button>
          }
          onClose={onClose}
        >
          <p>
            A {words.action} makes a commit, and this repository has no user name or email to put on it. Nothing was
            changed.
          </p>
        </Dialog>
      );
    case "unrelated":
      return (
        <Dialog
          key={review.kind}
          title={`${name} shares no history with your branch`}
          closeLabel="Close"
          onClose={onClose}
        >
          <p>Nothing was merged. Git gave this reason:</p>
          <details className="git-output" open>
            <summary>Git output</summary>
            <pre>{review.detail}</pre>
          </details>
        </Dialog>
      );
    case "nothing":
      return cannot("There is nothing to do.");
    case "moved":
      return cannot("The branch or the target has changed. Nothing was changed. Look at the graph, then try again.");
    case "detachedRebase":
      return cannot("Rebase needs a current branch.");
    default: {
      const _exhaustive: never = review;
      return _exhaustive;
    }
  }
}
