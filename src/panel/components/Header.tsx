import type { ReactNode } from "react";
import type { RepoInfo, RepoState } from "../../protocol";
import Icon from "./Icon";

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

/** Where HEAD is, and how that differs from the remote. `onPush` is for the current branch. */
export function BranchBar({ state, onPush }: { state: RepoState; onPush(): void }) {
  const { title, summary } = describeHead(state);
  return (
    <div className="branch-bar">
      <div className="branch-text">
        <div className="branch-name">
          <Icon name="branch" size={14} />
          <span className="ellipsis" title={title}>
            {title}
          </span>
        </div>
        <div className="branch-summary ellipsis">{summary}</div>
      </div>
      {state.head.kind === "branch" && (
        <button type="button" className="button button-primary" onClick={onPush}>
          <Icon name="upload" size={14} />
          Push
        </button>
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
  return { title: head.name, summary: summary.charAt(0).toUpperCase() + summary.slice(1) };
}
