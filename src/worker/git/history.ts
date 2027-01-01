import type {
  Done,
  HistoryCommit,
  HistoryInput,
  HistoryParent,
  HistoryRefusal,
  HistoryResult,
  HistoryReview,
  OperationStep,
  OperationSummary,
  Stopped,
} from "../../protocol";
import { AppFailure, toDetail, UNKNOWN_FAILURE } from "../errors";
import { mapBatches } from "./budget";
import { afterChange, both, changeFiles, type Limits } from "./change";
import { findHiddenEdits, findInTheWay, HIDDEN_EDITS, HIDDEN_EDITS_ON_RESET, readIndex, refuseFiles } from "./inTheWay";
import {
  findBranchAt,
  isBusy,
  readHistoryCommit,
  readHistoryCommits,
  readOperation,
  readResolved,
  type OperationSnapshot,
} from "./operation";
import { findRef, invalidName, isRefName, readObjectId } from "./refName";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";
import {
  explainFailure,
  filesInTheWay,
  firstOf,
  lateFailure,
  runHistory,
  warningOf,
  type Arriving,
  type Ran,
} from "./workingTree";
import { readEffect, readLoggedPaths, readPaths } from "./written";

type Seen = Omit<HistoryInput, "workspaceId">;

/** How many commits a confirmation shows. */
const SHOWN_COMMITS = 3;

/**
 * What `git merge` prints for a target without a common ancestor. The review finds that out before it runs, and a merge
 * is the only command that says so.
 */
const UNRELATED = "fatal: refusing to merge unrelated histories";

export async function reviewHistory(repo: Repo, input: Seen, signal?: AbortSignal): Promise<HistoryReview> {
  return (await inspect(repo, input, signal)).review;
}

export async function runHistoryAction(repo: Repo, input: Seen, limits: Limits): Promise<HistoryResult> {
  const { deadline, signal } = limits;
  return changeFiles(repo, limits, async (): Promise<HistoryResult> => {
    const { review, arriving } = await inspect(repo, input, signal);
    if (review.kind === "unrelated") {
      const message = "These histories have no common ancestor.";
      throw new AppFailure({ code: "git_failed", message, detail: review.detail }, "unrelated histories");
    }
    if (review.kind !== "ready") return review;
    const command = {
      argv: await commandOf(repo, input, signal),
      env: { NO_OPTIONS: "" },
      ...(arriving && { arriving }),
      refs: [`verify HEAD ${input.head}`],
    };
    const ran = await runHistory(repo, command, deadline);
    const { failure } = ran;
    if (failure?.error.unsettled) throw failure;
    const after = await afterChange(readOperation(repo));
    const stopped = stoppedBy(ran, after, "start");
    if (stopped) return stopped;
    const { head } = after.status;
    const commit = head.kind === "unborn" ? "" : head.commit;
    const left = leftConflicts(after, ran.stderr);
    if (!failure) return { kind: "done", commit, ...both(warningOf(ran.stderr), left) };
    const branch = head.kind === "branch" ? head.name : null;
    if (commit !== input.head && branch === input.branch) {
      return { kind: "done", commit, ...both(lateFailure(failure), left) };
    }
    const error = await explainFailure(repo, { ...ran, failure });
    // An empty revert ends with 1 and leaves no operation. Other failures, such as that of a signature, end with 128.
    if (error === failure && input.action === "revert" && ran.exitCode === 1) return { kind: "nothing" };
    throw error;
  });
}

type Inspected =
  | { review: Extract<HistoryReview, { kind: "ready" }>; arriving: Arriving | null }
  | { review: HistoryRefusal | Extract<HistoryReview, { kind: "unrelated" }>; arriving?: undefined };

