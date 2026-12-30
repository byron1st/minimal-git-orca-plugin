import type { SwitchTarget } from "../../protocol";
import { useStart, type Problem } from "../state/dialogWork";
import {
  branchOf,
  nameOfTarget,
  openElsewhere,
  openWorktree,
  switchTo,
  updateBranch,
  type MoveContext,
} from "../state/move";
import { sourceOf, worktreeOf, type UpdateTarget } from "../state/targets";
import Dialog from "./Dialog";
import ProblemDialog from "./ProblemDialog";

/** Switches to a branch at once, and to a tag or a commit after a warning that no branch is current then. */
export function SwitchDialog({ target, ...context }: MoveContext & { target: SwitchTarget }) {
  const { state, work, onClose } = context;
  const branch = branchOf(target);
  const run = () => showProblem(context, switchTo(context, target));
  useStart(branch !== null, () => {
    const elsewhere = branch !== null && worktreeOf(state, branch);
    if (!elsewhere) return void run();
    work.fail(openElsewhere(branch, elsewhere.path, elsewhere.prunable));
  });

  if (work.problem) return <MoveProblem {...context} problem={work.problem} />;
  if (branch !== null) return <Working title={`Switch to ${branch}`} text="Switching…" onClose={onClose} />;
  const isBusy = work.busy !== null;
  return (
    <Dialog
      title={`Check out ${nameOfTarget(target)} without a branch?`}
      closeLabel={isBusy ? "Close" : "Cancel"}
      buttons={
        <button
          type="button"
          className="button button-primary"
          aria-disabled={isBusy}
          onClick={() => void (!isBusy && run())}
        >
          {isBusy ? "Checking out…" : "Check out"}
        </button>
      }
      onClose={onClose}
    >
      <p>
        Your files change to this {target.kind} and no branch is current (detached HEAD). Create a branch first if you
        plan to commit.
      </p>
    </Dialog>
  );
}

export function UpdateDialog({ target, ...context }: MoveContext & { target: UpdateTarget }) {
  const { state, work, onClose } = context;
  const { name, upstream } = target;
  useStart(true, () => {
    const elsewhere = worktreeOf(state, name);
    if (!elsewhere) return void showProblem(context, updateBranch(context, target));
    work.fail(openElsewhere(name, elsewhere.path, elsewhere.prunable));
  });
  if (work.problem) return <MoveProblem {...context} problem={work.problem} />;
  return <Working title={`Update ${name}`} text={`Updating from ${sourceOf(upstream)}…`} onClose={onClose} />;
}

/** Goes to a worktree that the user has already chosen. */
export function OpenWorktreeDialog({ path, ...context }: MoveContext & { path: string }) {
  const { work, onClose } = context;
  useStart(true, () => void showProblem(context, openWorktree(context, path)));
  if (work.problem) return <MoveProblem {...context} problem={work.problem} />;
  return <Working title="Open workspace" text="Looking for the workspace…" onClose={onClose} />;
}

/** It can be closed: the work goes on, and a message tells how it ended. */
export function Working({ title, text, onClose }: { title: string; text: string; onClose(): void }) {
  return (
    <Dialog key="working" title={title} closeLabel="Close" onClose={onClose}>
      <p role="status">{text}</p>
    </Dialog>
  );
}

/** What went wrong. A branch that is in use leads to its worktree. */
function MoveProblem({ problem, ...context }: MoveContext & { problem: Problem }) {
  const { path } = problem;
  return (
    <ProblemDialog
      problem={problem}
      busy={context.work.busy !== null}
      onNext={(next) => {
        if (next === "open workspace" && path !== undefined) {
          void showProblem(context, openWorktree(context, path));
          return;
        }
        if (next === "stash" || next === "merge" || next === "rebase" || next === "resolve") context.onOffer?.(next);
      }}
      onClose={context.onClose}
    />
  );
}

async function showProblem({ work }: MoveContext, result: Promise<Problem | null>): Promise<void> {
  const problem = await result;
  if (problem) work.fail(problem);
}
