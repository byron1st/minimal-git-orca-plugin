import type { PluginRequestInput, PluginRequestOutput } from "orca";
import {
  canDiscard,
  canMove,
  CHANGE_SECTIONS,
  MAX_CHANGED_FILES,
  type ChangedEntry,
  type ChangePick,
  type ChangeSection,
  type OperationRead,
  type Result,
} from "../../protocol";
import type { ServedRepository } from "./devData";

/** The files of each section. Those with conflicts are not in here. */
export type DevChanges = Record<ChangeSection, ChangedEntry[]>;

type ChangesRequest =
  | "file.open"
  | "changes.read"
  | "changes.stage"
  | "changes.unstage"
  | "changes.review"
  | "changes.discard"
  | "changes.commit";

export type ChangesAnswers = {
  [K in ChangesRequest]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const entriesOf = (kind: ChangedEntry["kind"], ...paths: string[]) => paths.map((path) => ({ path, kind }));

export const noChanges = (): DevChanges => ({ staged: [], unstaged: [], untracked: [] });

/** The five files of the design screens. */
export const designChanges = (): DevChanges => ({
  staged: entriesOf("modified", "internal/webhook/sender.go", "internal/webhook/retry.go"),
  unstaged: entriesOf("modified", "internal/log/redact.go"),
  untracked: entriesOf("added", "internal/webhook/jitter.go", "docs/retry.md"),
});

/** A file with staged and unstaged changes, one of each other kind, and a submodule. */
export const partialChanges = (): DevChanges => ({
  staged: [
    ...entriesOf("modified", "internal/webhook/sender.go"),
    ...entriesOf("deleted", "internal/order/legacy.go"),
    { path: "internal/log/mask.go", kind: "renamed", from: "internal/log/redact.go" },
  ],
  unstaged: [
    ...entriesOf("modified", "internal/webhook/sender.go"),
    { path: "third_party/proto", kind: "submodule" },
    { path: "third_party/tools", kind: "submoduleInside" },
  ],
  untracked: entriesOf("repository", "scratch/orders-cli"),
});

/** A cache that nobody has ignored. */
export const manyChanges = (): DevChanges => ({
  ...designChanges(),
  untracked: entriesOf(
    "added",
    ...Array.from(
      { length: 1204 },
      (_, at) => `vendor/cache/${(0x0a1f + at * 0x58).toString(16).padStart(4, "0")}.bin`,
    ),
  ),
});

/** What is staged in the merge of the design screens. */
export const mergedChanges = (): DevChanges => ({
  ...noChanges(),
  staged: entriesOf("modified", "internal/order/store.go", "go.sum"),
});

/** Changes the files, and the counts of the state with them. */
export function setChanges(repository: ServedRepository, changes: DevChanges): void {
  const { operation } = repository.state;
  const conflicts = operation && "conflicts" in operation ? operation.conflicts : 0;
  repository.changes = changes;
  repository.state = {
    ...repository.state,
    changedFiles: CHANGE_SECTIONS.reduce((count, section) => count + changes[section].length, conflicts),
    untrackedFiles: changes.untracked.length,
  };
}

/** In-memory staging, discarding and committing for the panel. `readOperation` is the answer of `operation.read`. */
export function changesAnswers(repository: ServedRepository, readOperation: () => OperationRead): ChangesAnswers {
  const tokenNow = () => JSON.stringify([repository.state.head, repository.changes.staged]);
  const isBusy = () => repository.state.operation !== null;
  const bump = () => {
    repository.fingerprint += "+";
  };
  const isPicked = ({ files, all }: ChangePick, section: ChangeSection, { path }: ChangedEntry) =>
    all.includes(section) || files.some((file) => file.section === section && file.path === path);

  /** Takes the picked files that `canTake` out of their sections. */
  function take(pick: ChangePick, canTake: (section: ChangeSection, entry: ChangedEntry) => boolean) {
    const taken: { section: ChangeSection; entry: ChangedEntry }[] = [];
    const rest = noChanges();
    for (const section of CHANGE_SECTIONS) {
      for (const entry of repository.changes[section]) {
        if (isPicked(pick, section, entry) && canTake(section, entry)) taken.push({ section, entry });
        else rest[section].push(entry);
      }
    }
    return { taken, rest };
  }

  return {
    async "file.open"() {
      return ok({ kind: "opened" });
    },
    async "changes.read"() {
      const { state, changes } = repository;
      const listOf = (section: ChangeSection) => ({
        files: changes[section].slice(0, MAX_CHANGED_FILES),
        count: changes[section].length,
        movable: changes[section].filter(canMove).length,
      });
      const { operation } = state;
      const paths = new Set(CHANGE_SECTIONS.flatMap((section) => changes[section].map(({ path }) => path)));
      const conflicts = operation && "conflicts" in operation ? operation.conflicts : 0;
      return ok({
        token: tokenNow(),
        total: paths.size + conflicts,
        sections: { staged: listOf("staged"), unstaged: listOf("unstaged"), untracked: listOf("untracked") },
        operation: operation && readOperation(),
        conflicts,
      });
    },
    async "changes.stage"({ pick }) {
      if (isBusy()) return ok({ kind: "busy" });
      const { taken, rest } = take(pick, (_, entry) => canMove(entry));
      if (taken.length === 0) return ok({ kind: "moved" });
      const staged = new Map([...rest.staged, ...taken.map(({ entry }) => entry)].map((entry) => [entry.path, entry]));
      setChanges(repository, { ...rest, staged: [...staged.values()] });
      bump();
      return ok({ kind: "done" });
    },
    async "changes.unstage"({ pick }) {
      if (isBusy()) return ok({ kind: "busy" });
      const { taken, rest } = take(pick, () => true);
      if (taken.length === 0) return ok({ kind: "moved" });
      const entries = taken.map(({ entry }) => entry);
      const isNew = ({ kind }: ChangedEntry) => kind === "added" || kind === "renamed";
      const unstaged = new Map([...entries.filter((entry) => !isNew(entry)), ...rest.unstaged].map((e) => [e.path, e]));
      setChanges(repository, {
        staged: rest.staged,
        unstaged: [...unstaged.values()],
        untracked: [...entries.filter(isNew).map(({ path }) => ({ path, kind: "added" as const })), ...rest.untracked],
      });
      bump();
      return ok({ kind: "done" });
    },
    async "changes.review"({ pick }) {
      if (isBusy()) return ok({ kind: "busy" });
      const { taken } = take(pick, canDiscard);
      if (taken.length === 0) return ok({ kind: "moved" });
      const staged = new Set(repository.changes.staged.map(({ path }) => path));
      const paths = taken.map(({ entry }) => entry.path);
      return ok({
        kind: "ready",
        token: JSON.stringify(taken),
        files: paths.slice(0, MAX_CHANGED_FILES),
        count: paths.length,
        stagedCount: paths.filter((path) => staged.has(path)).length,
        untrackedCount: repository.changes.untracked.filter((entry) => canDiscard("untracked", entry)).length,
      });
    },
    async "changes.discard"({ pick, token }) {
      if (isBusy()) return ok({ kind: "busy" });
      const { taken, rest } = take(pick, canDiscard);
      if (JSON.stringify(taken) !== token) return ok({ kind: "moved" });
      setChanges(repository, rest);
      bump();
      return ok({ kind: "done" });
    },
    async "changes.commit"({ token, branch, message }) {
      const { state, changes, commits } = repository;
      const { head } = state;
      if (isBusy()) return ok({ kind: "busy" });
      if (branch !== (head.kind === "detached" ? null : head.name)) return ok({ kind: "moved", head: true });
      if (token !== tokenNow()) return ok({ kind: "moved" });
      if (changes.staged.length === 0) return ok({ kind: "nothing" });
      const parents = head.kind === "unborn" ? [] : [head.commit];
      const now = Math.floor(Date.now() / 1000);
      const hash = `c0${commits.length.toString(16).padStart(5, "0")}`.padEnd(40, "0");
      const [subject] = message.trim().split("\n");
      repository.commits = [
        { ...commits[0], hash, parents, subject, author: "Mina Park", committedAt: now },
        ...commits,
      ];
      const worktrees = state.worktrees.map((each) => (each.current ? { ...each, commit: hash } : each));
      const branches = state.branches.map((branch) =>
        head.kind === "branch" && branch.name === head.name
          ? {
              ...branch,
              commit: hash,
              at: now,
              ...(branch.upstream && { upstream: { ...branch.upstream, ahead: branch.upstream.ahead + 1 } }),
            }
          : branch,
      );
      repository.state = { ...state, worktrees, branches, head: headAt(head, hash) };
      setChanges(repository, { ...changes, staged: [] });
      repository.tips += "+";
      bump();
      return ok({ kind: "done", files: changes.staged.length });
    },
  };
}

const headAt = (head: ServedRepository["state"]["head"], commit: string): ServedRepository["state"]["head"] =>
  head.kind === "detached" ? { kind: "detached", commit } : { kind: "branch", name: head.name, commit };
