import { useId, useState } from "react";
import type { DeleteInput, LostCommits, LostInput, RefAt, RemoteBranch, RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, type DialogWork, type Problem } from "../state/dialogWork";
import { liveUpstream, remoteBranchOf } from "../state/targets";
import Dialog, { CommitChip } from "./Dialog";

type Scope = "here" | "remote" | "both";

type Common = { host: PanelHost; workspaceId: string; work: DialogWork; onClose(): void };

/** Reads what the deletion of these branches would lose. null after a failure, which the dialog then shows. */
async function readLost(
  { host, workspaceId, work }: Common,
  { local, remoteBranch }: Omit<LostInput, "workspaceId">,
): Promise<LostCommits | null> {
  const lost = await work.read(host.request("branch.lost", { workspaceId, local, remoteBranch }));
  if (lost.ok) return lost.value;
  const { error } = lost;
  const name = local?.name ?? remoteBranch?.branch ?? "";
  work.fail(
    error.code === "lease_stale"
      ? changedProblem(name, error.message)
      : { title: `Could not delete ${name}`, text: error.message, detail: error.detail },
  );
  return null;
}

/** Deletes what the user confirmed, and tells what came of it. `onGone` is called when the remote does not have it now. */
async function deleteRef(
  { host, workspaceId, work }: Common,
  input: Omit<DeleteInput, "workspaceId">,
  onGone?: () => void,
): Promise<void> {
  const { local, remote } = input;
  const name = local?.name ?? remote?.name ?? "";
  const remoteName = remote?.remote;
  const target = local || !remote ? name : `${name} from ${remote.remote}`;
  const deleted = await work.change(host.request("ref.delete", { workspaceId, ...input }));
  if (!deleted.ok) {
    const { error } = deleted;
    if (error.code !== "lease_stale") {
      return work.fail(
        describeFailure(error, { action: `delete ${target}`, done: `deleted ${target}`, remote: remoteName }),
      );
    }
    return work.fail(changedProblem(local ? name : (remoteName ?? name), error.message));
  }
  if (remote) onGone?.();
  switch (deleted.value.kind) {
    case "deleted":
      return work.finish(
        local && remote ? `Deleted ${name} here and from ${remote.remote}` : `Deleted ${target}`,
        deleted.value.warning,
      );
    case "notOnRemote":
      return work.fail(notOnRemote(remoteName ?? "", remote?.name ?? name));
    case "keptHere": {
      const { message, detail, unsettled } = deleted.value.error;
      return work.fail(
        unsettled
          ? {
              title: `${remoteName} deleted ${name}, but this machine may not have`,
              text: `${message} It is not known whether ${name} is deleted here too.`,
              detail,
            }
          : { title: `${remoteName} deleted ${name}, but this machine did not`, text: message, detail },
      );
    }
    default: {
      const _exhaustive: never = deleted.value;
      return _exhaustive;
    }
  }
}

/** Only for when nothing was deleted at all. */
function changedProblem(who: string, text: string): Problem {
  return { title: `${who} changed while you were reviewing`, text: `${text} Nothing was deleted.`, next: "review" };
}

function notOnRemote(remote: string, name: string): Problem {
  return {
    title: `${remote} does not have ${name}`,
    text: "Nothing was deleted. Refresh to bring this list up to date.",
    next: "refresh",
  };
}

type Option = { scope: Scope; text: string; note: string; disabled?: boolean };

type ScopeChoiceProps = {
  options: Option[];
  value: Scope;
  /** While a request is on its way: it is about the choice as it was. */
  locked: boolean;
  onChange(scope: Scope): void;
};

