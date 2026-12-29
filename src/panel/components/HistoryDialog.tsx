import { useId, useState } from "react";
import type { HistoryAction, HistoryParent, HistoryReview, RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, useStart, type DialogWork, type Problem } from "../state/dialogWork";
import { busyProblem, nameAt, stoppedProblem, type InProgress } from "../state/operation";
import type { ToastMessage } from "../state/refresh";
import CommitList from "./CommitList";
import Dialog, { Caution, CommitChip, Words } from "./Dialog";
import FileList from "./FileList";
import Icon, { type IconName } from "./Icon";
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
  /** A merge has made this commit. */
  onMerged(commit: string): void;
  say(toast: ToastMessage): void;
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

/**
 * `-m 1` compares with the first parent, so it takes what the second one added, and the other way round. The changes of
 * all further parents come with both.
 */
function choicesOf([first, second]: [HistoryParent, HistoryParent], more = 0): [Choice, Choice] {
  const others = more === 0 ? "" : ` and ${more === 1 ? "1 other parent" : `${more} other parents`}`;
  const titleOf = ({ hash, subject }: HistoryParent) => `${hash.slice(0, 7)} ${subject}`;
  const nameOf = (parent: HistoryParent) => parent.name ?? titleOf(parent);
  return [
    { mainline: 1, added: nameOf(second) + others, base: titleOf(first) },
    { mainline: 2, added: nameOf(first) + others, base: titleOf(second) },
  ];
}

