import type { AppError, ConflictFile, OperationRead, OperationSummary, RepoState } from "../../protocol";
import type { Problem } from "./dialogWork";

export function busyNote(state: RepoState): string | undefined {
  const { operation } = state;
  if (!operation) return undefined;
  if (operation.kind === "am") return "Finish git am in a terminal first";
  if (operation.kind === "bisect") return "Finish the bisect in a terminal first";
  if (operation.kind === "conflicts") return "Resolve the conflicts first";
  return `Finish the ${nameOfOperation(operation)} first`;
}

/** For an action that found an operation which the dialog did not know of. */
export function busyProblem({ operation }: RepoState): Problem {
  const terminal = operation?.kind === "am" || operation?.kind === "bisect";
  return {
    title: "An operation is in progress",
    text: terminal ? "Finish it in a terminal. Nothing was changed." : "Finish it first. Nothing was changed.",
    ...(terminal ? {} : { next: "resolve" as const }),
  };
}

/** The operations that can be continued and aborted here. */
export type InProgress = Extract<OperationSummary, { kind: "merge" | "rebase" | "cherryPick" | "revert" }>;

export function inProgress(operation: OperationSummary | null): InProgress | null {
  if (!operation || operation.kind === "conflicts" || operation.kind === "am" || operation.kind === "bisect") {
    return null;
  }
  return operation;
}

export function nameOfOperation(operation: Pick<OperationSummary, "kind">): string {
  switch (operation.kind) {
    case "merge":
      return "merge";
    case "rebase":
      return "rebase";
    case "cherryPick":
      return "cherry-pick";
    case "revert":
      return "revert";
    case "conflicts":
      return "conflicts";
    case "am":
      return "git am";
    case "bisect":
      return "bisect";
    default: {
      const _exhaustive: never = operation.kind;
      return _exhaustive;
    }
  }
}

export function titleOfOperation(operation: OperationSummary): string {
  switch (operation.kind) {
    case "merge":
      return "Merge in progress";
    case "rebase":
      return "Rebase in progress";
    case "cherryPick":
      return "Cherry-pick in progress";
    case "revert":
      return "Revert in progress";
    case "conflicts":
      return "Unresolved conflicts";
    case "am":
      return "git am in progress";
    case "bisect":
      return "Bisect in progress";
    default: {
      const _exhaustive: never = operation;
      return _exhaustive;
    }
  }
}

/** The local branch at a commit, the first by name as the worker picks it, or else the short hash. */
export function nameAt({ branches }: RepoState, hash: string): string {
  const [name] = branches.flatMap((branch) => (branch.commit === hash ? [branch.name] : [])).sort();
  return name ?? hash.slice(0, 7);
}

/** Without the branch when HEAD was detached. */
export const rebasing = ({ branch, onto }: Extract<OperationSummary, { kind: "rebase" }>, state: RepoState) =>
  `Rebasing ${branch === null ? "" : `${branch} `}onto ${nameAt(state, onto)}`;

/** What the actions of a menu wait for that an operation dims. */
export function waitNote({ operation }: RepoState): string | undefined {
  if (!operation) return undefined;
  if (operation.kind === "conflicts") return "Dimmed actions wait until the conflicts are resolved.";
  return `Dimmed actions wait until ${operation.kind === "am" ? "" : "the "}${nameOfOperation(operation)} ends.`;
}

export function stripOf(operation: OperationSummary, state: RepoState): string {
  switch (operation.kind) {
    case "merge":
      return `Merging ${nameAt(state, operation.target)}`;
    case "rebase":
      return rebasing(operation, state);
    case "cherryPick":
      // Between two commits there is none to name.
      return operation.commit ? `Cherry-picking ${operation.commit.slice(0, 7)}` : titleOfOperation(operation);
    case "revert":
      return operation.commit ? `Reverting ${operation.commit.slice(0, 7)}` : titleOfOperation(operation);
    case "conflicts":
      return "Unresolved conflicts";
    case "am":
      return "git am in progress";
    case "bisect":
      return "Bisect in progress";
    default: {
      const _exhaustive: never = operation;
      return _exhaustive;
    }
  }
}

/** A side of the conflicts. `place` says where a file is or is not, such as `on develop`. Never "ours" or "theirs". */
export type Side = { name: string; place: string };

export function sidesOf({ summary, ours, theirs }: OperationRead): { ours: Side; theirs: Side } {
  if (!summary || summary.kind === "conflicts") {
    return {
      ours: { name: ours.name, place: "in the current files" },
      theirs: { name: theirs.name, place: "in the incoming files" },
    };
  }
  const sideOf = ({ name, hash, subject }: OperationRead["ours"]): Side => {
    // Without a branch the worker names a commit by hash and subject, which is too long for a button.
    const short = hash?.slice(0, 7);
    const label = short !== undefined && name === `${short} ${subject}` ? short : name;
    return { name: label, place: `on ${label}` };
  };
  if (summary.kind !== "revert" || !summary.commit) return { ours: sideOf(ours), theirs: sideOf(theirs) };
  const before = `before ${summary.commit.slice(0, 7)}`;
  return { ours: sideOf(ours), theirs: { name: before, place: before } };
}

export function kindOfConflict({ kind, binary }: ConflictFile, { ours, theirs }: { ours: Side; theirs: Side }): string {
  // What a revert brings in is a state of the past, where nothing was "deleted" or "added".
  const isPast = theirs.place.startsWith("before ");
  switch (kind) {
    case "bothModified":
      return binary ? "Binary, changed on both sides" : "Changed on both sides";
    case "bothAdded":
      return binary ? "Binary, added on both sides" : "Added on both sides";
    case "deletedByUs":
      return `Deleted ${ours.place}`;
    case "deletedByThem":
      return `${isPast ? "Not there" : "Deleted"} ${theirs.place}`;
    case "addedByUs":
      return `Added ${ours.place}`;
    case "addedByThem":
      return `${isPast ? "Only there" : "Added"} ${theirs.place}`;
    case "bothDeleted":
      return "Deleted on both sides";
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

const NOT_MADE: Record<InProgress["kind"], string> = {
  merge: "The merge commit was not made",
  rebase: "The rebase could not go on",
  cherryPick: "The commit was not made",
  revert: "The commit was not made",
};

/**
 * Git failed, and the operation is still in progress. `verb` is what was run. A skip can have dropped its commit and
 * then failed at the next one, so its title claims neither.
 */
export function stoppedProblem(
  verb: "continue" | "skip" | "abort",
  kind: InProgress["kind"],
  { message: text, detail, files, filesTruncated }: AppError,
): Problem {
  const title =
    verb === "continue"
      ? NOT_MADE[kind]
      : verb === "skip"
        ? `The ${nameOfOperation({ kind })} stopped`
        : `Could not abort the ${nameOfOperation({ kind })}`;
  return { title, text, detail, files, filesTruncated };
}
