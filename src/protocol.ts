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
  /** The files in the way, at most `MAX_CHANGED_FILES`; only for `dirty_conflict`. Nothing was changed then. */
  files?: string[];
  /** There are more than those in `files`. */
  filesTruncated?: true;
  /** `files` are folders of submodules, which Git would delete with all that is in them. */
  areSubmodules?: true;
  /** The other machine that `repo.open` failed on, once its name is known. */
  host?: string;
  /** What to try in a terminal; only for `host_unreachable`. */
  command?: string;
  /** The version that is too old; only for `git_missing`. */
  gitVersion?: string;
  /** Nobody knows whether the change was made, or still will be: the time was up, or the connection broke. */
  unsettled?: true;
};

export type ErrorCode =
  /** A workspace without a repository or without a folder, but not one that Orca does not know. */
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

/** Every request about a repository names its workspace; the worker looks up the path and the host. */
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

/**
 * When a ref was made, in Unix seconds: the date of its commit, or for an annotated tag that of the tag. The lists of refs
 * are sorted by it. null when it names something without a date.
 */
type Dated = { at: number | null };
export type LocalBranch = { name: string; commit: string; upstream?: Upstream } & Dated;
/** `<remote>/HEAD` is left out. A remote name can contain `/`. */
export type RemoteBranch = { remote: string; branch: string; commit: string };
/** `objectId` is the tag object itself for an annotated tag. `commit` is null when the tag names a tree or a blob. */
export type Tag = { name: string; objectId: string; commit: string | null } & Dated;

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

/** What porcelain v2 says of an unmerged path. */
export type ConflictKind =
  "bothModified" | "bothAdded" | "deletedByUs" | "deletedByThem" | "addedByUs" | "addedByThem" | "bothDeleted";

/**
 * The in-progress operation of this worktree, or unresolved conflicts with none. Enough for the strip, the menus and
 * the fingerprint; files and names come from `operation.read`.
 */
export type OperationSummary =
  | { kind: "merge"; target: string; conflicts: number }
  /** `branch` is the one that moves, null for a detached HEAD. */
  | { kind: "rebase"; onto: string; branch: string | null; step: number; total: number; conflicts: number }
  | { kind: "cherryPick"; commit: string; conflicts: number }
  | { kind: "revert"; commit: string; conflicts: number }
  | { kind: "conflicts"; conflicts: number }
  | { kind: "am" }
  | { kind: "bisect" };

