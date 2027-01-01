import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type {
  AppError,
  ChangedFile,
  Commit,
  CommitDetails,
  LostCommits,
  Pushed,
  RemoteTags,
  RepoInfo,
  RepoState,
  Result,
  SearchInput,
  SearchPart,
  Switched,
} from "../../protocol";

import { designChanges, noChanges, setChanges, type DevChanges } from "./devChanges";

/** The repository of the approved design screens, or a variant of it. */
export type DevRepository = {
  repo: RepoInfo;
  state: Omit<RepoState, "fingerprint" | "tips">;
  commits: Commit[];
  /** The files behind the counts of the state. */
  changes: DevChanges;
};

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** One that changes. A new `fingerprint` tells that something is new, and new `tips` that the graph is. */
export type ServedRepository = DevRepository & { fingerprint: string; tips: string };

/** Hash, parents, subject, author and age in seconds. */
const COMMITS: [string, string, string, string, number][] = [
  ["9f3c1e2", "41d0b7a", "Retry webhook delivery with backoff", "Mina Park", 4 * MINUTE],
  ["41d0b7a", "7ac4410", "Add delivery attempt table", "Mina Park", 22 * MINUTE],
  ["c8e52f1", "2e91c05 b07a9d4", "Merge branch ‘fix/order-total’ into develop", "Jonas Weber", HOUR],
  ["b07a9d4", "5d3f8b6", "Round order totals once, at the end", "Priya Nair", 2 * HOUR],
  ["7ac4410", "2e91c05", "Extract the webhook sender", "Mina Park", 3 * HOUR],
  ["2e91c05", "a1160fe", "Return 409 on duplicate order keys", "Jonas Weber", DAY],
  ["5d3f8b6", "a1160fe", "Cover totals with table tests", "Priya Nair", DAY],
  ["a1160fe", "0c4be91", "Page orders by cursor", "Jonas Weber", 2 * DAY],
  ["3bb7d29", "e64f7d8", "Mask tokens in request logs", "Mina Park", 3 * DAY],
  ["0c4be91", "e64f7d8", "Drop the unused currency helper", "Priya Nair", 4 * DAY],
  ["e64f7d8", "88b1c3a", "Release 2.3.1", "Jonas Weber", 6 * DAY],
  ["88b1c3a", "f5a2090", "Close idle database connections", "Mina Park", 8 * DAY],
  ["f5a2090", "d7719ab", "Log queries slower than 200 ms", "Priya Nair", 9 * DAY],
  ["d7719ab", "62cc0e4", "Cache product lookups", "Jonas Weber", 12 * DAY],
  ["62cc0e4", "19ae5f3", "Add the order export endpoint", "Mina Park", 14 * DAY],
  ["19ae5f3", "", "Split handlers by resource", "Jonas Weber", 15 * DAY],
];

/** Makes a full hash of a short one. */
const hash = (short: string) => short.padEnd(40, "0");

/** What a ref on this commit has. */
const datedOf = ({ commits }: Pick<DevRepository, "commits">, commit: string) => ({
  commit,
  at: commits.find((each) => each.hash === commit)?.committedAt ?? null,
});

