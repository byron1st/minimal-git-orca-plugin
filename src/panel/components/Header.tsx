import type { ReactNode, Ref } from "react";
import type { RepoInfo, RepoState } from "../../protocol";
import { busyNote } from "../state/operation";
import { lacksUpstream, updateOf } from "../state/targets";
import { capitalize } from "../text";
import Icon from "./Icon";

/** Opens the settings screen. */
export function SettingsButton({ ref, onOpen }: { ref: Ref<HTMLButtonElement>; onOpen(): void }) {
  return (
    <button ref={ref} type="button" className="icon-button" aria-label="Repository settings" onClick={onOpen}>
      <Icon name="settings" />
    </button>
  );
}

/** The repository name, the host when it is another machine, and the buttons. */
export function RepoBar({ repo, children }: { repo: Pick<RepoInfo, "name" | "host">; children?: ReactNode }) {
  return (
    <header className="repo-bar">
      <h1 className="ellipsis" title={repo.name}>
        {repo.name}
      </h1>
      {repo.host !== null && (
        <span className="repo-host">
          <Icon name="host" size={12} />
          <span className="ellipsis">{repo.host}</span>
        </span>
      )}
      <span className="repo-actions">{children}</span>
    </header>
  );
}

type BranchBarProps = {
  state: RepoState;
  /** These two are for the current branch, and the third one for when there is none. */
  onUpdate(): void;
  onPush(): void;
  onCreateBranch(): void;
  /** Goes to where the upstream of the current branch can be set. */
  onSetUpstream(): void;
};

/** Where HEAD is, and how that differs from the remote. */
export function BranchBar({ state, onUpdate, onPush, onCreateBranch, onSetUpstream }: BranchBarProps) {
  const { title, summary } = describeHead(state);
  const blocked = busyNote(state);
  const noUpdate = blocked ?? (state.head.kind === "branch" ? updateOf(state, state.head.name).reason : undefined);
  return (
    <div className="branch-bar">
      <div className="branch-text">
        <div className="branch-name">
          <Icon name="branch" size={14} />
          <span className="ellipsis" title={title}>
            {title}
          </span>
        </div>
        <div className="branch-summary">
          <span className="ellipsis">{summary}</span>
          {state.head.kind === "branch" && lacksUpstream(state, state.head.name) && (
            <button type="button" className="link-button" aria-label="Set upstream" onClick={onSetUpstream}>
              Set
            </button>
          )}
        </div>
      </div>
      {state.head.kind === "detached" && (
        <button type="button" className="button button-outline" onClick={onCreateBranch}>
          <Icon name="branch" size={14} />
          <span>Create branch…</span>
        </button>
      )}
      {state.head.kind === "branch" && (
        <>
          <button
            type="button"
            className="button button-outline"
            aria-disabled={noUpdate !== undefined}
            title={noUpdate}
            onClick={() => noUpdate === undefined && onUpdate()}
          >
            <Icon name="download" size={14} />
            <span>Update</span>
          </button>
          <button type="button" className="button button-primary" onClick={onPush}>
            <Icon name="upload" size={14} />
            <span>Push</span>
          </button>
        </>
      )}
    </div>
  );
}

function describeHead({ head, branches }: RepoState): { title: string; summary: string } {
  if (head.kind === "detached") {
    return { title: `Detached at ${head.commit.slice(0, 7)}`, summary: "No branch is current" };
  }
  if (head.kind === "unborn") return { title: head.name, summary: "No commits yet" };

  const branch = branches.find(({ name }) => name === head.name);
  // The list leaves out old branches when there are too many.
  if (!branch) return { title: head.name, summary: `At ${head.commit.slice(0, 7)}` };
  const { upstream } = branch;
  if (!upstream) return { title: head.name, summary: "No upstream branch" };
  // Git calls the upstream of a branch that follows another local branch `.`.
  const target = upstream.remote === "." ? upstream.branch : upstream.remote;
  if (upstream.gone) return { title: head.name, summary: `The upstream branch is gone from ${target}` };
  const push = upstream.ahead > 0 ? `${upstream.ahead} to push` : null;
  const pull = upstream.behind > 0 ? `${upstream.behind} behind ${target}` : `up to date with ${target}`;
  const summary = push ? `${push}, ${pull}` : pull;
  return { title: head.name, summary: capitalize(summary) };
}
