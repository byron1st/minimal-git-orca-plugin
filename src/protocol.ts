// The panel <-> worker contract, declared once: `orca.plugin.request` in the panel and
// `orca.panels.handle` in the worker are both typed from it.

/** Expected failures come back as values: Orca replaces the code of a thrown plugin error with `action_failed`. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: AppError };

export type AppError = {
  code: ErrorCode;
  /** One English sentence for the user. */
  message: string;
  /** What Git printed, with credentials masked. At most 64 KiB. */
  detail?: string;
  /** The files in the way; only for `dirty_conflict`. */
  files?: string[];
};

export type ErrorCode =
  | "not_a_repo"
  | "git_missing"
  | "host_unreachable"
  | "host_unsupported"
  | "auth_failed"
  | "timeout"
  | "invalid_name"
  | "ref_exists"
  | "ref_checked_out"
  | "dirty_conflict"
  | "push_rejected_non_ff"
  | "push_rejected_remote"
  | "lease_stale"
  | "tag_exists_remote"
  | "repo_locked"
  | "git_failed";

/** The oldest Git that works: `git worktree list --porcelain -z` needs it. */
export const MIN_GIT = { major: 2, minor: 36 };

/** Every request names its workspace; the worker looks up the path and the host. */
export type WorkspaceInput = { workspaceId: string };

export type RepoInfo = {
  name: string;
  /** Host and shared `.git` folder. Two workspaces with the same key are worktrees of one repository. */
  key: string;
  /** null on this machine. */
  host: string | null;
  worktreePath: string;
};

export type Head =
  | { kind: "branch"; name: string; commit: string }
  | { kind: "detached"; commit: string }
  /** The current branch has no commit yet. */
  | { kind: "unborn"; name: string };

export type Upstream = {
  remote: string;
  branch: string;
  /** Full name of the remote-tracking ref. */
  ref: string;
  /** The remote-tracking ref no longer exists; `ahead` and `behind` are 0 then. */
  gone: boolean;
  ahead: number;
  behind: number;
};

export type LocalBranch = { name: string; commit: string; upstream?: Upstream };
/** `<remote>/HEAD` is left out. A remote name can contain `/`. */
export type RemoteBranch = { remote: string; branch: string; commit: string };
/** `objectId` is the tag object itself for an annotated tag. `commit` is null when the tag names a tree or a blob. */
export type Tag = { name: string; objectId: string; commit: string | null };

export type Worktree = {
  path: string;
  /** null when HEAD is detached. */
  branch: string | null;
  /** null before the first commit. */
  commit: string | null;
  current: boolean;
  /** The folder is gone. */
  prunable: boolean;
};

export type RepoState = {
  head: Head;
  /** The three ref lists are newest first. A `…Truncated` flag says that older ones did not fit in the response. */
  branches: LocalBranch[];
  branchesTruncated: boolean;
  remoteBranches: RemoteBranch[];
  remoteBranchesTruncated: boolean;
  tags: Tag[];
  tagsTruncated: boolean;
  worktrees: Worktree[];
  remotes: string[];
  /** Entries of `git status`. */
  changedFiles: number;
  /** Pass it to `repo.check`. */
  fingerprint: string;
  /** Changes when the graph has to be read again. Equal to the `tips` of a `graph.page` of the same graph. */
  tips: string;
};

export type Commit = {
  hash: string;
  parents: string[];
  /** Long subjects and author names are cut and end with `…`. */
  subject: string;
  author: string;
  /** Unix seconds. */
  committedAt: number;
};

/** The largest `limit` of `graph.page`. */
export const MAX_PAGE_COMMITS = 1000;

export type GraphPage = {
  /** Children come before their parents. Can be shorter than `limit`; add its length to `skip` for the next page. */
  commits: Commit[];
  /** No commits follow this page. */
  done: boolean;
  /** Pages with different `tips` do not belong together. */
  tips: string;
};

declare module "orca" {
  interface PluginRequests {
    "repo.open": { input: WorkspaceInput; output: Result<RepoInfo> };
    "repo.state": { input: WorkspaceInput; output: Result<RepoState> };
    /** Whether HEAD, a ref, an upstream, a worktree or the number of changed files differs from `fingerprint`. */
    "repo.check": { input: WorkspaceInput & { fingerprint: string }; output: Result<{ changed: boolean }> };
    "graph.page": { input: WorkspaceInput & { skip: number; limit: number }; output: Result<GraphPage> };
  }
}