export function ordersApi(): DevRepository {
  // Half a minute more, so that the ages stay the same while a test runs.
  const now = Date.now() / 1000 - 30;
  const path = "/code/orders-api";
  const origin = (branch: string, ahead = 0) => ({
    remote: "origin",
    branch,
    ref: `refs/remotes/origin/${branch}`,
    gone: false,
    ahead,
    behind: 0,
  });
  const commits = COMMITS.map(([short, parents, subject, author, age]) => ({
    hash: hash(short),
    parents: parents.split(" ").filter(Boolean).map(hash),
    subject,
    author,
    committedAt: Math.floor(now - age),
  }));
  const at = (short: string) => datedOf({ commits }, hash(short));
  const tag = (name: string, commit: string) => ({ name, objectId: hash(commit), ...at(commit) });
  const worktree = { current: false, prunable: false };
  return {
    repo: { name: "orders-api", key: `local:${path}/.git`, host: null, worktreePath: path },
    commits,
    state: {
      head: { kind: "branch", name: "feature/webhook-retry", commit: hash("9f3c1e2") },
      branches: [
        { name: "feature/webhook-retry", ...at("9f3c1e2"), upstream: origin("feature/webhook-retry", 2) },
        { name: "develop", ...at("c8e52f1"), upstream: origin("develop") },
        { name: "fix/order-total", ...at("b07a9d4") },
        { name: "hotfix/mask-tokens", ...at("3bb7d29"), upstream: origin("hotfix/mask-tokens", 1) },
        { name: "main", ...at("e64f7d8"), upstream: origin("main") },
        { name: "spike/pool", ...at("88b1c3a") },
      ],
      branchesTruncated: false,
      remoteBranches: [
        { remote: "origin", branch: "develop", ...at("c8e52f1") },
        { remote: "origin", branch: "feature/webhook-retry", ...at("7ac4410") },
        { remote: "origin", branch: "main", ...at("e64f7d8") },
      ],
      remoteBranchesTruncated: false,
      tags: [tag("v2.4.0-rc.1", "2e91c05"), tag("v2.3.1", "e64f7d8"), tag("v2.3.0", "d7719ab")],
      tagsTruncated: false,
      worktrees: [
        { path, branch: "feature/webhook-retry", commit: hash("9f3c1e2"), current: true, prunable: false },
        { ...worktree, path: "/code/orders-api-totals", branch: "fix/order-total", commit: hash("b07a9d4") },
        { ...worktree, path: "/code/orders-api-pool", branch: "spike/pool", commit: hash("88b1c3a"), prunable: true },
      ],
      remotes: ["origin"],
      changedFiles: 5,
      untrackedFiles: 2,
      operation: null,
      stashCount: 0,
    },
    changes: designChanges(),
  };
}

/** `ordersApi` with HEAD on a commit instead of a branch. */
export function detachedOrdersApi(): DevRepository {
  const orders = ordersApi();
  const commit = hash("2e91c05");
  const worktrees = orders.state.worktrees.map((each) => (each.current ? { ...each, branch: null, commit } : each));
  return {
    ...orders,
    state: { ...orders.state, head: { kind: "detached", commit }, worktrees, changedFiles: 0, untrackedFiles: 0 },
    changes: noChanges(),
  };
}

/** `ordersApi` whose `develop` has not got the last commits of `origin/develop`. */
export function behindOrdersApi(): DevRepository {
  const orders = ordersApi();
  const branches = orders.state.branches.map((branch) =>
    branch.name === "develop" && branch.upstream
      ? { ...branch, ...datedOf(orders, hash("2e91c05")), upstream: { ...branch.upstream, behind: 3 } }
      : branch,
  );
  return { ...orders, state: { ...orders.state, branches } };
}

/** Tag, hash of the commit, subject, author and age in days. */
const OLD_RELEASES: [string, string, string, string, number][] = [
  ["v2.2.4", "a90d2c7", "Release 2.2.4", "Jonas Weber", 31],
  ["v2.2.3", "5be4f18", "Release 2.2.3", "Mina Park", 38],
  ["v2.2.2", "c37a6e0", "Release 2.2.2", "Jonas Weber", 52],
  ["v2.2.1", "18f9b5d", "Release 2.2.1", "Priya Nair", 60],
  ["v2.2.0", "e06c4a3", "Release 2.2.0", "Jonas Weber", 74],
];