function ScopeChoice({ options, value, locked, onChange }: ScopeChoiceProps) {
  const name = useId();
  return (
    <fieldset className="scope">
      <legend>Delete from</legend>
      {options.map(({ scope, text, note, disabled }) => (
        <label key={scope} className="option">
          <input
            type="radio"
            name={name}
            checked={scope === value}
            disabled={disabled || locked}
            onChange={() => onChange(scope)}
          />
          <span>
            {text}
            <span className="option-note">{note}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function DeleteButton({ text, work, onClick }: { text: string; work: DialogWork; onClick(): void }) {
  return (
    <button
      type="button"
      className="button button-danger"
      aria-disabled={work.busy !== null}
      onClick={() => work.busy === null && onClick()}
    >
      {work.busy === "changing" ? "Deleting…" : text}
    </button>
  );
}

type BranchProps = Common & {
  /** As it was when the dialog opened. What it shows is what gets deleted. */
  state: RepoState;
  name: string;
  commit: string;
  subjectOf(hash: string): string | undefined;
};

export function DeleteBranchDialog(props: BranchProps) {
  const { host, workspaceId, state, name, commit, subjectOf, work, onClose } = props;
  const remoteBranch = remoteBranchOf(state, name);
  const checkout = state.worktrees.find(({ branch }) => branch === name);
  const [scope, setScope] = useState<Scope>(checkout && remoteBranch ? "remote" : "here");
  const [confirming, setConfirming] = useState<{ lost: LostCommits } | null>(null);
  const local: RefAt = { name, objectId: commit };

  if (checkout && !remoteBranch) {
    return (
      <Dialog title={`${name} cannot be deleted`} closeLabel="Close" onClose={onClose}>
        <p>{checkedOutIn(checkout)}. Git keeps a branch that a worktree uses.</p>
      </Dialog>
    );
  }

  if (remoteBranch && scope !== "here" && confirming) {
    return (
      <DeleteRemoteBranchDialog
        {...{ host, workspaceId, work, onClose, remoteBranch }}
        subject={subjectOf(remoteBranch.commit)}
        local={scope === "both" ? local : null}
        hasLocal
        lost={confirming.lost}
      />
    );
  }
  if (confirming) {
    const { lost } = confirming;
    const isOne = lost.total === 1;
    return (
      <Dialog
        key="lost"
        title={`${countCommits(lost.total)} ${isOne ? "is" : "are"} only on this branch`}
        locked={work.busy === "changing"}
        buttons={
          <DeleteButton
            text={`Delete branch and commit${isOne ? "" : "s"}`}
            work={work}
            onClick={() => void deleteRef(props, { kind: "branch", local, remote: null })}
          />
        }
        onClose={onClose}
      >
        <p>
          No other branch, remote branch or tag contains {isOne ? "it" : "them"}. Deleting {name} leaves{" "}
          {isOne ? "it" : "them"} without a name.
        </p>
        <LostList name={name} lost={lost} />
      </Dialog>
    );
  }

  async function next(): Promise<void> {
    const goesHere = scope === "remote" ? null : local;
    const lost = await readLost(props, { local: goesHere, remoteBranch: scope === "here" ? null : remoteBranch });
    if (!lost) return;
    if (scope !== "here" || lost.total > 0) return setConfirming({ lost });
    await deleteRef(props, { kind: "branch", local, remote: null });
  }

  const note = checkout && checkedOutIn(checkout);
  return (
    <Dialog
      key="choose"
      title={`Delete ${name}?`}
      locked={work.busy === "changing"}
      buttons={<DeleteButton text="Delete…" work={work} onClick={() => void next()} />}
      onClose={onClose}
    >
      {remoteBranch ? (
        <ScopeChoice
          value={scope}
          locked={work.busy !== null}
          onChange={setScope}
          options={[
            {
              scope: "here",
              text: "This machine only",
              note: note ?? `${remoteBranch.remote} keeps its branch`,
              disabled: checkout !== undefined,
            },
            {
              scope: "remote",
              text: `${remoteBranch.remote} only`,
              note: "The local branch stays",
            },
            {
              scope: "both",
              text: "Both",
              note: note ?? `${remoteBranch.remote} first, then this machine`,
              disabled: checkout !== undefined,
            },
          ]}
        />
      ) : (
        <p>Only the branch on this machine is deleted.{whatStays(state, name)}</p>
      )}
    </Dialog>
  );
}

/** What is known about the remote when it has no branch of this name to offer. */
function whatStays(state: RepoState, name: string): string {
  const upstream = liveUpstream(state, name);
  const stays = upstream ? ` ${upstream.remote}/${upstream.branch} stays.` : "";
  if (!state.remoteBranchesTruncated || upstream?.branch === name) return stays;
  return `${stays} There are too many remote branches to list them all, so it is not known whether one has this name.`;
}

const checkedOutIn = ({ path, current, prunable }: RepoState["worktrees"][number]) =>
  current ? "Checked out here" : `Checked out in ${path}${prunable ? ", a folder that is gone" : ""}`;

type RemoteBranchProps = Common & {
  remoteBranch: RemoteBranch;
  subject: string | undefined;
  /** Deleted too. */
  local: RefAt | null;
  hasLocal: boolean;
  /** The commits that would then have no name. null when they are not read yet. */
  lost: LostCommits | null;
};

export function DeleteRemoteBranchDialog(props: RemoteBranchProps) {
  const { work, remoteBranch, subject, local, hasLocal, onClose } = props;
  const [lost, setLost] = useState(props.lost);
  const { remote, branch, commit } = remoteBranch;

  async function confirm(): Promise<void> {
    if (!lost) {
      const found = await readLost(props, { local, remoteBranch });
      if (!found) return;
      // The dialog lists them now, and waits for a second click.
      if (found.total > 0) return setLost(found);
    }
    await deleteRef(props, { kind: "branch", local, remote: { remote, name: branch, objectId: commit } });
  }

  return (
    <Dialog
      key={lost ? "remote, read" : "remote"}
      title={`Delete this branch from ${remote}${local ? " and here" : ""}?`}
      locked={work.busy === "changing"}
      buttons={
        <DeleteButton
          text={local ? `Delete from ${remote} and here` : `Delete from ${remote}`}
          work={work}
          onClick={() => void confirm()}
        />
      }
      onClose={onClose}
    >
      <p>
        Everyone who uses {remote} loses {branch}.{local && " Your local branch is deleted after that."}
        {!local && hasLocal && " Your local branch stays."}
      </p>
      <CommitChip hash={commit} subject={subject} />
      <p className="dialog-note">Stops if someone has pushed since this commit.</p>
      {lost && lost.total > 0 && (
        <>
          <p>This leaves {countCommits(lost.total)} without a name.</p>
          <LostList name={local ? branch : `${remote}/${branch}`} lost={lost} />
        </>
      )}
    </Dialog>
  );
}

function LostList({ name, lost: { commits, total } }: { name: string; lost: LostCommits }) {
  return (
    <div className="commit-list">
      <h3 className="ellipsis">Only on {name}</h3>
      {/* It can scroll, so the keyboard has to reach it. */}
      <ul tabIndex={0} aria-label={`Commits only on ${name}`}>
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
      </ul>
    </div>
  );
}

const countCommits = (count: number) => (count === 1 ? "1 commit" : `${count.toLocaleString("en-US")} commits`);

type TagProps = Common & {
  tag: RefAt;
  /** null when there is none. */
  remote: string | null;
  /** The tag object on the remote: null when it has no such tag, undefined when that is not known. */
  remoteId: string | null | undefined;
  /** The remote has told where its tag is now. */
  onRemoteId(remote: string, objectId: string | null): void;
};

export function DeleteTagDialog(props: TagProps) {
  const { host, workspaceId, tag, remote, onRemoteId, work, onClose } = props;
  const [remoteId, setRemoteId] = useState(props.remoteId);
  const [scope, setScope] = useState<Scope>("here");
  const { name } = tag;
  const isOnRemote = remote !== null && remoteId !== null;
  const differs = typeof remoteId === "string" && remoteId !== tag.objectId;

  async function confirm(): Promise<void> {
    const local = scope === "remote" ? null : tag;
    if (scope === "here" || remote === null) return deleteRef(props, { kind: "tag", local, remote: null });
    let objectId = remoteId;
    if (objectId === undefined) {
      const found = await work.read(host.request("remote.tag", { workspaceId, remote, name }));
      if (!found.ok) {
        const { message, detail } = found.error;
        return work.fail({
          title: `Could not read the tag on ${remote}`,
          text: `${message} Nothing was deleted.`,
          detail,
        });
      }
      objectId = found.value.objectId;
      setRemoteId(objectId);
      onRemoteId(remote, objectId);
      // Another tag than the one the user looks at. The dialog says so now, and waits for a second click.
      if (objectId !== null && objectId !== tag.objectId) return;
    }
    if (objectId === null) return work.fail(notOnRemote(remote, name));
    return deleteRef(props, { kind: "tag", local, remote: { remote, name, objectId } }, () => onRemoteId(remote, null));
  }

  return (
    <Dialog
      key={differs ? "differs" : "choose"}
      title={`Delete tag ${name}?`}
      locked={work.busy === "changing"}
      buttons={<DeleteButton text="Delete tag" work={work} onClick={() => void confirm()} />}
      onClose={onClose}
    >
      {isOnRemote ? (
        <ScopeChoice
          value={scope}
          locked={work.busy !== null}
          onChange={setScope}
          options={[
            { scope: "here", text: "This machine only", note: `${remote} keeps the tag` },
            { scope: "remote", text: `${remote} only`, note: "The local tag stays" },
            { scope: "both", text: "Both", note: `${remote} first, then this machine` },
          ]}
        />
      ) : (
        <p>{remote !== null && `${name} is not on ${remote}. `}Only the tag on this machine is deleted.</p>
      )}
      {differs && (
        <p className="dialog-note dialog-warning" role="alert">
          The tag on {remote} is not the same as here: {remoteId.slice(0, 7)}.
        </p>
      )}
    </Dialog>
  );
}