async function inspect(repo: Repo, input: Seen, signal?: AbortSignal): Promise<Inspected> {
  const { action, commit, head, branch } = input;
  const [{ summary, status }, isThere] = await Promise.all([
    readOperation(repo, signal),
    isTargetThere(repo, input, signal),
  ]);
  if (isBusy(summary)) return { review: { kind: "busy" } };
  const place = status.head;
  const isSeen =
    place.kind !== "unborn" && place.commit === head && (place.kind === "branch" ? place.name : null) === branch;
  if (!isSeen || !isThere) return { review: { kind: "moved" } };
  if (action === "rebase" && branch === null) return { review: { kind: "detachedRebase" } };
  if (!(await hasIdentity(repo, signal))) return { review: { kind: "noIdentity" } };
  const dirty = status.tracked.filter(({ isSubmoduleOnly }) => !isSubmoduleOnly);
  if (dirty.length > 0) return { review: { kind: "dirty", ...firstOf(dirty.map(({ path }) => path)) } };

  const isApplied = action === "pick" || action === "revert";
  const none: string[] = [];
  const [target, bases, parents] = await Promise.all([
    readHistoryCommit(repo, commit, signal),
    isApplied ? none : readMergeBases(repo, commit, signal),
    isApplied ? readParents(repo, commit, signal) : none,
  ]);
  if (action === "merge") {
    if (bases.length === 0) return { review: { kind: "unrelated", detail: UNRELATED } };
    if (bases.includes(commit)) return { review: { kind: "nothing" } };
  }
  if (parents.length > 1 && !input.mainline) {
    const [first, second] = await Promise.all(parents.slice(0, 2).map((hash) => describeParent(repo, hash, signal)));
    const more = parents.length - 2;
    return { review: { kind: "needsParent", target, parents: [first, second], ...(more > 0 && { more }) } };
  }

  const review = await describeAction(repo, input, { target, bases }, signal);
  if (review.kind !== "ready") return { review };
  const parent = parents[(input.mainline ?? 1) - 1] ?? null;
  const { written, arriving } = await readEffect(repo, input, { bases, parent }, signal);
  const ignored = await findInTheWay(repo, written, "ignored", signal);
  if (ignored.length > 0) return { review: { kind: "ignored", ...firstOf(ignored) } };
  refuseFiles(await findHiddenEdits(repo, await readIndex(repo, signal), written, signal), HIDDEN_EDITS);
  return { review, arriving };
}

/** Whether the target is still what the user picked: the commit, and the ref when they picked it by name. */
async function isTargetThere(repo: Repo, { commit, ref }: Seen, signal?: AbortSignal): Promise<boolean> {
  if (ref === undefined) return (await readObjectId(repo, `${commit}^{commit}`, signal)) === commit;
  if (!(await isRefName(repo, ref, signal))) throw invalidName(ref.startsWith("refs/tags/") ? "tag" : "branch");
  const found = await findRef(repo, ref, signal);
  return found !== null && (await readObjectId(repo, `${found.objectId}^{commit}`, signal)) === commit;
}

type Reviewed = Extract<HistoryReview, { kind: "ready" | "nothing" }>;

