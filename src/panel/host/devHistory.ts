import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type { ConflictFile, HistoryParent, HistoryReview, OperationRead, Result, StashEntry } from "../../protocol";
import { changesAnswers, noChanges, setChanges, type ChangesAnswers, type DevChanges } from "./devChanges";
import type { ServedRepository } from "./devData";

type HistoryRequest =
  | "history.review"
  | "history.merge"
  | "history.rebase"
  | "history.pick"
  | "history.revert"
  | "operation.read"
  | "operation.continue"
  | "operation.skip"
  | "operation.abort"
  | "conflict.resolve"
  | "stash.list"
  | "stash.save"
  | "stash.apply"
  | "stash.drop"
  | "stash.branch";

export type HistoryAnswers = {
  [K in HistoryRequest]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const hoursAgo = (hours: number) => Math.floor(Date.now() / 1000) - hours * 3600;

/** Where the stashes of the design screen start. */
const BASE = { hash: "2e91c05".padEnd(40, "0"), subject: "Return 409 on duplicate order keys" };

/** What a stash brings back. */
const STASHED: DevChanges["unstaged"] = [{ path: "internal/webhook/sender.go", kind: "modified" }];

/** The conflicts of the design screens. An operation with `n` conflicts has the first `n`. */
const CONFLICTS: ConflictFile[] = [
  { path: "internal/webhook/sender.go", kind: "bothModified" },
  { path: "docs/webhooks.md", kind: "deletedByThem" },
  { path: "assets/flow.png", kind: "bothModified", binary: true },
];

/** In-memory merge, rebase, cherry-pick, revert, conflicts, stashes and uncommitted changes for the panel. */
export function historyAnswers(repository: ServedRepository): HistoryAnswers & ChangesAnswers {
  const stashes: StashEntry[] = Array.from({ length: repository.state.stashCount }, (_, index) => ({
    index,
    hash: `${index}`.padEnd(40, "a"),
    message: `WIP on ${repository.state.head.kind === "branch" ? repository.state.head.name : "HEAD"}`,
    branch: repository.state.head.kind === "branch" ? repository.state.head.name : null,
    base: BASE,
    at: hoursAgo(2),
    files: ["internal/webhook/sender.go"],
    fileCount: 1,
  }));
  const operation = repository.state.operation;
  let files =
    operation && operation.kind !== "am" && operation.kind !== "bisect" ? CONFLICTS.slice(0, operation.conflicts) : [];

  /** Two were resolved before the panel was opened, as on the design screens. */
  let resolved = operation?.kind === "merge" ? ["internal/order/store.go", "go.sum"] : [];

  function bump(): void {
    repository.fingerprint += "+";
  }

  const commitAt = (hash: string) => repository.commits.find((each) => each.hash === hash);
  const chipOf = (hash: string) => {
    const commit = commitAt(hash);
    return { hash, subject: commit?.subject ?? hash.slice(0, 7), author: commit?.author ?? "" };
  };
  const branchAt = (hash: string) => repository.state.branches.find((each) => each.commit === hash)?.name ?? null;
  const headCommit = () => (repository.state.head.kind === "unborn" ? "0".repeat(40) : repository.state.head.commit);

  function sideOf(hash: string) {
    const { subject } = chipOf(hash);
    return { name: branchAt(hash) ?? `${hash.slice(0, 7)} ${subject}`, hash, subject };
  }

  /** As that of the worker, it does not change when a file is resolved. */
  function tokenNow(): string {
    const { operation, head } = repository.state;
    return JSON.stringify([head, operation && { ...operation, conflicts: undefined }]);
  }

  function read(): OperationRead {
    const { operation: summary, head, changedFiles } = repository.state;
    const ours = {
      name: head.kind === "branch" ? head.name : "Current files",
      hash: head.kind === "unborn" ? null : head.commit,
      subject: null,
    };
    const incoming = { name: "Incoming files", hash: null, subject: null };
    const base = { token: tokenNow(), summary, files, resolved, ours, theirs: incoming };
    if (summary?.kind === "merge") return { ...base, theirs: sideOf(summary.target) };
    if (summary?.kind === "cherryPick" || summary?.kind === "revert") {
      const current = chipOf(summary.commit);
      const isEmpty = summary.kind === "cherryPick" && summary.conflicts === 0 && changedFiles === 0;
      return { ...base, theirs: sideOf(summary.commit), current, ...(isEmpty && { empty: "already" as const }) };
    }
    if (summary?.kind === "rebase") {
      // The commit of the design screen.
      const current = chipOf("41d0b7a".padEnd(40, "0"));
      const theirs = { ...current, name: `${current.hash.slice(0, 7)} ${current.subject}` };
      return { ...base, ours: sideOf(summary.onto), theirs, current };
    }
    return base;
  }

  /** The commits that `from` has and `without` has not, newest first. */
  function onlyOn(from: string, without: string): typeof repository.commits {
    const ancestorsOf = (start: string) => {
      const found = new Set([start]);
      // Parents come after their children.
      for (const { hash, parents } of repository.commits)
        if (found.has(hash)) parents.forEach((each) => found.add(each));
      return found;
    };
    const [own, others] = [ancestorsOf(from), ancestorsOf(without)];
    return repository.commits.filter(({ hash }) => own.has(hash) && !others.has(hash));
  }

  /** What a merge adds or a rebase moves. */
  function reviewOf(action: "merge" | "rebase", commit: string): HistoryReview {
    const target = chipOf(commit);
    const here = headCommit();
    if (action === "merge") {
      const commits = onlyOn(commit, here);
      if (commits.length === 0) return { kind: "nothing" };
      return {
        kind: "ready",
        target,
        commits: commits.slice(0, 3).map(({ hash }) => chipOf(hash)),
        commitCount: commits.length,
        ...(onlyOn(here, commit).length === 0 && { fastForward: true as const }),
      };
    }
    const range = onlyOn(here, commit);
    const moving = range.filter(({ parents }) => parents.length < 2);
    if (moving.length === 0) return { kind: "nothing" };
    const upstream = repository.state.branches.find((each) => each.commit === here)?.upstream;
    const pushed = repository.state.remoteBranches.find((each) => each.branch === upstream?.branch);
    const local = new Set(
      pushed ? onlyOn(here, pushed.commit).map(({ hash }) => hash) : moving.map(({ hash }) => hash),
    );
    const count = moving.filter(({ hash }) => !local.has(hash)).length;
    const merges = range.length - moving.length;
    return {
      kind: "ready",
      target,
      commits: moving
        .slice(0, 3)
        .map(({ hash }) => ({ ...chipOf(hash), ...(!local.has(hash) && { onRemote: true as const }) })),
      commitCount: moving.length,
      ...(pushed && count > 0 && { onRemote: { name: `${pushed.remote}/${pushed.branch}`, count } }),
      ...(merges > 0 && { flattensMerges: merges }),
    };
  }

  function finish(): void {
    repository.state = { ...repository.state, operation: null };
    setChanges(repository, noChanges());
    files = [];
    resolved = [];
    bump();
  }

  /** Runs a step of the operation that `token` stands for. */
  function step(token: string) {
    if (!repository.state.operation) return ok({ kind: "nothing" as const });
    if (token !== tokenNow()) return ok({ kind: "moved" as const });
    finish();
    return ok({ kind: "done" as const });
  }

  function parentOf(hash: string): HistoryParent {
    return { hash, subject: chipOf(hash).subject, name: branchAt(hash) };
  }

  const done = async () => ok({ kind: "done" as const, commit: headCommit() });

  return {
    ...changesAnswers(repository, read),
    async "history.review"({ action, commit, mainline }) {
      const target = chipOf(commit);
      const [first, second] = commitAt(commit)?.parents ?? [];
      if (action === "rebase" && repository.state.head.kind !== "branch") return ok({ kind: "detachedRebase" });
      if (repository.state.operation) return ok({ kind: "busy" });
      if ((action === "pick" || action === "revert") && second !== undefined && !mainline) {
        return ok({ kind: "needsParent", target, parents: [parentOf(first), parentOf(second)] });
      }
      const review: HistoryReview =
        action === "merge" || action === "rebase"
          ? reviewOf(action, commit)
          : { kind: "ready", target, commits: [target], commitCount: 1 };
      const isDetached = review.kind === "ready" && repository.state.head.kind === "detached";
      return ok(isDetached ? { ...review, detached: true } : review);
    },
    "history.merge": done,
    "history.rebase": done,
    "history.pick": done,
    "history.revert": done,
    async "operation.read"() {
      return ok(read());
    },
    async "operation.continue"({ token }) {
      return files.length > 0 ? ok({ kind: "unresolved" }) : step(token);
    },
    async "operation.skip"({ token }) {
      // Git has no `merge --skip`.
      if (repository.state.operation?.kind === "merge") return ok({ kind: "nothing" });
      return step(token);
    },
    async "operation.abort"({ token }) {
      return step(token);
    },
    async "conflict.resolve"({ path, token }) {
      if (token !== tokenNow() || !files.some((file) => file.path === path)) return ok({ kind: "moved" });
      files = files.filter((file) => file.path !== path);
      resolved = [...resolved, path].sort();
      const summary = repository.state.operation;
      // Without an operation there is nothing left once the last conflict is resolved.
      if (summary?.kind === "conflicts" && files.length === 0) {
        finish();
        return ok({ kind: "done" });
      }
      if (summary && summary.kind !== "am" && summary.kind !== "bisect") {
        repository.state = { ...repository.state, operation: { ...summary, conflicts: files.length } };
        const { changes } = repository;
        setChanges(repository, { ...changes, staged: [...changes.staged, { path, kind: "modified" }] });
      }
      bump();
      return ok({ kind: "stopped" });
    },
    async "stash.list"() {
      return ok({ entries: stashes.map((entry, index) => ({ ...entry, index })) });
    },
    async "stash.save"({ message, includeUntracked }) {
      const { operation, changedFiles, untrackedFiles, head } = repository.state;
      if (operation) return ok({ kind: "busy" });
      const untracked = includeUntracked ? [] : repository.changes.untracked;
      const left = includeUntracked ? 0 : untrackedFiles;
      if (changedFiles === left) return ok({ kind: "nothing" });
      stashes.unshift({
        index: 0,
        hash: "b".repeat(40),
        message: message || "WIP",
        branch: head.kind === "branch" ? head.name : null,
        base: chipOf(headCommit()),
        at: hoursAgo(0),
        files: ["internal/webhook/sender.go"],
        fileCount: 1,
      });
      repository.state = { ...repository.state, stashCount: stashes.length };
      setChanges(repository, { ...noChanges(), untracked });
      bump();
      return ok({ kind: "done" });
    },
    async "stash.apply"({ index, hash, drop }) {
      if (repository.state.operation) return ok({ kind: "busy" });
      const entry = stashes[index];
      if (!entry || entry.hash !== hash) return ok({ kind: "moved" });
      if (drop) stashes.splice(index, 1);
      // Untracked files that were not stashed are still there, beside the one of the stash.
      repository.state = { ...repository.state, stashCount: stashes.length };
      setChanges(repository, { ...repository.changes, staged: [], unstaged: STASHED });
      bump();
      return ok({ kind: "done" });
    },
    async "stash.drop"({ index, hash }) {
      const entry = stashes[index];
      if (!entry || entry.hash !== hash) return ok({ kind: "moved" });
      stashes.splice(index, 1);
      repository.state = { ...repository.state, stashCount: stashes.length };
      bump();
      return ok({ kind: "done" });
    },
    async "stash.branch"({ index, hash, name }) {
      if (repository.state.operation) return ok({ kind: "busy" });
      const entry = stashes[index];
      if (!entry || entry.hash !== hash) return ok({ kind: "moved" });
      stashes.splice(index, 1);
      const commit = headCommit();
      repository.state = {
        ...repository.state,
        head: { kind: "branch", name, commit },
        branches: [...repository.state.branches, { name, commit, at: 1 }],
        stashCount: stashes.length,
      };
      setChanges(repository, { ...repository.changes, staged: [], unstaged: STASHED });
      bump();
      return ok({ kind: "done" });
    },
  };
}
