import { useState } from "react";
import type { RemoteTags, RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { useDialogWork, type Problem } from "../state/dialogWork";
import { defaultRemote } from "../state/labels";
import { withTag, type ToastMessage } from "../state/refresh";
import { findAgain, isListCut, liveUpstream, nameOf, remoteBranchOf, remoteOf, type Action } from "../state/targets";
import { CreateDialog, RenameDialog } from "./CreateDialog";
import { DeleteBranchDialog, DeleteRemoteBranchDialog, DeleteTagDialog } from "./DeleteDialog";
import HistoryDialog from "./HistoryDialog";
import { OpenWorktreeDialog, SwitchDialog, UpdateDialog } from "./MoveDialogs";
import ProblemDialog from "./ProblemDialog";
import PushDialog from "./PushDialog";
import { StashApplyDialog, StashBranchDialog, StashDropDialog, StashSaveDialog } from "./StashDialogs";

type Props = {
  host: PanelHost;
  /** The one that was open when the action was chosen. Every request goes there. */
  workspaceId: string;
  state: RepoState;
  /** The tags of the default remote, missing until they have been read. */
  remoteTags: RemoteTags | undefined;
  action: Action;
  subjectOf(hash: string): string | undefined;
  /** The repository may have changed. */
  onChanged(): void;
  /** Fetches all remotes. */
  onRefresh(): void;
  /** Goes to where a remote can be added. */
  onAddRemote(): void;
  /** Something new is known about the tags of a remote. */
  onRemoteTags(remote: string, change: (known?: RemoteTags) => RemoteTags): void;
  say(toast: ToastMessage): void;
  onSettings(): void;
  onStash(): void;
  onStopped(problem?: Problem): void;
  onCreateBranch(): void;
  /** A merge has made this commit. */
  onMerged(commit: string): void;
  onOffer(next: "stash" | "merge" | "rebase" | "resolve"): void;
  onClose(): void;
};

/** The dialog of an action, and the problem that it ran into. */
export default function RefDialog(props: Props) {
  const { host, workspaceId, subjectOf, onChanged, onRefresh, onAddRemote, onRemoteTags, say, onClose } = props;
  const { onSettings, onStash, onStopped, onCreateBranch, onMerged, onOffer } = props;
  const work = useDialogWork({ onChanged, say, onClose });
  // What the user looks at stays as it is until they review it again, also when the graph behind it changes.
  const [seen, setSeen] = useState({ action: props.action, state: props.state, remoteTags: props.remoteTags });
  const { action, state, remoteTags } = seen;
  const common = { host, workspaceId, work, onClose };

  /** Asks the remote and the repository again, and starts the dialog anew with what they say. */
  async function review(): Promise<void> {
    if (action.kind !== "delete") return;
    const { target } = action;
    const asked = remoteOf(target, state);
    const failed = (text: string, detail?: string) =>
      work.fail({ title: "Could not review again", text, detail, next: "review" });
    let tags = remoteTags;
    if (asked) {
      const fetched = await work.read(host.request("remote.fetch", { workspaceId, remote: asked }));
      onChanged();
      if (!fetched.ok) return failed(fetched.error.message, fetched.error.detail);
      const read = fetched.value.remoteTags;
      if (read.ok) onRemoteTags(asked, () => read.value);
      if (target.kind === "tag") tags = read.ok ? read.value : undefined;
    }
    const read = await work.read(host.request("repo.state", { workspaceId }));
    if (!read.ok) return failed(read.error.message, read.error.detail);
    const fresh = read.value;
    const found = findAgain(target, fresh);
    if (!found && isListCut(target, fresh)) {
      return failed(`This repository has too many branches or tags to find ${nameOf(target)} among them.`);
    }
    if (!found) {
      return work.fail({ title: `${nameOf(target)} does not exist anymore`, text: "There is nothing left to delete." });
    }
    setSeen({ action: { kind: "delete", target: found }, state: fresh, remoteTags: tags });
    work.restart();
  }

  if (action.kind === "push") {
    return (
      <PushDialog
        {...common}
        state={state}
        target={action.target}
        retry={action.retry}
        onChanged={onChanged}
        onRefresh={onRefresh}
        onAddRemote={onAddRemote}
        onRemoteTags={onRemoteTags}
      />
    );
  }

  const move = { ...common, state, onOffer };
  switch (action.kind) {
    case "switch":
      return <SwitchDialog {...move} target={action.target} />;
    case "update":
      return <UpdateDialog {...move} target={action.target} />;
    case "openWorktree":
      return <OpenWorktreeDialog {...move} path={action.path} />;
    case "history":
      return (
        <HistoryDialog
          {...common}
          state={state}
          action={action.action}
          commit={action.commit}
          name={action.name}
          targetRef={action.ref}
          onChanged={onChanged}
          onSettings={onSettings}
          onStash={onStash}
          onCreateBranch={onCreateBranch}
          onMerged={onMerged}
          say={say}
          onStopped={onStopped}
        />
      );
    case "stashSave":
      // It counts what there is now: the offer that led here can be newer than what the panel had read.
      return <StashSaveDialog {...common} state={props.state} onStopped={onStopped} say={say} />;
    case "stashApply":
      return (
        <StashApplyDialog
          {...common}
          state={state}
          entry={action.entry}
          drop={action.drop}
          onStopped={onStopped}
          say={say}
        />
      );
    case "stashDrop":
      return <StashDropDialog {...common} state={state} entry={action.entry} onStopped={onStopped} say={say} />;
    case "stashBranch":
      return <StashBranchDialog {...common} state={state} entry={action.entry} onStopped={onStopped} say={say} />;
    default:
      break;
  }

  if (work.problem) {
    return (
      <ProblemDialog
        problem={work.problem}
        busy={work.busy !== null}
        onNext={(next) => {
          switch (next) {
            case "review":
              return void review();
            case "refresh":
              onClose();
              return onRefresh();
            case "stash":
            case "resolve":
              // Create and switch offers these.
              return onOffer(next);
            case "push":
            case "review force push":
            case "open workspace":
            case "merge":
            case "rebase":
            case "settings":
            case "open file":
              // Only other dialogs offer these.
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

  switch (action.kind) {
    case "createBranch":
    case "createTag":
      return (
        <CreateDialog
          {...common}
          state={state}
          kind={action.kind === "createTag" ? "tag" : "branch"}
          commit={action.commit}
          subject={subjectOf(action.commit)}
          onRemoteTags={onRemoteTags}
          onNotPushed={(target, remote) => setSeen({ ...seen, action: { kind: "push", target, retry: { remote } } })}
        />
      );
    case "rename": {
      // The list can leave out remote branches, but not upstreams.
      const kept = liveUpstream(state, action.name) ?? remoteBranchOf(state, action.name);
      return (
        <RenameDialog
          {...common}
          state={state}
          name={action.name}
          remoteName={kept && `${kept.remote}/${kept.branch}`}
        />
      );
    }
    case "delete":
      break;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }

  const { target } = action;
  switch (target.kind) {
    case "branch":
      return (
        <DeleteBranchDialog {...common} state={state} name={target.name} commit={target.commit} subjectOf={subjectOf} />
      );
    case "remoteBranch":
      return (
        <DeleteRemoteBranchDialog
          {...common}
          remoteBranch={target}
          subject={subjectOf(target.commit)}
          local={null}
          hasLocal={state.branches.some(({ name }) => name === target.branch)}
          lost={null}
        />
      );
    case "tag": {
      const onRemote = remoteTags?.tags.find(({ name }) => name === target.name)?.objectId;
      return (
        <DeleteTagDialog
          {...common}
          tag={{ name: target.name, objectId: target.objectId }}
          remote={defaultRemote(state)}
          remoteId={onRemote ?? (remoteTags && !remoteTags.truncated ? null : undefined)}
          onRemoteId={(remote, objectId) => onRemoteTags(remote, (known) => withTag(known, target.name, objectId))}
        />
      );
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}