async function describeAction(
  repo: Repo,
  { action, commit, head, branch, noFf }: Seen,
  { target, bases }: { target: HistoryCommit; bases: string[] },
  signal?: AbortSignal,
): Promise<Reviewed> {
  const detached = branch === null && ({ detached: true } as const);
  switch (action) {
    case "merge": {
      const range = [`HEAD..${commit}`, "--"];
      const [count, newest] = await Promise.all([
        readGit(repo, ["rev-list", "--count", ...range], { signal }),
        listCommits(repo, [`--max-count=${SHOWN_COMMITS}`, ...range], signal),
      ]);
      return {
        kind: "ready",
        target,
        commits: await readHistoryCommits(repo, newest, signal),
        commitCount: Number(count),
        ...(bases.includes(head) && !noFf && { fastForward: true }),
        ...detached,
      };
    }
    case "rebase": {
      const [moving, merges, upstream] = await Promise.all([
        listMoving(repo, commit, signal),
        listCommits(repo, ["--merges", `${commit}..HEAD`, "--"], signal),
        branch === null ? null : readRemoteUpstream(repo, branch, signal),
      ]);
      const isOnTop = bases.includes(commit) && merges.length === 0;
      if (moving.length === 0 || isOnTop) return { kind: "nothing" };
      const own = upstream && new Set(await listCommits(repo, ["HEAD", `^${upstream.commit}`, "--"], signal));
      const isOnRemote = (hash: string) => own !== null && !own.has(hash);
      const count = moving.filter(isOnRemote).length;
      const shown = await readHistoryCommits(repo, moving.slice(0, SHOWN_COMMITS), signal);
      return {
        kind: "ready",
        target,
        commits: shown.map((each) => ({ ...each, ...(isOnRemote(each.hash) && { onRemote: true as const }) })),
        commitCount: moving.length,
        ...(upstream && count > 0 && { onRemote: { name: upstream.name, count } }),
        ...(merges.length > 0 && { flattensMerges: merges.length }),
      };
    }
    case "pick":
    case "revert":
      return { kind: "ready", target, commits: [target], commitCount: 1, ...detached };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** As the rebase does: without merge commits, and without those that the target has under another hash. */
async function listMoving(repo: Repo, onto: string, signal?: AbortSignal): Promise<string[]> {
  const range = ["--right-only", `${onto}...HEAD`, "--"];
  try {
    return await listCommits(repo, ["--no-merges", "--cherry-pick", ...range], signal);
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    // To compare changes reads files, which a partial clone may not have. Some of these can be on the target already.
    return listCommits(repo, ["--no-merges", ...range], signal);
  }
}

/**
 * Keeps the lines of a message that start with `#`, also when Git stops and the commit is made later. Only for messages
 * that have some: it also tidies up spaces, and cuts off what a hook adds to the end of a message.
 */
const KEEP_LINES = ["-c", "commit.cleanup=scissors"];
/** With `submodule.recurse`, going back overwrites the changes inside of submodules. */
export const NO_RECURSE = ["-c", "submodule.recurse=false"];

/** Otherwise Git leaves the title of a revert to the editor, and commits a placeholder without one. */
const REVERT_CONFIG = ["-c", "revert.reference=false"];

/** The user can have configured the opposite of these. */
const REBASE_CONFIG = ["autoStash", "updateRefs", "rebaseMerges"].flatMap((key) => ["-c", `rebase.${key}=false`]);

async function commandOf(repo: Repo, input: Seen, signal?: AbortSignal): Promise<string[]> {
  const { action, commit, branch, ref, noFf, mainline } = input;
  const parent = mainline ? ["-m", String(mainline)] : [];
  const rules = await readMessageRules(repo, signal);
  const config = [...NO_RECURSE, ...commentConfig(rules)];
  switch (action) {
    case "merge": {
      const message = ref === undefined ? null : await readMergeMessage(repo, commit, ref, signal);
      return [
        ...(message !== null && hasComments(message.split("\n"), rules) ? KEEP_LINES : []),
        ...config,
        // Options for this branch alone would win over ours. Not with `-c`: the name of a branch can have a `=`.
        ...(branch === null ? [] : [`--config-env=branch.${branch}.mergeOptions=NO_OPTIONS`]),
        ...["merge", "--quiet", "--no-edit", "--no-stat", "--no-progress", noFf ? "--no-ff" : "--ff"],
        // The message has the log already when the user has configured one.
        ...(message === null ? [] : ["--no-log", "-m", message]),
        commit,
      ];
    }
    case "rebase": {
      const keep = await keepFor(repo, [`${commit}..HEAD`], rules, signal);
      return [...keep, ...config, ...REBASE_CONFIG, "rebase", commit];
    }
    case "pick": {
      const keep = await keepFor(repo, ["--no-walk", commit], rules, signal);
      return [...keep, ...config, "cherry-pick", "--no-edit", ...parent, commit];
    }
    case "revert":
      // With this config, no line of the message that Git writes starts with a `#`.
      return [...config, ...REVERT_CONFIG, "revert", "--no-edit", ...parent, commit];
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** The message that Git gives a merge of `ref`. The merge itself gets the commit that the user saw, and knows no name. */
async function readMergeMessage(repo: Repo, commit: string, ref: string, signal?: AbortSignal): Promise<string> {
  const [, folder, name] = /^refs\/(heads|remotes|tags)\/(.*)$/.exec(ref) ?? [];
  const isTag = folder === "tags";
  const kind = folder === "heads" ? "branch" : isTag ? "tag" : "remote-tracking branch";
  // With the hash of an annotated tag, Git puts the message of the tag into that of the merge.
  const object = (isTag && (await findRef(repo, ref, signal))?.objectId) || commit;
  const message = await readGit(repo, ["fmt-merge-msg"], { signal, stdin: `${object}\t\t${kind} '${name}' of .\n` });
  if (!isTag || !/^-----BEGIN /m.test(await readGit(repo, ["cat-file", "-p", object], { signal }))) return message;
  // For a signed tag Git adds comments about the signature, which `git merge` takes out again after its editor.
  const { comment } = await readMessageRules(repo, signal);
  return message
    .split("\n")
    .filter((line) => !line.startsWith(comment))
    .join("\n");
}

type MessageRules = {
  /** What a comment of Git starts with. */
  comment: string;
  /**
   * With `core.commentChar=auto`, the versions of Git differ in what they pick. Newer ones take all lines at the end of
   * a message that start with a `#` for their own comments, those of the user too. So we pick, and tell Git.
   */
  isAuto: boolean;
  /** Whether a merge and a rebase take comments out of a message that they stopped with. */
  isStripping: boolean;
};

async function readMessageRules(repo: Repo, signal?: AbortSignal): Promise<MessageRules> {
  const argv = ["config", "--get-regexp", "^(core\\.commentchar|commit\\.cleanup)$"];
  const output = await readGit(repo, argv, { signal }, ({ exitCode }) => exitCode === 1);
  // A key, a space and the value. The last one of a key counts.
  const config = new Map(output.split("\n").map((line) => [line.split(" ", 1)[0], line.slice(line.indexOf(" ") + 1)]));
  const comment = config.get("core.commentchar") ?? "#";
  const isAuto = comment === "auto";
  const isStripping = /^(default|strip)$/.test(config.get("commit.cleanup") ?? "default");
  return { comment: isAuto ? "#" : comment, isAuto, isStripping };
}

/** The comment character that we have picked. Without `auto`, it is that of the user. */
const commentConfig = ({ comment, isAuto }: MessageRules) => (isAuto ? ["-c", `core.commentChar=${comment}`] : []);

const CONFLICT_LIST = " Conflicts:";
const SQUASH = " This is a combination of";
/** How the comments start that Git itself puts under a message, after the comment character. */
const GIT_COMMENTS = [CONFLICT_LIST, " gpg", " -----BEGIN ", SQUASH];

/** Those that Git picks from with `auto`. */
const COMMENT_CHARS = [..."#;@!$%^&|:"];

const startsGitComments = (line: string, comment: string) =>
  GIT_COMMENTS.some((start) => line.startsWith(comment + start));

const isScissors = (line: string) => / -{24} >8 -{24}$/.test(line);

/** Whether a message has lines that Git could take for comments. */
const hasComments = (lines: string[], { comment }: MessageRules) => lines.some((line) => line.startsWith(comment));

/** `KEEP_LINES` when one of the commits needs it. */
async function keepFor(repo: Repo, revisions: string[], rules: MessageRules, signal?: AbortSignal): Promise<string[]> {
  const messages = await readGit(repo, ["log", "--format=%B", "--no-show-signature", ...revisions, "--"], { signal });
  return hasComments(messages.split("\n"), rules) ? KEEP_LINES : [];
}

/**
 * Whether to continue with `KEEP_LINES`: when the message was written with it, or a hook has stopped the commit before
 * Git put comments of its own there. Otherwise those would be committed, and in a rebase those of a later squash too.
 */
function canKeepLines(files: OperationSnapshot["files"], kind: InProgress["kind"], rules: MessageRules): boolean {
  const message = files.get("MERGE_MSG") ?? [];
  if (!hasComments(message, rules)) return false;
  return (
    message.some(isScissors) || (kind !== "rebase" && !message.some((line) => startsGitComments(line, rules.comment)))
  );
}

/** The message that an operation has stopped with. */
const messageIn = (files: OperationSnapshot["files"], kind: InProgress["kind"]) =>
  files.get(kind === "rebase" ? "rebase-merge/message" : "MERGE_MSG") ?? [];

/** The lines of the user that Git would take for comments: those above what Git has put under the message. */
function ownComments(message: string[], comment: string): string[] {
  // The last list: the message of the user can have one from an earlier merge.
  const list = message.findLastIndex((line) => line.startsWith(comment + CONFLICT_LIST));
  const other = message.findIndex(
    (line) => isScissors(line) || (startsGitComments(line, comment) && !line.startsWith(comment + CONFLICT_LIST)),
  );
  const ends = [list, other].filter((at) => at !== -1);
  return message.slice(0, Math.min(message.length, ...ends)).filter((line) => line.startsWith(comment));
}

/**
 * The rules for going on with a stopped operation. With `auto`, the character is the one that the comments of Git have
 * there, so that they go. When lines of the user would go too, it is one that no line starts with, so that all stay.
 */
function rulesToContinue(files: OperationSnapshot["files"], kind: InProgress["kind"], rules: MessageRules) {
  if (!rules.isAuto) return rules;
  const noted = [...(files.get("MERGE_MSG") ?? []), ...messageIn(files, kind)].findLast(
    (line) => COMMENT_CHARS.includes(line[0]) && startsGitComments(line, line[0]),
  );
  const found = { ...rules, comment: noted?.[0] ?? "#" };
  const message = messageIn(files, kind);
  if (canKeepLines(files, kind, found) || ownComments(message, found.comment).length === 0) return found;
  // A squash has many comments of Git between the lines of the user, and all would stay.
  if (message.some((line) => line.startsWith(found.comment + SQUASH))) return found;
  const free = COMMENT_CHARS.find((char) => !message.some((line) => line.startsWith(char)));
  return free === undefined ? found : { ...rules, comment: free };
}

/**
 * The warning when the message of the commit that was stopped has ended up with the list of Git, which can be after
 * `rulesToContinue`. `before` is where HEAD was: more commits can have been made on top.
 */
async function keptList(repo: Repo, before: string): Promise<Done> {
  const options = ["-z", "--reverse", "--first-parent", "--format=%B", "--no-show-signature"];
  const messages = await readGit(repo, ["log", ...options, `${before}..HEAD`, "--"]);
  const lines = messages.split("\0", 1)[0].split("\n");
  const at = lines.findLastIndex((line) => COMMENT_CHARS.includes(line[0]) && line.slice(1).startsWith(CONFLICT_LIST));
  if (at === -1) return {};
  const text =
    "Git left its list of the conflicts in the commit message, because of your settings core.commentChar or commit.cleanup.";
  return { warning: { code: "git_failed", message: text, detail: toDetail(lines.slice(at).join("\n")) } };
}

/** The warning for lines of the message that Git has taken for comments and left out of the commit. */
function droppedLines(
  files: OperationSnapshot["files"],
  kind: InProgress["kind"],
  { comment, isStripping }: MessageRules,
): Done {
  // A cherry-pick and a revert take comments out whatever `commit.cleanup` says.
  if (!isStripping && (kind === "merge" || kind === "rebase")) return {};
  const lost = ownComments(messageIn(files, kind), comment);
  if (lost.length === 0) return {};
  const named = lost.slice(0, 3).map((line) => `"${line}"`);
  const text = `Git read these lines of the commit message as comments and left them out: ${named.join(", ")}${lost.length > 3 ? " and more" : ""}.`;
  return { warning: { code: "git_failed", message: text, detail: toDetail(lost.join("\n")) } };
}

/** Git ends an operation also when the changes that it had set aside come back with conflicts. */
function leftConflicts({ conflicts }: OperationSnapshot, stderr: string): Done {
  if (conflicts.length === 0) return {};
  const message =
    "Some files are left with conflicts, from changes that Git had set aside and put back. They are also still in the stash list.";
  return { warning: { code: "git_failed", message, detail: toDetail(stderr) } };
}

export async function hasIdentity(repo: Repo, signal?: AbortSignal): Promise<boolean> {
  const read = async (key: string) =>
    (await readGit(repo, ["config", "--get", key], { signal }, ({ exitCode }) => exitCode === 1)).trim();
  const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
  return name !== "" && email !== "";
}

async function readParents(repo: Repo, commit: string, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(repo, ["rev-list", "--parents", "-n", "1", commit, "--"], { signal });
  return output.trim().split(" ").slice(1);
}

async function describeParent(repo: Repo, hash: string, signal?: AbortSignal): Promise<HistoryParent> {
  const [{ subject }, name] = await Promise.all([
    readHistoryCommit(repo, hash, signal),
    findBranchAt(repo, hash, signal),
  ]);
  return { hash, subject, name };
}

/** All merge bases of HEAD and a commit. More than one after merges in both directions. */
async function readMergeBases(repo: Repo, commit: string, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(
    repo,
    ["merge-base", "--all", "HEAD", commit],
    { signal },
    ({ exitCode }) => exitCode === 1,
  );
  return output.split("\n").filter(Boolean);
}

async function listCommits(repo: Repo, revisions: string[], signal?: AbortSignal): Promise<string[]> {
  return (await readGit(repo, ["rev-list", ...revisions], { signal })).split("\n").filter(Boolean);
}

/** The remote branch that a local one follows, never another local branch, or null. */
async function readRemoteUpstream(
  repo: Repo,
  branch: string,
  signal?: AbortSignal,
): Promise<{ name: string; commit: string } | null> {
  const argv = ["for-each-ref", "--format=%(upstream)", `refs/heads/${branch}`];
  const ref = (await readGit(repo, argv, { signal })).trim();
  if (!ref.startsWith("refs/remotes/")) return null;
  const commit = await readObjectId(repo, ref, signal);
  return commit === "" ? null : { name: ref.slice("refs/remotes/".length), commit };
}

type InProgress = Extract<OperationSummary, { kind: "merge" | "rebase" | "cherryPick" | "revert" }>;

const NAMES: Record<InProgress["kind"], string> = {
  merge: "merge",
  rebase: "rebase",
  cherryPick: "cherry-pick",
  revert: "revert",
};

/** The operations that can be ended here. */
function inProgress(summary: OperationSummary | null): InProgress | null {
  if (!summary || summary.kind === "conflicts" || summary.kind === "am" || summary.kind === "bisect") return null;
  return summary;
}

type Verb = "start" | "continue" | "skip" | "abort";

/**
 * The result when an operation is in progress after a command, or null. Git also fails when it stops for the user, so
 * only the state of the repository tells whether something went wrong. `before` is the token before the command.
 */
function stoppedBy(
  { failure, stderr }: Ran,
  { summary, conflicts, isEmpty, token }: OperationSnapshot,
  verb: Verb,
  before?: string,
): Stopped | null {
  const operation = inProgress(summary);
  if (!operation) return null;
  const isForUser = conflicts.length > 0 || isEmpty;
  // With another token Git has gone on: a skip has dropped its commit, and a continue has made it.
  const hasMoved = before !== undefined && token !== before;
  // A skip that comes to the next conflict has worked, and one that is still at the same commit has not.
  if (!failure || (isForUser && verb !== "abort" && (verb !== "skip" || hasMoved))) return { kind: "stopped" };
  const name = NAMES[operation.kind];
  const { code, message, detail } = failure.error;
  const inTheWay = filesInTheWay(stderr);
  const isNext = verb === "skip" && hasMoved;
  const reason =
    inTheWay.files.length > 0
      ? "Files that are not committed are in the way."
      : message !== UNKNOWN_FAILURE
        ? message
        : verb === "skip" && !isNext
          ? "Git could not skip the commit."
          : verb === "abort"
            ? `Git could not abort the ${name}.`
            : isNext || operation.kind === "rebase"
              ? "Git could not go on with the next commit."
              : "Git could not make the commit.";
  const isResolved = verb === "continue" && !hasMoved && conflicts.length === 0;
  const rest = `The ${name} is still in progress${isResolved ? ", and your files stay resolved" : ""}.`;
  const files = inTheWay.files.length > 0 && inTheWay;
  return { kind: "stopped", error: { code, message: `${reason} ${rest}`, detail, ...files } };
}

const COMMANDS: Record<InProgress["kind"], string[]> = {
  merge: ["merge"],
  rebase: [...REBASE_CONFIG, "rebase"],
  cherryPick: ["cherry-pick"],
  revert: [...REVERT_CONFIG, "revert"],
};

export async function continueOperation(
  repo: Repo,
  { token, restage, confirmMarkers }: { token: string; restage?: true; confirmMarkers?: true },
  limits: Limits,
): Promise<OperationStep> {
  return step(repo, { token, verb: "continue" }, limits, async ({ conflicts, status }) => {
    if (conflicts.length > 0) return { kind: "unresolved" };
    // `add` would record the commit that is checked out in a submodule, which need not be the one that was chosen.
    const edited = status.tracked.filter(({ isUnstaged, isSubmodule }) => isUnstaged && !isSubmodule);
    const changed = edited.map(({ path }) => path);
    const resolved = changed.length === 0 ? new Set<string>() : await readResolved(repo, limits.signal);
    const unstaged = changed.filter((path) => resolved.has(path));
    if (unstaged.length > 0) {
      if (!restage) return { kind: "unstaged", ...firstOf(unstaged) };
      const argv = ["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"];
      const command = { argv, env: LITERAL_PATHS, stdin: unstaged.join("\0"), noBefore: true as const };
      const { failure } = await runHistory(repo, command, limits.deadline);
      if (failure) throw failure;
    }
    if (confirmMarkers) return null;
    const markers = await readMarkers(repo, limits.signal);
    return markers.length > 0 ? { kind: "markers", ...firstOf(markers) } : null;
  });
}

export async function skipOperation(repo: Repo, token: string, limits: Limits): Promise<OperationStep> {
  return step(repo, { token, verb: "skip" }, limits, ({ summary, current }) => {
    // Git has no `merge --skip`.
    if (summary?.kind === "merge") return { kind: "nothing" };
    if (current !== "") return null;
    const message =
      "There is no commit to skip here: Git has not applied the next one yet, or the last one is made already. Continue goes on with the rest. Nothing was changed.";
    throw new AppFailure({ code: "git_failed", message }, "no commit to skip");
  });
}

export async function abortOperation(repo: Repo, token: string, limits: Limits): Promise<OperationStep> {
  return step(repo, { token, verb: "abort" }, limits, () => null);
}

/** Runs `--continue`, `--skip` or `--abort`, if the operation is the one with `token` and `check` has no answer. */
async function step(
  repo: Repo,
  { token, verb }: { token: string; verb: Exclude<Verb, "start"> },
  limits: Limits,
  check: (before: OperationSnapshot) => OperationStep | null | Promise<OperationStep | null>,
): Promise<OperationStep> {
  return changeFiles(repo, limits, async () => {
    const before = await readOperation(repo, limits.signal);
    const operation = inProgress(before.summary);
    if (!operation) return { kind: "nothing" };
    if (before.token !== token) return { kind: "moved" };
    const answer = await check(before);
    if (answer) return answer;

    await keepUnseen(repo, operation.kind, verb, before, limits.signal);
    const rules =
      verb === "abort"
        ? null
        : rulesToContinue(before.files, operation.kind, await readMessageRules(repo, limits.signal));
    const keeps = rules !== null && canKeepLines(before.files, operation.kind, rules);
    const isCommit = verb === "continue" && (operation.kind === "cherryPick" || operation.kind === "revert");
    const argv = [
      ...(keeps ? KEEP_LINES : []),
      ...(rules ? commentConfig(rules) : []),
      ...NO_RECURSE,
      ...COMMANDS[operation.kind],
      `--${verb}`,
      // Without it, Git takes the comments out of these.
      ...(keeps && isCommit ? ["--edit"] : []),
    ];
    const ran = await runHistory(repo, { argv, noBefore: true }, limits.deadline);
    const { failure, stderr } = ran;
    if (failure?.error.unsettled) throw failure;
    const after = await afterChange(readOperation(repo));
    const isCommitted = verb === "continue" && commitOf(after) !== commitOf(before);
    const lost = isCommitted && rules && !keeps ? droppedLines(before.files, operation.kind, rules) : {};
    // Only with `auto` can Git take its list for text of the user.
    const isListed = isCommitted && rules?.isAuto && !keeps;
    const kept = isListed ? await afterChange(keptList(repo, commitOf(before))) : {};
    const told = both(lost, kept);
    const stopped = stoppedBy(ran, after, verb, token);
    if (stopped) return { ...stopped, ...told };
    const said = failure
      ? lateFailure(failure)
      : /You seem to have moved HEAD/.test(stderr)
        ? keptCommits(stderr)
        : warningOf(stderr);
    return { kind: "done", ...both(both(said, leftConflicts(after, stderr)), told) };
  });
}

const commitOf = ({ status: { head } }: OperationSnapshot) => (head.kind === "unborn" ? "" : head.commit);

/**
 * Rejects when a step would overwrite what `git status` does not show: ignored files where it goes back, and edits in
 * assume-unchanged files where it writes. A rebase that is aborted or skips resets every file.
 */
async function keepUnseen(
  repo: Repo,
  kind: InProgress["kind"],
  verb: Exclude<Verb, "start">,
  { files }: OperationSnapshot,
  signal?: AbortSignal,
): Promise<void> {
  if (verb === "continue" && kind !== "rebase") return;
  const lineOf = (file: string) => files.get(file)?.[0] ?? "";
  const origHead = lineOf("rebase-merge/orig-head") || lineOf("rebase-apply/orig-head");
  let written: string[];
  if (verb === "continue") {
    // What the commits of the rebase write, those that are done too.
    const onto = lineOf("rebase-merge/onto") || lineOf("rebase-apply/onto");
    written = origHead && onto ? await readLoggedPaths(repo, `${onto}..${origHead}`, signal) : [];
  } else {
    const options = ["--cached", "--name-only", "-z", "--no-renames", "--ignore-submodules=none"];
    const staged = await readGit(repo, ["diff-index", ...options, "HEAD", "--"], { signal });
    // Where HEAD goes back to. A single cherry-pick or revert stays where it is.
    const back = verb === "skip" ? "" : kind === "rebase" ? origHead : kind === "merge" ? "" : lineOf("sequencer/head");
    const gone = back ? await readPaths(repo, ["HEAD", back], signal) : [];
    written = [...staged.split("\0").filter(Boolean), ...gone];
    const message =
      "These ignored files are where Git would write, and it would overwrite them without a word. Move them away first. Nothing was changed.";
    refuseFiles(await findInTheWay(repo, written, "ignored", signal), message);
  }
  const isReset = kind === "rebase" && verb !== "continue";
  const index = await readIndex(repo, signal);
  const message = verb === "continue" ? HIDDEN_EDITS : HIDDEN_EDITS_ON_RESET;
  refuseFiles(await findHiddenEdits(repo, index, isReset ? null : written, signal), message);
}

/** For an abort after someone has made a commit: Git ends the operation, and does not go back over that. */
function keptCommits(stderr: string): Done {
  const message = "HEAD has moved since this started, so Git left the new commits where they are.";
  return { warning: { code: "git_failed", message, detail: toDetail(stderr) } };
}

/** The files with conflict markers in what Git would commit. Those that the operation did not change are not looked at. */
async function readMarkers(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const options = ["--cached", "--name-only", "-z", "--no-renames", "--diff-filter=d"];
  const changed = (await readGit(repo, ["diff-index", ...options, "HEAD", "--"], { signal }))
    .split("\0")
    .filter(Boolean);
  // The user can have configured another kind of pattern. `-a`: attributes can call a text a binary file.
  const grep = ["grep", "--cached", "--no-recurse-submodules", "-G", "-a", "-l", "-z", "--no-color", "-e", "^<<<<<<<"];
  const found = await mapBatches(changed, (batch) =>
    readGit(
      repo,
      [...grep, "--", ...batch],
      { signal, env: LITERAL_PATHS },
      // 1 means that there are none.
      ({ exitCode }) => exitCode === 1,
    ),
  );
  return found.flatMap((output) => output.split("\0").filter(Boolean));
}