/** The branches and tags of the design screens that list them: `ordersApi` with one more remote branch and more tags. */
export function refsOrdersApi(): DevRepository {
  const orders = ordersApi();
  const { remoteBranches, tags } = orders.state;
  const now = Date.now() / 1000 - 30;
  const older = OLD_RELEASES.map(([, short, subject, author, days], index): Commit => {
    const next = OLD_RELEASES.at(index + 1);
    const parents = next ? [hash(next[1])] : [];
    return { hash: hash(short), parents, subject, author, committedAt: Math.floor(now - days * DAY) };
  });
  const [first, ...newer] = orders.commits.toReversed();
  const commits = [...newer.toReversed(), { ...first, parents: [older[0].hash] }, ...older];
  const release = datedOf(orders, hash("e64f7d8"));
  return {
    ...orders,
    commits,
    state: {
      ...orders.state,
      remoteBranches: [
        ...remoteBranches.slice(0, 2),
        { remote: "origin", branch: "hotfix/mask-tokens", ...release },
        ...remoteBranches.slice(2),
      ],
      tags: [
        ...tags,
        ...OLD_RELEASES.map(([name], index) => ({
          name,
          objectId: older[index].hash,
          ...datedOf({ commits }, older[index].hash),
        })),
      ],
    },
  };
}

export function emptyOrdersApi(): DevRepository {
  const { repo, state } = ordersApi();
  return {
    repo,
    commits: [],
    changes: noChanges(),
    state: {
      ...state,
      head: { kind: "unborn", name: "main" },
      branches: [],
      remoteBranches: [],
      tags: [],
      worktrees: [],
      changedFiles: 0,
      untrackedFiles: 0,
      operation: null,
      stashCount: 0,
    },
  };
}

/** `ordersApi` on top of enough older commits, with a merged branch now and then, to make `count` in all. */
export function largeOrdersApi(count: number): DevRepository {
  const orders = ordersApi();
  const newest = orders.commits.slice(0, -1);
  const oldest = orders.commits[orders.commits.length - 1];
  const older = Array.from({ length: count - newest.length }, (_, index): Commit => {
    const id = (at: number) => (at === 0 ? oldest.hash : hash(at.toString(16).padStart(7, "0")));
    // Rows 5, 15, … merge the branch that is the next row and starts two rows further down.
    const isBranch = index % 10 === 6;
    const parents = isBranch ? [index + 2] : index % 10 === 5 ? [index + 2, index + 1] : [index + 1];
    return {
      ...oldest,
      hash: id(index),
      parents: parents.filter((at) => at < count - newest.length).map(id),
      subject: index === 0 ? oldest.subject : `Older change ${index}`,
      committedAt: oldest.committedAt - index * HOUR,
    };
  });
  return { ...orders, commits: [...newest, ...older] };
}

/** What the worker would find in this repository, without the `tips`. A commit here has no message but its subject. */
export function searchCommits(
  { commits, state }: DevRepository,
  { query, skip, limit }: Omit<SearchInput, "workspaceId">,
): Omit<SearchPart, "tips"> {
  const text = query.toLowerCase();
  const scanned = commits.slice(skip, skip + limit);
  const refs = [
    ...state.branches,
    ...state.remoteBranches.map(({ remote, branch, commit }) => ({ name: `${remote}/${branch}`, commit })),
    ...state.tags,
  ];
  const named = new Set(refs.filter(({ name }) => name.toLowerCase().includes(text)).map(({ commit }) => commit));
  return {
    matches: scanned
      .filter(({ hash, subject }) => subject.toLowerCase().includes(text) || hash.startsWith(text) || named.has(hash))
      .map(({ hash }) => hash),
    scanned: scanned.length,
    total: skip === 0 ? commits.length : null,
    done: skip + scanned.length === commits.length,
  };
}

const DESIGN_FILES: ChangedFile[] = [
  { path: "internal/order/handler.go", lines: { added: 24, deleted: 6 } },
  { path: "internal/order/store.go", lines: { added: 11, deleted: 3 } },
  { path: "internal/order/store_test.go", lines: { added: 38, deleted: 0 } },
  { path: "docs/errors.png", lines: "binary" },
];