/** Reviews a history action, then runs it after the user confirms. */
export default function HistoryDialog(props: Props) {
  const { host, workspaceId, state, action, commit, name, targetRef, work } = props;
  const { onChanged, onSettings, onStash, onCreateBranch, onMerged, onStopped, onClose, say } = props;
  const [review, setReview] = useState<Exclude<HistoryReview, { kind: "busy" | "moved" }> | null>(null);
  const [noFf, setNoFf] = useState(false);
  /** Which parent of a merge commit the action compares with. */
  const [mainline, setMainline] = useState<1 | 2>(1);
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

  async function load(): Promise<void> {
    const result = await work.read(host.request("history.review", seen));
    if (!result.ok) return work.fail(describeFailure(result.error, { action: words.action, done: words.done }));
    if (result.value.kind === "nothing") return work.finish(nothing);
    // These say that the repository is not as the panel last read it, and what they offer goes by that.
    const { kind } = result.value;
    if (kind === "moved" || kind === "dirty" || kind === "busy") onChanged();
    if (result.value.kind === "moved") return sayMoved();
    if (result.value.kind === "busy") return work.fail(busyProblem(state));
    setReview(result.value);
  }

  function sayMoved(): void {
    // The user can have closed this one, and opened another.
    if (work.isOpen()) onClose();
    say({
      kind: "note",
      icon: "refresh",
      title: "The repository has changed",
      text: "Nothing was changed. Look at the graph, then try again.",
    });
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

  if (review.kind !== "ready" && review.kind !== "needsParent") {
    return (
      <Blocked review={review} words={words} name={name} onSettings={onSettings} onStash={onStash} onClose={onClose} />
    );
  }

  const run = async () => {
    const result = await work.change(
      host.request(`history.${action}`, {
        ...seen,
        ...(noFf && { noFf: true }),
        ...(review.kind === "needsParent" && { mainline }),
      }),
    );
    if (!result.ok) {
      return work.fail(describeFailure(result.error, { action: words.action, done: words.done }));
    }
    switch (result.value.kind) {
      case "done": {
        const n = review.kind === "ready" ? review.commitCount : 1;
        // After a fast-forward, the commit is one that the graph had before.
        if (action === "merge" && result.value.commit !== commit && work.isOpen()) onMerged(result.value.commit);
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
        return sayMoved();
      case "busy":
        return work.fail(busyProblem(state));
      case "dirty":
      case "ignored":
      case "noIdentity":
      case "detachedRebase":
      case "needsParent":
        // Without the dialog, nothing else tells that it did not run.
        if (!work.isOpen()) return work.fail(refusalOf(result.value, words));
        return setReview(result.value);
      default: {
        const _exhaustive: never = result.value;
        return _exhaustive;
      }
    }
  };

  const busy = work.busy !== null;
  const icon = { merge: "merge", rebase: "rebase", pick: "pick", revert: "revert" }[action] as IconName;
  const buttonsOf = (isDetached: boolean) => (
    <>
      {isDetached && (
        <button
          type="button"
          className="button button-outline"
          aria-disabled={busy}
          onClick={() => !busy && onCreateBranch()}
        >
          Create branch…
        </button>
      )}
      <button type="button" className="button button-primary" aria-disabled={busy} onClick={() => !busy && void run()}>
        {!isDetached && <Icon name={icon} size={14} />}
        {busy ? "Working…" : words.title}
      </button>
    </>
  );
  const noBranch = (
    <Caution>No branch is current, so the new commit will not belong to one. Create a branch first to keep it.</Caution>
  );

  if (review.kind === "needsParent") {
    const { target, parents, more } = review;
    return (
      <Dialog
        key="parent"
        title={`${words.title} which side of this merge?`}
        locked={work.busy === "changing"}
        buttons={buttonsOf(branch === null)}
        onClose={onClose}
      >
        <CommitChip hash={target.hash} subject={target.subject} />
        <fieldset className="scope">
          <legend>
            {action === "revert" ? "Undo on" : "Copy to"} {current}
          </legend>
          {choicesOf(parents, more).map((each) => (
            <label key={each.mainline} className="option">
              <input
                type="radio"
                name={groupId}
                checked={mainline === each.mainline}
                disabled={busy}
                onChange={() => setMainline(each.mainline)}
              />
              <span>
                What {each.added} added
                <span className="option-note">
                  {action === "revert" ? "Goes back to" : "Compared with"} {each.base}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        {branch === null && noBranch}
      </Dialog>
    );
  }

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
  /** Where the commit is, when a branch ends there. */
  const home = nameAt(state, commit) === commit.slice(0, 7) ? null : nameAt(state, commit);
  const onOrigin = review.onRemote && onRemoteOf(review.onRemote.name, state.remotes);
  return (
    <Dialog
      key="ready"
      title={title}
      locked={work.busy === "changing"}
      buttons={buttonsOf(isDetached)}
      onClose={onClose}
    >
      {action === "merge" || action === "rebase" ? (
        <CommitList
          // The title does not name the target on a detached HEAD.
          title={`${action === "merge" ? "Adds" : "Moves"} ${countOf(review.commitCount)}${isDetached ? ` from ${name}` : ""}`}
          list={{ commits: review.commits, total: review.commitCount }}
          noteOf={({ author, onRemote }) =>
            action === "merge" ? author : onRemote && onOrigin ? `on ${onOrigin}` : ""
          }
          more="And"
        />
      ) : (
        <>
          <CommitChip hash={review.target.hash} subject={review.target.subject} />
          <p>
            <Words
              text={
                action === "pick"
                  ? `A copy of this commit is added to ${branch === null ? "HEAD" : "your current branch"}. The original stays ${home ? `on ${home}` : "where it is"}.`
                  : `A new commit on ${current} undoes these changes. The original stays in the history.`
              }
            />
          </p>
        </>
      )}
      {action === "merge" && !review.fastForward && !isDetached && (
        <p className="dialog-note">Both branches have new commits, so Git makes a merge commit.</p>
      )}
      {review.flattensMerges !== undefined && (
        <Caution>
          {review.flattensMerges === 1
            ? "1 merge commit goes away. The commits it joined end up in one line."
            : `${review.flattensMerges} merge commits go away. The commits they joined end up in one line.`}
        </Caution>
      )}
      {review.onRemote && (
        <Caution>
          {alreadyOn(review.onRemote.count, review.commitCount)} already on {onOrigin}, so the next push will need a
          force push.
        </Caution>
      )}
      {action === "rebase" && review.flattensMerges === undefined && (
        <p className="dialog-note">Other branches stay where they are.</p>
      )}
      {isDetached && noBranch}
      {review.fastForward && (
        <fieldset className="scope">
          <legend>How to merge</legend>
          <label className="option">
            <input type="radio" name={groupId} checked={!noFf} disabled={busy} onChange={() => setNoFf(false)} />
            <span>
              Fast-forward
              <span className="option-note">
                {current} moves to {name}, with no extra commit
              </span>
            </span>
          </label>
          <label className="option">
            <input type="radio" name={groupId} checked={noFf} disabled={busy} onChange={() => setNoFf(true)} />
            <span>
              Always create a merge commit
              <span className="option-note">The merge stays visible in the graph</span>
            </span>
          </label>
        </fieldset>
      )}
    </Dialog>
  );
}

const countOf = (count: number) => (count === 1 ? "1 commit" : `${count.toLocaleString("en-US")} commits`);

/** The remote of a remote branch such as `origin/main`. The name of a remote can contain `/`. */
function onRemoteOf(branch: string, remotes: string[]): string {
  return remotes.find((remote) => branch.startsWith(`${remote}/`)) ?? branch;
}

function alreadyOn(count: number, all: number): string {
  if (all === 1) return "It is";
  if (count === all) return `All ${all} are`;
  return count === 1 ? "1 of them is" : `${count} of them are`;
}

/** What `Blocked` says, as a message for when the dialog was closed in the meantime. */
function refusalOf(
  review: Extract<HistoryReview, { kind: "dirty" | "ignored" | "noIdentity" | "detachedRebase" | "needsParent" }>,
  { action }: Words,
): Problem {
  const title = `The ${action} did not start`;
  const textOf = (reason: string) => `${reason} Nothing was changed.`;
  switch (review.kind) {
    case "dirty":
      return { title, text: textOf("These files have uncommitted changes."), files: review.files };
    case "ignored":
      return { title, text: textOf("Git would overwrite these ignored files."), files: review.files };
    case "noIdentity":
      return { title, text: textOf("This repository has no user name or email to put on a commit.") };
    case "detachedRebase":
      return { title, text: textOf("Rebase needs a current branch.") };
    case "needsParent":
      return { title, text: textOf("This is a merge commit, and a side of it has to be chosen first.") };
    default: {
      const _exhaustive: never = review;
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
  review: Exclude<HistoryReview, { kind: "ready" | "needsParent" | "busy" | "moved" }>;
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
  // A rebase also writes the commits that it moves, and a revert what was there before.
  const adds = words.kind === "merge" || words.kind === "cherryPick";
  switch (review.kind) {
    case "dirty":
      return (
        <Dialog
          key={review.kind}
          title="Stash your changes first"
          buttons={
            <button type="button" className="button button-primary" onClick={onStash}>
              <Icon name="stash" size={14} />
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
        <Dialog
          key={review.kind}
          title={`${adds ? name : words.doing} would overwrite ignored files`}
          closeLabel="Close"
          onClose={onClose}
        >
          <p>
            Git ignores your copies of these files, but{" "}
            {adds ? `${name} adds them` : `the ${words.action} writes there`}. Move or rename yours, then {words.action}{" "}
            again. Nothing was changed.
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
              <Icon name="settings" size={14} />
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
    case "detachedRebase":
      return cannot("Rebase needs a current branch.");
    default: {
      const _exhaustive: never = review;
      return _exhaustive;
    }
  }
}