export type RepoState = {
  head: Head;
  /** The three ref lists are newest first. A `…Truncated` flag says that older ones did not fit in the response. */
  branches: LocalBranch[];
  branchesTruncated: boolean;
  remoteBranches: (RemoteBranch & Dated)[];
  remoteBranchesTruncated: boolean;
  tags: Tag[];
  tagsTruncated: boolean;
  worktrees: Worktree[];
  remotes: string[];
  /** Each file once, those in new folders too. A renamed file counts as two: the old and the new path. */
  changedFiles: number;
  /** Those of them that Git does not track. */
  untrackedFiles: number;
  /** The operation of this worktree, or null when none is in progress and no conflict is unresolved. */
  operation: OperationSummary | null;
  stashCount: number;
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

export type Person = {
  name: string;
  email: string;
  /** When they wrote or committed it, in Unix seconds. */
  at: number;
};

export type ChangedFile = {
  path: string;
  /** The path before a rename. */
  oldPath?: string;
  /** `unknown` when a partial clone does not have the contents. */
  lines: { added: number; deleted: number } | "binary" | "unknown";
};

/** What a commit changed, compared with its first parent. */
export type Changes = {
  /** The first `MAX_CHANGED_FILES`, or fewer when they do not fit in the response. */
  files: ChangedFile[];
  /** The three numbers are about all files, not only those in `files`. */
  fileCount: number;
  added: number;
  deleted: number;
};

export const MAX_CHANGED_FILES = 500;

export type CommitDetails = {
  hash: string;
  parents: string[];
  subject: string;
  /** The message after the subject. Very long ones are cut and end with `…`. */
  body: string;
  author: Person;
  committer: Person;
  /** null when a partial clone does not have the file list. */
  changes: Changes | null;
};

/** The largest `limit` of `graph.search`. */
export const MAX_SEARCH_COMMITS = 5000;
export const MAX_QUERY_LENGTH = 1000;

export type SearchInput = WorkspaceInput & {
  /**
   * Found as it is in messages and in the names of branches and tags, in upper or lower case. Four or more hex digits
   * also find hashes that start so.
   */
  query: string;
  skip: number;
  limit: number;
};

/** The matches among `limit` commits of the graph after the first `skip`. */
export type SearchPart = {
  /** Hashes, in the order of the graph. */
  matches: string[];
  /** The number of commits that this part looked at. */
  scanned: number;
  /** The number of commits in the graph. Only the first part, with `skip` 0, counts them. */
  total: number | null;
  done: boolean;
  tips: string;
};

/** The tags of a remote. `objectId` is the tag object itself for an annotated tag, as in `Tag`. */
export type RemoteTags = {
  tags: Pick<Tag, "name" | "objectId">[];
  /** Some did not fit in the response. */
  truncated: boolean;
};

/** A branch or a tag, and where it was when the user looked at it. */
export type RefAt = { name: string; objectId: string };

/** Deletes nothing that is no longer at its `objectId`. At least one of `local` and `remote` is there. */
export type DeleteInput = WorkspaceInput & {
  kind: "branch" | "tag";
  local: RefAt | null;
  /** The name can differ from the local one. */
  remote: (RefAt & { remote: string }) | null;
};

/** The change was made. `warning` tells what Git left as it was, such as the settings of the branch. */
export type Done = { warning?: AppError };

export type Deletion =
  | ({ kind: "deleted" } & Done)
  /** The remote has no such ref, and nothing was deleted here either. */
  | { kind: "notOnRemote" }
  /** The remote has deleted it, but here that failed. */
  | { kind: "keptHere"; error: AppError };

/** The most commits in `LostCommits`. */
export const MAX_LOST_COMMITS = 100;

/** The branches that would go. At least one of the two is there. */
export type LostInput = WorkspaceInput & { local: RefAt | null; remoteBranch: RemoteBranch | null };

/** Commits that no branch, remote branch or tag reaches after a deletion, or that a remote branch loses. */
export type LostCommits = {
  /** Newest first. */
  commits: Pick<Commit, "hash" | "subject" | "author">[];
  /** Of all, not only those in `commits`. */
  total: number;
  /** The list can be wrong, because this repository is shallow: it does not have all of the history. */
  isPartial?: true;
};

/** A push of one local branch or tag to the ref of the same name. `objectId` is where the user saw it. */
export type PushInput = WorkspaceInput & RefAt & { remote: string };

export type Pushed =
  /** `hasNewUpstream`: the branch followed another one, and now follows the one that it was pushed to. */
  | ({ kind: "pushed"; hasNewUpstream?: true } & Done)
  /** The remote had it already. */
  | { kind: "upToDate" }
  /** The local branch or tag is no longer where the user saw it. Nothing was pushed. */
  | { kind: "moved" };

export type ForcePushReview =
  /** `lost` are the commits of the remote branch, which is at `commit`, that the local one does not have. */
  | { kind: "read"; commit: string; lost: LostCommits }
  /** The remote branch has all commits of the local one, and these besides. */
  | { kind: "behind"; ahead: Pick<LostCommits, "total" | "isPartial"> }
  /** The remote has no such branch now, so nothing has to be replaced. */
  | { kind: "notOnRemote" }
  | { kind: "moved" };

/** Where to go, as the user saw it. */
export type SwitchTarget =
  | ({ kind: "branch" } & RefAt)
  /** Goes to the local branch of the same name, and makes one that follows the remote branch when there is none. */
  | ({ kind: "remoteBranch" } & RemoteBranch)
  /** Without a branch, as for `commit`. */
  | ({ kind: "tag" } & RefAt)
  | { kind: "commit"; commit: string }
  | { kind: "newBranch"; name: string; commit: string };

/** Why nothing was changed, although nothing went wrong. */
export type NotNow =
  /** The branch or tag is no longer where the user saw it, or follows another one. */
  | { kind: "moved" }
  /** Another worktree has the branch checked out, or will have it when a rebase or a bisect ends. */
  | { kind: "elsewhere"; path: string };

export type Switched =
  /** `differs`: the local branch was there before, and is not at the commit of the remote branch. */
  | ({ kind: "switched"; differs?: true } & Done)
  | NotNow
  /** An operation or unresolved conflicts are in this worktree. Nothing was changed. */
  | { kind: "busy" };

/** Takes the branch to where its upstream is, if that loses nothing. */
export type UpdateInput = WorkspaceInput & RefAt & { upstream: Pick<Upstream, "remote" | "branch"> };

export type Updated =
  | ({ kind: "updated" } & Done)
  | { kind: "upToDate" }
  /** Both have commits of their own. Nothing here was changed but the record of the remote branch. */
  | { kind: "diverged"; ahead: number; behind: number; detail?: string }
  | NotNow
  /** An operation or unresolved conflicts are in this worktree. Nothing was changed. */
  | { kind: "busy" };

export type OpenedWorktree =
  | { kind: "opened" }
  /** Orca has no workspace for the folder. With `truncated`, it may have one, but did not list them all. */
  | { kind: "notListed"; truncated?: true }
  /** The folder is not there anymore, or is no worktree of this repository. */
  | { kind: "gone" };

/** The settings that can be changed here. */
export const SETTING_KEYS = ["user.name", "user.email", "commit.gpgsign", "gpg.format", "user.signingkey"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
/** What Git knows as `gpg.format`. */
export const SIGNING_FORMATS = ["openpgp", "ssh", "x509"] as const;

/**
 * Where a value is set. `include` is a file that the config file of the repository names, `worktree` the settings of
 * this worktree alone, and `command` the environment that Git runs in.
 */
export type Origin = {
  scope: "repository" | "include" | "worktree" | "global" | "system" | "command";
  /** As Git names it. Missing for `repository` and `command`. */
  file?: string;
};

export type Setting = {
  /**
   * What counts now: `true` or `false` for `commit.gpgsign`, null when nothing sets it. Null with an `origin` stands
   * for a key without a value.
   */
  value: string | null;
  origin: Origin | null;
  /** All values in the config file of the repository; the last one counts. Null is a key without a value. */
  own: (string | null)[];
  /** `value` comes from a place above the config file of the repository, or from one that it includes. */
  isReadOnly: boolean;
  /** Git cannot use the value. */
  isInvalid: boolean;
};

/** A remote as the user saw it, with `***` in the place of the user info of every URL. */
export type SeenRemote = {
  name: string;
  /** Git fetches from the first one. Without `pushUrls`, a push goes to all of them. */
  urls: string[];
  pushUrls: string[];
};

export type RemoteSettings = SeenRemote & {
  /** Something in `urls` is hidden. */
  isMasked: boolean;
  /** There is one URL, and it can be replaced. */
  canChangeUrl: boolean;
  /** Another place than the config file of the repository that sets a URL. The remote is read-only then. */
  origin: Origin | null;
};

/** What a local branch follows. A `remote` of `.` is this repository. It can also be a URL, with `***` as above. */
export type Link = Pick<Upstream, "remote" | "branch">;

export type BranchSettings = {
  name: string;
  upstream: Link | null;
  /** There is no such branch, or no such remote. */
  isGone: boolean;
  /** Another place than the config file of the repository sets it, it is set more than once, or the name is `HEAD`. */
  isReadOnly: boolean;
};

export type RepoSettings = {
  settings: Record<SettingKey, Setting>;
  remotes: RemoteSettings[];
  /** By name. */
  branches: BranchSettings[];
  /** The last ones did not fit in the response. */
  branchesTruncated: boolean;
};

/** `moved`: the settings are no longer what the user saw, and nothing was changed. */
export type Changed = ({ kind: "changed" } & Done) | { kind: "moved" };

/** Why a text cannot be the value of a setting, or null. */
export function textProblem(text: string): string | null {
  if (text.trim() === "") return "Enter a value.";
  if (/\p{Cc}/u.test(text)) return "A value cannot have line breaks or other control characters.";
  return null;
}

/** Why a text cannot be the URL of a remote, or null. Git also takes paths. */
export function urlProblem(url: string): string | null {
  if (url === "") return "Enter a URL or a path.";
  if (url.startsWith("-")) return "A URL cannot start with a dash.";
  if (/\p{Cc}/u.test(url)) return "A URL cannot have line breaks or other control characters.";
  if (/(^|[/@])\*\*\*@/.test(url)) return "Enter the sign-in details in the place of ***, or leave them out.";
  // Nothing could tell where the hidden part ends in what Git prints.
  if (/:.*\s.*@/.test(url)) return "Write a space as %20.";
  return null;
}

export type OpenedConfig =
  | { kind: "opened" }
  /** `outside`: the file is in no worktree, as for a submodule. The other two are about the main worktree. */
  | { kind: "outside" | "notListed" | "listTruncated"; path: string }
  /** Something went wrong after the path was known. `detail` is the reason. */
  | { kind: "refused"; path: string; detail: string };

/** What came of the second half of `remote.fetch`, when the fetch itself has worked. */
export type FetchedRemote = { remoteTags: Result<RemoteTags> };

export type HistoryAction = "merge" | "rebase" | "pick" | "revert";

/** What the user confirmed: the current branch, the target, and the options of the action. */
export type HistoryInput = WorkspaceInput & {
  action: HistoryAction;
  commit: string;
  /** The full name of the ref that the user picked, such as `refs/heads/topic`. Missing when they picked a commit. */
  ref?: string;
  /** The commit of HEAD as the user saw it. */
  head: string;
  /** The current branch as the user saw it, null when HEAD is detached. */
  branch: string | null;
  /** Merge only. Fast-forward when it can, unless this is true. */
  noFf?: boolean;
  /** Cherry-pick or revert of a merge commit: 1 is the first parent, 2 the second. */
  mainline?: 1 | 2;
};

export type HistoryCommit = Pick<Commit, "hash" | "subject" | "author">;

/** `name` is a local branch at the commit. */
export type HistoryParent = { hash: string; subject: string; name: string | null };

/** Why a history action did not start. Nothing was changed. */
export type HistoryRefusal =
  | { kind: "nothing" }
  /** Tracked files with changes that are not committed. */
  | { kind: "dirty"; files: string[]; filesTruncated?: true }
  /** Ignored files that Git would overwrite without a word. */
  | { kind: "ignored"; files: string[]; filesTruncated?: true }
  | { kind: "busy" }
  /** HEAD, the current branch or the target is no longer where the user saw it. */
  | { kind: "moved" }
  | { kind: "noIdentity" }
  | { kind: "detachedRebase" }
  /**
   * `target` is a merge commit, and the user has to choose a `mainline`: the index of the parent plus 1. Only the first
   * two can be chosen. `more` is how many others there are, whose changes come with either choice.
   */
  | { kind: "needsParent"; target: HistoryCommit; parents: [HistoryParent, HistoryParent]; more?: number };

/** Why a history action cannot start, or what the confirmation shows. */
export type HistoryReview =
  | {
      kind: "ready";
      target: HistoryCommit;
      /** The newest three of the commits that arrive or move. */
      commits: (HistoryCommit & { onRemote?: true })[];
      /** Of all, not only those in `commits`. */
      commitCount: number;
      fastForward?: true;
      /** Rebase only: how many of the commits are already on the upstream of the current branch, and its name. */
      onRemote?: { name: string; count: number };
      /** Rebase only: how many merge commits go away. */
      flattensMerges?: number;
      detached?: true;
    }
  /** Merge only. `detail` is what Git says. */
  | { kind: "unrelated"; detail: string }
  | HistoryRefusal;

/**
 * An operation is still in progress. Without an `error`, conflicts or an empty commit have stopped it, as they should.
 * With one, something went wrong, such as a hook or the signature. A `warning` is about a commit that it has made.
 */
export type Stopped = { kind: "stopped"; error?: AppError } & Done;

export type HistoryResult = ({ kind: "done"; commit: string } & Done) | Stopped | HistoryRefusal;

/** `binary`: both sides have the file, and it is no text. */
export type ConflictFile = { path: string; kind: ConflictKind; binary?: true };

/**
 * `keep` and `delete` are for a file that one side does not have. `ours` and `theirs` are those of Git, which can be the
 * wrong way round for the user.
 */
export type ConflictSide = "ours" | "theirs" | "keep" | "delete";

export type SideName = { name: string; hash: string | null; subject: string | null };

export type OperationRead = {
  /** Stands for the operation and the commit it stopped at. Pass it to the requests that change the operation. */
  token: string;
  summary: OperationSummary | null;
  files: ConflictFile[];
  filesTruncated?: true;
  /** The files whose conflicts were resolved since Git stopped, here or elsewhere. */
  resolved: string[];
  ours: SideName;
  /** For a revert this is the state before the commit, and has no hash. */
  theirs: SideName;
  /**
   * The commit that is not applied yet, and that a skip leaves out. Missing for a merge, and when the operation stopped
   * between two commits: then there is nothing to skip.
   */
  current?: HistoryCommit;
  /**
   * There is nothing to commit, so an operation can only be skipped or aborted: `already` when the changes of the
   * cherry-pick are on the branch, `resolved` when the user resolved the conflicts to what the branch has.
   */
  empty?: "already" | "resolved";
};

export type OperationStep =
  | ({ kind: "done" } & Done)
  | Stopped
  | { kind: "nothing" }
  /** The operation is no longer the one with this `token`. Nothing was changed. */
  | { kind: "moved" }
  /** Files with changes in them that were made after they were marked resolved, and that Git would leave out. */
  | { kind: "unstaged"; files: string[]; filesTruncated?: true }
  | { kind: "markers"; files: string[]; filesTruncated?: true }
  | { kind: "unresolved" };

export type OpenedFile = { kind: "opened" } | { kind: "refused"; path: string; detail: string };

/**
 * A file with staged and unstaged changes is in both of those. `untracked` has the files that were added with
 * `--intent-to-add` too, also when they are gone from the disk since then (`deleted`).
 */
export const CHANGE_SECTIONS = ["staged", "unstaged", "untracked"] as const;
export type ChangeSection = (typeof CHANGE_SECTIONS)[number];

export type ChangedEntry = {
  path: string;
  /**
   * `submodule`: another commit is checked out in it. `submoduleInside`: only files in it have changed, and there is
   * nothing to stage. `repository`: another repository that is no submodule, also one in the place of a tracked file.
   */
  kind: "modified" | "deleted" | "added" | "renamed" | "submodule" | "submoduleInside" | "repository";
  /** The path before a rename. Only a staged file whose contents did not change counts as renamed. */
  from?: string;
  /** A submodule that is new or gone, or a file in the place of one. */
  isSubmodule?: true;
};

export type ChangeList = {
  /** The first `MAX_CHANGED_FILES`, or fewer when they do not fit in the response. */
  files: ChangedEntry[];
  /** The two numbers are about all files. */
  count: number;
  /** How many can be staged or unstaged. */
  movable: number;
};

export type ChangesRead = {
  /** Stands for HEAD, the current branch and all that is staged. Pass it to `changes.commit`. */
  token: string;
  /** `RepoState.changedFiles`, but with a renamed file as one. */
  total: number;
  sections: Record<ChangeSection, ChangeList>;
  /** What is in progress, with the conflicts. Nothing can be staged, discarded or committed then. */
  operation: OperationRead | null;
  /** Of all, not only those in `operation`. */
  conflicts: number;
};

/** Files as the user picked them. `all` takes whole sections, with the files that were left out of the response. */
export type ChangePick = { files: { section: ChangeSection; path: string }[]; all: ChangeSection[] };

/** Whether a file can be staged, or unstaged when it is. A list with `all` leaves out the others. */
export const canMove = ({ kind }: ChangedEntry) => kind !== "repository" && kind !== "submoduleInside";

export const canDiscard = (section: ChangeSection, { kind, isSubmodule }: ChangedEntry) =>
  !isSubmodule &&
  (section === "unstaged" ? kind === "modified" || kind === "deleted" : section === "untracked" && kind === "added");

export type Staging =
  /**
   * `kept`: files that were picked and stay staged, because only Git still has what is staged of them: new ones that are
   * gone from the disk, and when unstaging, edited ones too. `files` are the first of them.
   */
  | ({ kind: "done"; kept?: { files: string[]; count: number } } & Done)
  /** None of the files is there anymore. */
  | { kind: "moved" }
  | { kind: "busy" };

export type DiscardReview =
  | {
      kind: "ready";
      /** Stands for the files and what is in them. */
      token: string;
      /** The first `MAX_CHANGED_FILES`, or fewer when they do not fit in the response. */
      files: string[];
      /** Of all, not only those in `files`. */
      count: number;
      /** How many of these also have a staged version, which they go back to. */
      stagedCount: number;
      /** How many untracked files could be deleted now, picked or not. */
      untrackedCount: number;
    }
  | { kind: "moved" }
  | { kind: "busy" };

export type Discarded =
  | ({ kind: "done" } & Done)
  /** Git stopped on the way, or some files still have changes. The lists have at most `MAX_CHANGED_FILES`. */
  | {
      kind: "partial";
      deleted: number;
      restored: number;
      /** Those that are gone from the disk now. Git still has the version that they were to go back to. */
      missing: string[];
      /** Those that are as they were, or still have changes. */
      left: string[];
      filesTruncated?: true;
      error?: AppError;
    }
  /** The files, or what is in them, are not what the user saw. Nothing was discarded. */
  | { kind: "moved" }
  | { kind: "busy" };

export type Committed =
  /** `files` are those of the commit. `isChanged`: a hook has committed something else than what was staged. */
  | ({ kind: "done"; files: number; isChanged?: true } & Done)
  /** HEAD or what is staged is not what the user saw. `head`: another branch is current. */
  | { kind: "moved"; head?: true }
  | { kind: "nothing" }
  | { kind: "noIdentity" }
  /** Nothing was committed. `isHook`: a hook has stopped it, and `detail` is what it said. */
  | { kind: "refused"; isHook?: true; detail?: string }
  | { kind: "busy" };

export type StashEntry = {
  index: number;
  hash: string;
  message: string;
  branch: string | null;
  /** The commit that it was made at. */
  base: Pick<Commit, "hash" | "subject">;
  at: number;
  files: string[];
  fileCount: number;
  filesTruncated?: true;
};

export type StashList = {
  entries: StashEntry[];
  /** The last ones did not fit in the response. */
  truncated?: true;
};

export type StashSeen = { index: number; hash: string };

/** Where the user saw that a stash would go: the commit of HEAD, and the current branch, null when it is detached. */
export type StashPlace = { head: string; branch: string | null };

export type StashResult =
  | ({ kind: "done" } & Done)
  | { kind: "nothing" }
  | { kind: "busy" }
  /** `head`: the list is as it was, but HEAD or the current branch is not. */
  | { kind: "moved"; head?: true }
  /** Conflicts are left to resolve. `kept`: the stash is still in the list. */
  | { kind: "stopped"; kept?: true }
  /** These files are in the way. Nothing was changed. */
  | { kind: "overlap"; files: string[]; filesTruncated?: true };

declare module "orca" {
  interface PluginRequests {
    /**
     * The focused workspace, for a panel that Orca told of one without its id. Orca keeps the id of some workspaces from
     * panels, such as those on paired servers, but tells it to the worker.
     */
    "workspace.focused": { input: undefined; output: Result<{ id: string; name: string }> };
    "repo.open": { input: WorkspaceInput; output: Result<RepoInfo> };
    "repo.state": { input: WorkspaceInput; output: Result<RepoState> };
    /** Whether HEAD, a ref, an upstream, a worktree, a remote, changed files, what is staged, the operation or stashes differ from `fingerprint`. */
    "repo.check": { input: WorkspaceInput & { fingerprint: string }; output: Result<{ changed: boolean }> };
    "graph.page": { input: WorkspaceInput & { skip: number; limit: number }; output: Result<GraphPage> };
    "graph.search": { input: SearchInput; output: Result<SearchPart> };
    "commit.details": { input: WorkspaceInput & { hash: string }; output: Result<CommitDetails> };
    /** Fetches from one remote, then reads its tags. */
    "remote.fetch": { input: WorkspaceInput & { remote: string }; output: Result<FetchedRemote> };
    /** Asks a remote for one tag. */
    "remote.tag": {
      input: WorkspaceInput & { remote: string; name: string };
      output: Result<{ objectId: string | null }>;
    };
    "branch.create": { input: WorkspaceInput & { name: string; commit: string }; output: Result<null> };
    "branch.update": { input: UpdateInput; output: Result<Updated> };
    "branch.rename": { input: WorkspaceInput & { name: string; newName: string }; output: Result<Done> };
    /** Changes the files of the worktree, and keeps the changes that are not committed. */
    "head.switch": { input: WorkspaceInput & { target: SwitchTarget }; output: Result<Switched> };
    /** Shows the workspace of another worktree of this repository in Orca. */
    "worktree.open": { input: WorkspaceInput & { path: string }; output: Result<OpenedWorktree> };
    "branch.lost": { input: LostInput; output: Result<LostCommits> };
    /** Compares the remote branch with the local one, and changes no ref. */
    "branch.reviewForcePush": { input: PushInput; output: Result<ForcePushReview> };
    /** Replaces the remote branch of the same name only if that still is at `lease`, the commit that was reviewed. */
    "branch.forcePush": { input: PushInput & { lease: string }; output: Result<Pushed> };
    /** With a blank `message` the tag is lightweight, otherwise annotated. `objectId` is that of the new tag. */
    "tag.create": {
      input: WorkspaceInput & { name: string; commit: string; message: string };
      output: Result<{ objectId: string }>;
    };
    /** Never overwrites anything on the remote. */
    "ref.push": { input: PushInput & { kind: "branch" | "tag" }; output: Result<Pushed> };
    "ref.delete": { input: DeleteInput; output: Result<Deletion> };
    "settings.read": { input: WorkspaceInput; output: Result<RepoSettings> };
    /** Replaces what the config file of the repository has in `seen`. Without a `value`, nothing is left there. */
    "settings.write": {
      input: WorkspaceInput & { key: SettingKey; seen: Setting["own"]; value: string | null };
      output: Result<Changed>;
    };
    /** Does not fetch. */
    "remote.add": { input: WorkspaceInput & { name: string; url: string }; output: Result<Done> };
    /** Without a `url` that stays as it is. */
    "remote.edit": {
      input: WorkspaceInput & { seen: SeenRemote; name: string; url: string | null };
      output: Result<Changed>;
    };
    /** Its remote branches go too, and no branch follows them anymore. */
    "remote.remove": { input: WorkspaceInput & { seen: SeenRemote }; output: Result<Changed> };
    /** Without an `upstream` the branch follows nothing anymore. */
    "branch.follow": {
      input: WorkspaceInput & { name: string; seen: Link | null; upstream: Link | null };
      output: Result<Changed>;
    };
    /** Opens the config file of the repository in the editor of Orca. */
    "config.open": { input: WorkspaceInput; output: Result<OpenedConfig> };
    "history.review": { input: HistoryInput; output: Result<HistoryReview> };
    "history.merge": { input: HistoryInput; output: Result<HistoryResult> };
    "history.rebase": { input: HistoryInput; output: Result<HistoryResult> };
    "history.pick": { input: HistoryInput; output: Result<HistoryResult> };
    "history.revert": { input: HistoryInput; output: Result<HistoryResult> };
    "operation.read": { input: WorkspaceInput; output: Result<OperationRead> };
    "operation.continue": {
      /** `restage` marks the files of `unstaged` resolved again as they are now. */
      input: WorkspaceInput & { token: string; restage?: true; confirmMarkers?: true };
      output: Result<OperationStep>;
    };
    "operation.skip": { input: WorkspaceInput & { token: string }; output: Result<OperationStep> };
    "operation.abort": { input: WorkspaceInput & { token: string }; output: Result<OperationStep> };
    /** Without a `side` the file is resolved as it is on disk, also when it is not there anymore. */
    "conflict.resolve": {
      input: WorkspaceInput & { token: string; path: string; side?: ConflictSide };
      output: Result<OperationStep>;
    };
    /** Opens a file of the worktree in the editor of Orca. */
    "file.open": { input: WorkspaceInput & { path: string }; output: Result<OpenedFile> };
    "changes.read": { input: WorkspaceInput; output: Result<ChangesRead> };
    /** Only `unstaged` and `untracked` files. */
    "changes.stage": { input: WorkspaceInput & { pick: ChangePick }; output: Result<Staging> };
    /** Only `staged` files. */
    "changes.unstage": { input: WorkspaceInput & { pick: ChangePick }; output: Result<Staging> };
    /** What `changes.discard` would do. Never for `staged` files. Reads all of the files. */
    "changes.review": { input: WorkspaceInput & { pick: ChangePick }; output: Result<DiscardReview> };
    /** Takes files back to their staged version, or else to the last commit, and deletes untracked ones. */
    "changes.discard": { input: WorkspaceInput & { pick: ChangePick; token: string }; output: Result<Discarded> };
    /** Commits all that is staged. */
    /** `branch` is the current one as the user saw it, null when HEAD is detached. */
    "changes.commit": {
      input: WorkspaceInput & { token: string; branch: string | null; message: string };
      output: Result<Committed>;
    };
    "stash.list": { input: WorkspaceInput; output: Result<StashList> };
    "stash.save": {
      input: WorkspaceInput & { message: string; includeUntracked: boolean };
      output: Result<StashResult>;
    };
    "stash.apply": { input: WorkspaceInput & StashSeen & StashPlace & { drop: boolean }; output: Result<StashResult> };
    "stash.drop": { input: WorkspaceInput & StashSeen; output: Result<StashResult> };
    "stash.branch": { input: WorkspaceInput & StashSeen & StashPlace & { name: string }; output: Result<StashResult> };
  }
}