/** The details of the commit on the design screen, and something plain for all others. */
export function detailsOf({ commits }: DevRepository, hash: string): CommitDetails {
  const commit = commits.find((each) => each.hash === hash);
  if (!commit) throw new Error(`There is no commit ${hash}`);
  const { parents, subject, author, committedAt } = commit;
  const isDesigned = hash.startsWith("2e91c05");
  const person = { name: author, email: `${author.split(" ", 1)[0].toLowerCase()}@example.com`, at: committedAt };
  return {
    hash,
    parents,
    subject,
    body: isDesigned
      ? "The handler answered 500 because the unique index error was not mapped. Clients can now retry safely."
      : "",
    author: person,
    committer: person,
    changes: isDesigned
      ? { files: DESIGN_FILES, fileCount: 4, added: 73, deleted: 9 }
      : { files: [{ path: "main.go", lines: { added: 2, deleted: 1 } }], fileCount: 1, added: 2, deleted: 1 },
  };
}

/** The tags on `origin` in the design screens: `v2.4.0-rc.1` is only here, and `v2.3.0` is another one there. */
export function originTags({ state } = ordersApi()): RemoteTags {
  return {
    tags: state.tags
      .filter(({ name }) => name !== "v2.4.0-rc.1")
      .map(({ name, objectId }) => ({ name, objectId: name === "v2.3.0" ? hash("62cc0e4") : objectId })),
    truncated: false,
  };
}

/** Two commits of someone else on `origin/hotfix/mask-tokens`, as on the design screen of the force push. */
const DIVERGED: LostCommits = {
  commits: [
    { hash: hash("d41c9a0"), subject: "Mask tokens in error logs", author: "Priya" },
    { hash: hash("77e0b18"), subject: "Add a log redaction test", author: "Priya" },
  ],
  total: 2,
};

type RefRequest =
  | "remote.tag"
  | "branch.create"
  | "branch.update"
  | "head.switch"
  | "worktree.open"
  | "branch.rename"
  | "branch.lost"
  | "branch.reviewForcePush"
  | "branch.forcePush"
  | "tag.create"
  | "ref.push"
  | "ref.delete";
type RefAnswers = {
  [K in RefRequest]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

/** Changes the branches and tags of `repository` in memory, much like the worker does with Git. */
export function refAnswers(repository: ServedRepository, remoteTags = originTags()): RefAnswers {
  const ok = <T>(value: T): Result<T> => ({ ok: true, value });
  const refuse = (code: AppError["code"], message: string): Result<never> => ({ ok: false, error: { code, message } });

  function reachable(except: { branch?: string; remote?: string }): Set<string> {
    const { head, branches, remoteBranches, tags } = repository.state;
    return historyOf([
      ...branches.filter(({ name }) => name !== except.branch).map(({ commit }) => commit),
      ...remoteBranches.filter(({ branch }) => branch !== except.remote).map(({ commit }) => commit),
      ...tags.flatMap(({ commit }) => commit ?? []),
      ...(except.branch === undefined && head.kind !== "unborn" ? [head.commit] : []),
    ]);
  }

  /** The commits and all that they descend from. */
  function historyOf(queue: string[]): Set<string> {
    const parents = new Map(repository.commits.map((commit) => [commit.hash, commit.parents]));
    const found = new Set<string>();
    for (let hash = queue.pop(); hash !== undefined; hash = queue.pop()) {
      if (found.has(hash)) continue;
      found.add(hash);
      queue.push(...(parents.get(hash) ?? []));
    }
    return found;
  }

  function change(state: Partial<DevRepository["state"]>): void {
    repository.state = { ...repository.state, ...state };
    const kept = reachable({});
    repository.commits = repository.commits.filter(({ hash }) => kept.has(hash));
    repository.fingerprint += "+";
    repository.tips += "+";
  }

  function refusal(kind: "branch" | "tag", name: string): Result<never> | null {
    if (/[\s~^:?*[\\]|\.\.|^[-/]|\/$/.test(name))
      return refuse("invalid_name", `Git does not allow this name for a ${kind}.`);
    const refs: { name: string }[] = kind === "branch" ? repository.state.branches : repository.state.tags;
    return refs.some((ref) => ref.name === name)
      ? refuse("ref_exists", `A ${kind} named ${name} already exists.`)
      : null;
  }

  function pushBranch({ name, objectId, remote }: Omit<PluginRequestInput<"ref.push">, "kind">): Result<Pushed> {
    const { branches, remoteBranches } = repository.state;
    if (branches.find((each) => each.name === name)?.commit !== objectId) return ok({ kind: "moved" });
    const before = remoteBranches.find((each) => each.remote === remote && each.branch === name);
    if (before?.commit === objectId) return ok({ kind: "upToDate" });
    const upstream = { remote, branch: name, ref: `refs/remotes/${remote}/${name}`, gone: false, ahead: 0, behind: 0 };
    change({
      branches: branches.map((each) =>
        each.name === name && (!before || each.upstream?.ref === upstream.ref) ? { ...each, upstream } : each,
      ),
      remoteBranches: [
        ...remoteBranches.filter((each) => each !== before),
        { remote, branch: name, ...datedOf(repository, objectId) },
      ],
    });
    const previous = branches.find((each) => each.name === name)?.upstream;
    return ok({
      kind: "pushed",
      ...(!before && previous && previous.ref !== upstream.ref && { hasNewUpstream: true }),
    });
  }

  /** Puts HEAD on a branch that is there, or on a commit. */
  function moveHead(branch: string | null, commit: string, branches = repository.state.branches): Result<Switched> {
    const elsewhere = repository.state.worktrees.find((each) => !each.current && branch && each.branch === branch);
    if (elsewhere) return ok({ kind: "elsewhere", path: elsewhere.path });
    change({
      head: branch === null ? { kind: "detached", commit } : { kind: "branch", name: branch, commit },
      branches,
      worktrees: repository.state.worktrees.map((each) => (each.current ? { ...each, branch, commit } : each)),
    });
    return ok({ kind: "switched" });
  }

  return {
    async "head.switch"({ target }) {
      const { branches, remoteBranches, tags } = repository.state;
      switch (target.kind) {
        case "commit":
          return moveHead(null, target.commit);
        case "tag": {
          const tag = tags.find(({ name, objectId }) => name === target.name && objectId === target.objectId);
          return tag?.commit ? moveHead(null, tag.commit) : ok({ kind: "moved" });
        }
        case "branch":
          return branches.some(({ name, commit }) => name === target.name && commit === target.objectId)
            ? moveHead(target.name, target.objectId)
            : ok({ kind: "moved" });
        case "newBranch": {
          const { name, commit } = target;
          return (
            refusal("branch", name) ?? moveHead(name, commit, [...branches, { name, ...datedOf(repository, commit) }])
          );
        }
        case "remoteBranch": {
          const { remote, branch: name, commit } = target;
          if (!remoteBranches.some((each) => each.branch === name && each.commit === commit)) {
            return ok({ kind: "moved" });
          }
          const local = branches.find((each) => each.name === name);
          if (local) {
            const moved = moveHead(name, local.commit);
            const differs = local.commit !== commit && moved.ok && moved.value.kind === "switched";
            return differs ? ok({ kind: "switched", differs }) : moved;
          }
          const ref = `refs/remotes/${remote}/${name}`;
          const upstream = { remote, branch: name, ref, gone: false, ahead: 0, behind: 0 };
          return moveHead(name, commit, [...branches, { name, ...datedOf(repository, commit), upstream }]);
        }
        default: {
          const _exhaustive: never = target;
          return _exhaustive;
        }
      }
    },
    async "branch.update"({ name, objectId, upstream }) {
      const { head, branches, remoteBranches, worktrees } = repository.state;
      const elsewhere = worktrees.find((each) => !each.current && each.branch === name);
      if (elsewhere) return ok({ kind: "elsewhere", path: elsewhere.path });
      const there = remoteBranches.find((each) => each.branch === upstream.branch)?.commit;
      if (there === undefined || branches.find((each) => each.name === name)?.commit !== objectId) {
        return ok({ kind: "moved" });
      }
      const ours = historyOf([objectId]);
      if (ours.has(there)) return ok({ kind: "upToDate" });
      const theirs = historyOf([there]);
      if (!theirs.has(objectId)) {
        const only = (some: Set<string>, others: Set<string>) => [...some].filter((each) => !others.has(each)).length;
        return ok({ kind: "diverged", ahead: only(ours, theirs), behind: only(theirs, ours) });
      }
      change({
        head: head.kind === "branch" && head.name === name ? { ...head, commit: there } : head,
        branches: branches.map((each) =>
          each.name === name
            ? { ...each, ...datedOf(repository, there), upstream: each.upstream && { ...each.upstream, behind: 0 } }
            : each,
        ),
        worktrees: worktrees.map((each) => (each.branch === name ? { ...each, commit: there } : each)),
      });
      return ok({ kind: "updated" });
    },
    async "worktree.open"({ path }) {
      const { worktrees } = repository.state;
      const next = worktrees.find((each) => each.path === path && !each.prunable);
      if (!next?.commit) return ok({ kind: "gone" });
      const { branch, commit } = next;
      repository.repo = { ...repository.repo, worktreePath: path };
      change({
        head: branch === null ? { kind: "detached", commit } : { kind: "branch", name: branch, commit },
        worktrees: worktrees.map((each) => ({ ...each, current: each === next })),
      });
      setChanges(repository, noChanges());
      return ok({ kind: "opened" });
    },
    "remote.tag": async ({ name }) =>
      ok({ objectId: remoteTags.tags.find((tag) => tag.name === name)?.objectId ?? null }),
    async "branch.create"({ name, commit }) {
      const refused = refusal("branch", name);
      if (refused) return refused;
      change({ branches: [...repository.state.branches, { name, ...datedOf(repository, commit) }] });
      return ok(null);
    },
    async "branch.rename"({ name, newName }) {
      const refused = refusal("branch", newName);
      if (refused) return refused;
      const { head, branches, worktrees } = repository.state;
      change({
        head: head.kind === "branch" && head.name === name ? { ...head, name: newName } : head,
        branches: branches.map((branch) => (branch.name === name ? { ...branch, name: newName } : branch)),
        worktrees: worktrees.map((each) => (each.branch === name ? { ...each, branch: newName } : each)),
      });
      return ok({});
    },
    async "branch.lost"({ local, remoteBranch }) {
      const kept = reachable({ branch: local?.name, remote: remoteBranch?.branch });
      const all = reachable({});
      const lost = repository.commits.filter(({ hash }) => all.has(hash) && !kept.has(hash));
      return ok({ commits: lost, total: lost.length });
    },
    async "tag.create"({ name, commit }) {
      const refused = refusal("tag", name);
      if (refused) return refused;
      change({ tags: [{ name, objectId: commit, ...datedOf(repository, commit) }, ...repository.state.tags] });
      return ok({ objectId: commit });
    },
    async "ref.push"({ kind, ...input }) {
      if (kind === "branch") return pushBranch(input);
      const { name, objectId, remote } = input;
      if (!repository.state.tags.some((tag) => tag.name === name && tag.objectId === objectId)) {
        return ok({ kind: "moved" });
      }
      const there = remoteTags.tags.find((tag) => tag.name === name);
      if (there?.objectId === objectId) return ok({ kind: "upToDate" });
      if (there) return refuse("tag_exists_remote", `${remote} already has a different ${name}.`);
      remoteTags.tags = [...remoteTags.tags, { name, objectId }];
      return ok({ kind: "pushed" });
    },
    "branch.forcePush": async (input) => pushBranch(input),
    "branch.reviewForcePush": async () => ok({ kind: "read", commit: DIVERGED.commits[0].hash, lost: DIVERGED }),
    async "ref.delete"({ kind, local, remote }) {
      const { branches, remoteBranches, tags } = repository.state;
      if (kind === "tag") {
        if (remote) remoteTags.tags = remoteTags.tags.filter(({ name }) => name !== remote.name);
        change({ tags: tags.filter(({ name }) => name !== local?.name) });
      } else {
        change({
          branches: branches.filter(({ name }) => name !== local?.name),
          remoteBranches: remoteBranches.filter(({ branch }) => branch !== remote?.name),
        });
      }
      return ok({ kind: "deleted" });
    },
  };
}
