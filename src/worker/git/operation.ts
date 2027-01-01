import type { ConflictFile, HistoryCommit, OperationRead, OperationSummary, SideName } from "../../protocol";
import { MAX_CHANGED_FILES } from "../../protocol";
import { AppFailure } from "../errors";
import { digest } from "./digest";
import { mapBatches } from "./budget";
import { LITERAL_PATHS, readGit, type Repo } from "./repo";
import { readStatus, type Status } from "./status";

export type OperationSnapshot = {
  summary: OperationSummary | null;
  /** That of `OperationRead`. */
  token: string;
  /** Git stopped because the cherry-pick or the revert would change nothing. */
  isEmpty: boolean;
  /** The hash of `OperationRead.current`, or empty. */
  current: string;
  /** The lines of the state files. */
  files: Map<string, string[]>;
  status: Status;
  conflicts: Status["conflicts"];
  /** The commit that a rebase stopped at, and the branch that it moves. Both can be missing. */
  rebased: { commit: string; branch: string };
};

/**
 * Where Git notes an operation in the folder of a worktree. Any file of `rebase-merge` tells of a rebase, but some of
 * them have a line for every commit or a whole patch in them.
 */
const STATE_FILES = [
  ...["MERGE_HEAD", "MERGE_MSG", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge"],
  ...["sequencer/todo", "sequencer/head"],
  ...["head-name", "onto", "orig-head", "next", "last", "original-commit"].map((file) => `rebase-apply/${file}`),
  ...["git-rebase-todo*", "done", "patch", "rewritten*"].map((file) => `:(exclude,glob)rebase-merge/${file}`),
];

/** The lines of the state files. An empty file is not in here. */
async function readStateFiles(repo: Repo, signal?: AbortSignal): Promise<Map<string, string[]>> {
  const output = await readGit(
    // Only Git runs on the machine of the repository. This is how it prints files, as `path NUL line`.
    // Some builds of Git refuse an empty pattern.
    { ...repo, cwd: repo.gitDir },
    [
      ...["grep", "--no-index", "--no-color", "--no-line-number", "--no-column"],
      ...["-a", "-H", "-z", "-G", "-e", "^", "--", ...STATE_FILES],
    ],
    { signal },
    // 1 means that there are none.
    ({ exitCode }) => exitCode === 1,
  );
  const files = new Map<string, string[]>();
  for (const entry of output.split("\n").filter(Boolean)) {
    const [file, line] = entry.split("\0", 2);
    const lines = files.get(file);
    if (lines) lines.push(line);
    else files.set(file, [line]);
  }
  return files;
}

export async function readStashIndex(repo: Repo, signal?: AbortSignal): Promise<{ index: number; hash: string }[]> {
  const output = await readGit(repo, ["stash", "list", "--format=%gd%x00%H"], { signal });
  if (output.trim() === "") return [];
  return output
    .trimEnd()
    .split("\n")
    .map((line) => {
      const [ref, hash] = line.split("\0");
      const index = Number(/stash@\{(\d+)\}/.exec(ref)?.[1] ?? NaN);
      return { index, hash };
    })
    .filter(({ index, hash }) => Number.isInteger(index) && hash !== "");
}

export async function readOperation(repo: Repo, signal?: AbortSignal): Promise<OperationSnapshot> {
  const [status, files] = await Promise.all([readStatus(repo, signal), readStateFiles(repo, signal)]);
  const { conflicts, tracked, head } = status;
  const lineOf = (file: string) => files.get(file)?.[0] ?? "";
  const summary = summarize(files, conflicts.length);
  const rebased = {
    commit: lineOf("rebase-merge/stopped-sha") || lineOf("rebase-apply/original-commit"),
    branch: (lineOf("rebase-merge/head-name") || lineOf("rebase-apply/head-name")).replace(/^refs\/heads\//, ""),
  };
  // A submodule that only differs on disk is not a change of the operation.
  const isClean = tracked.every(({ isSubmoduleOnly }) => isSubmoduleOnly);
  // Resolving a file is a part of the operation, so the token is not about the conflicts.
  const point = summary && { ...summary, conflicts: undefined, total: undefined };
  return {
    summary,
    token: digest([head, point, rebased]),
    // Without the HEAD file the commit was made by hand, and `--continue` goes on with the next one.
    isEmpty:
      ((summary?.kind === "cherryPick" && files.has("CHERRY_PICK_HEAD")) ||
        (summary?.kind === "revert" && files.has("REVERT_HEAD"))) &&
      conflicts.length === 0 &&
      isClean,
    current: currentOf(summary, files, { conflicts: conflicts.length, isClean, commit: rebased.commit }),
    files,
    status,
    conflicts,
    rebased,
  };
}

/** The commit that is not applied yet. A rebase can also stop between two commits. */
function currentOf(
  summary: OperationSummary | null,
  files: Map<string, string[]>,
  { conflicts, isClean, commit }: { conflicts: number; isClean: boolean; commit: string },
): string {
  if (summary?.kind === "cherryPick" || summary?.kind === "revert") return summary.commit;
  if (summary?.kind !== "rebase") return "";
  const isMergeBackend = files.has("rebase-merge/head-name");
  // `amend`: Git stopped after it had made the commit, as at an `edit`, or in a squash, which has a MERGE_MSG and changes.
  // Without MERGE_MSG and without a change, it has not applied the commit and will run it again (some versions note it in
  // `stopped-sha`), or someone has made it.
  const hasMessage = files.has("MERGE_MSG");
  const isBetween = isClean
    ? files.has("rebase-merge/amend") || !hasMessage
    : files.has("rebase-merge/amend") && !hasMessage;
  return isMergeBackend && conflicts === 0 && isBetween ? "" : commit;
}

function summarize(files: Map<string, string[]>, conflicts: number): OperationSummary | null {
  const lineOf = (file: string) => files.get(file)?.[0] ?? "";
  const numberOf = (file: string) => {
    const number = Number(lineOf(file));
    return Number.isInteger(number) ? number : 0;
  };
  // For a detached HEAD, `head-name` says so in words.
  const headName = lineOf("rebase-merge/head-name") || lineOf("rebase-apply/head-name");
  const branch = headName.startsWith("refs/heads/") ? headName.slice("refs/heads/".length) : null;
  // First: a rebase also has the notes of the merge or the cherry-pick that it stopped in.
  if ([...files.keys()].some((file) => file.startsWith("rebase-merge/"))) {
    const [step, total] = [numberOf("rebase-merge/msgnum"), numberOf("rebase-merge/end")];
    return { kind: "rebase", onto: lineOf("rebase-merge/onto"), branch, step, total, conflicts };
  }
  if (files.has("rebase-apply/head-name")) {
    const [step, total] = [numberOf("rebase-apply/next"), numberOf("rebase-apply/last")];
    return { kind: "rebase", onto: lineOf("rebase-apply/onto"), branch, step, total, conflicts };
  }
  if (files.has("MERGE_HEAD")) return { kind: "merge", target: lineOf("MERGE_HEAD"), conflicts };
  if (files.has("CHERRY_PICK_HEAD")) return { kind: "cherryPick", commit: lineOf("CHERRY_PICK_HEAD"), conflicts };
  if (files.has("REVERT_HEAD")) return { kind: "revert", commit: lineOf("REVERT_HEAD"), conflicts };
  const todo = files.get("sequencer/todo");
  if (todo) {
    const command = todo.find((line) => !line.startsWith("#"))?.split(" ")[0];
    // The first command there can be the commit that is made already, so none is named.
    return { kind: command === "revert" ? "revert" : "cherryPick", commit: "", conflicts };
  }
  // Without `head-name` it is `git am`.
  if ([...files.keys()].some((file) => file.startsWith("rebase-apply/"))) return { kind: "am" };
  if (files.has("BISECT_START")) return { kind: "bisect" };
  return conflicts > 0 ? { kind: "conflicts", conflicts } : null;
}

export async function readOperationDetails(repo: Repo, signal?: AbortSignal): Promise<OperationRead> {
  return describeOperation(repo, await readOperation(repo, signal), signal);
}

export async function describeOperation(
  repo: Repo,
  operation: OperationSnapshot,
  signal?: AbortSignal,
): Promise<OperationRead> {
  const { summary, token, conflicts, isEmpty } = operation;
  const current = operation.current === "" ? undefined : await readHistoryCommit(repo, operation.current, signal);
  const sides = await sideNames(repo, operation, current, signal);
  const resolved = await readResolved(repo, signal);
  const open = new Set(conflicts.map(({ path }) => path));
  return {
    token,
    summary,
    files: await markBinary(repo, conflicts.slice(0, MAX_CHANGED_FILES), signal),
    ...(conflicts.length > MAX_CHANGED_FILES && { filesTruncated: true as const }),
    resolved: summary ? [...resolved].filter((path) => !open.has(path)).slice(0, MAX_CHANGED_FILES) : [],
    ...sides,
    ...(current && { current }),
    ...(isEmpty && { empty: resolved.size > 0 ? ("resolved" as const) : ("already" as const) }),
  };
}

/** Reads the files, so this is for the conflict screen and not for the automatic check. */
async function markBinary(repo: Repo, files: ConflictFile[], signal?: AbortSignal): Promise<ConflictFile[]> {
  const onBothSides = files.filter(({ kind }) => kind === "bothModified" || kind === "bothAdded");
  const options = ["--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules"];
  // Git compares the file on disk with one side. At first that is one of them, which has no difference.
  const outputs = await mapBatches(
    onBothSides.map(({ path }) => path),
    (batch) =>
      Promise.all(
        ["--ours", "--theirs"].map((side) =>
          readGit(repo, ["diff", ...options, side, "--", ...batch], { signal, env: LITERAL_PATHS }),
        ),
      ),
  ).catch((cause: unknown) => {
    // A partial clone may not have the contents. The conflicts are the same without this mark.
    if (cause instanceof AppFailure) return [];
    throw cause;
  });
  // In the place of a number of lines, a binary file has a dash.
  const records = outputs.flat().flatMap((output) => output.split("\0"));
  const binary = new Set(records.flatMap((record) => (record.startsWith("-\t-\t") ? [record.slice(4)] : [])));
  for (const path of await findMergedTexts(repo, [...binary], signal)) binary.delete(path);
  return files.map((file) => (binary.has(file.path) ? { ...file, binary: true } : file));
}

/**
 * The texts among files that a diff calls binary. With the attribute `-diff` it does so for a text too, but a merge does
 * not go by that and leaves conflict markers in it.
 */
async function findMergedTexts(repo: Repo, paths: string[], signal?: AbortSignal): Promise<string[]> {
  if (paths.length === 0) return [];
  const attributes = await readGit(repo, ["check-attr", "-z", "--stdin", "diff", "merge"], {
    signal,
    stdin: paths.map((path) => `${path}\0`).join(""),
  });
  // Path, attribute and value, over and over.
  const fields = attributes.split("\0");
  const values = new Map(
    fields.flatMap((path, at) => (at % 3 === 0 ? [[`${fields[at + 1]} ${path}`, fields[at + 2]]] : [])),
  );
  // With these, a merge leaves our side as it is.
  const isMergedAsBinary = (path: string) => ["unset", "binary"].includes(values.get(`merge ${path}`) ?? "");
  const unsure = paths.filter((path) => values.get(`diff ${path}`) === "unset" && !isMergedAsBinary(path));
  // Goes by the contents and not by `-diff`: `mode hash stage`, a tab, `i/-text` for a binary one and more, a tab, the path.
  const outputs = await mapBatches(unsure, (batch) =>
    readGit(repo, ["ls-files", "--unmerged", "--eol", "-z", "--", ...batch], { signal, env: LITERAL_PATHS }),
  );
  const entries = outputs.flatMap((output) => output.split("\0"));
  const binary = new Set(
    entries.flatMap((entry) => {
      const [, path] = /^\d+ \w+ [23]\ti\/-text [^\t]*\t(.*)$/s.exec(entry) ?? [];
      return path === undefined ? [] : [path];
    }),
  );
  return unsure.filter((path) => !binary.has(path));
}

/** The files whose conflicts were resolved since Git stopped. Git notes them until it starts the next merge. */
export async function readResolved(repo: Repo, signal?: AbortSignal): Promise<Set<string>> {
  // `mode hash stage`, a tab, and the path.
  const output = await readGit(repo, ["ls-files", "--resolve-undo", "-z"], { signal });
  const paths = output.split("\0").filter(Boolean);
  return new Set(paths.map((entry) => entry.slice(entry.indexOf("\t") + 1)));
}

export async function readHistoryCommit(repo: Repo, hash: string, signal?: AbortSignal): Promise<HistoryCommit> {
  const [commit] = await readHistoryCommits(repo, [hash], signal);
  return commit;
}

export async function readHistoryCommits(repo: Repo, hashes: string[], signal?: AbortSignal): Promise<HistoryCommit[]> {
  // Without a commit, `git log` would start at HEAD.
  if (hashes.length === 0) return [];
  const output = await readGit(
    repo,
    [
      ...["log", "--no-walk=unsorted", "-z", "--format=%H%x00%s%x00%an", "--encoding=UTF-8", "--no-show-signature"],
      ...[...hashes, "--"],
    ],
    { signal },
  );
  const fields = output.split("\0");
  // Git says nothing of a hash that names a file or a folder.
  if (fields.length < hashes.length * 3) {
    throw new AppFailure({ code: "git_failed", message: "This is not a commit." }, "a hash names another object");
  }
  return hashes.map((_, index) => {
    const [hash, subject, author] = fields.slice(index * 3, index * 3 + 3);
    return { hash, subject, author };
  });
}

const CURRENT_FILES: SideName = { name: "Current files", hash: null, subject: null };
const INCOMING_FILES: SideName = { name: "Incoming files", hash: null, subject: null };

const titleOf = ({ hash, subject }: HistoryCommit) => `${hash.slice(0, 7)} ${subject}`;

async function sideNames(
  repo: Repo,
  { summary, status, rebased }: OperationSnapshot,
  current: HistoryCommit | undefined,
  signal?: AbortSignal,
): Promise<{ ours: SideName; theirs: SideName }> {
  const { head } = status;
  const nameOfHead = async (): Promise<SideName> => {
    if (head.kind === "unborn") return { ...CURRENT_FILES, name: head.name };
    const named = await nameOfCommit(repo, head.commit, signal);
    return head.kind === "branch" ? { ...named, name: head.name } : named;
  };
  switch (summary?.kind) {
    case "rebase": {
      const ours = summary.onto ? await nameOfCommit(repo, summary.onto, signal) : CURRENT_FILES;
      const theirs = current
        ? { name: titleOf(current), hash: current.hash, subject: current.subject }
        : { ...INCOMING_FILES, name: rebased.branch || INCOMING_FILES.name };
      return { ours, theirs };
    }
    case "merge":
      return { ours: await nameOfHead(), theirs: await nameOfCommit(repo, summary.target, signal) };
    case "cherryPick":
      return {
        ours: await nameOfHead(),
        theirs: current ? await nameOfCommit(repo, current.hash, signal) : INCOMING_FILES,
      };
    case "revert":
      // Git takes back the commit, so what comes in is how it was before.
      return {
        ours: await nameOfHead(),
        theirs: current ? { ...INCOMING_FILES, name: `before ${titleOf(current)}` } : INCOMING_FILES,
      };
    case "conflicts":
    case "am":
    case "bisect":
    case undefined:
      return { ours: CURRENT_FILES, theirs: INCOMING_FILES };
    default: {
      const _exhaustive: never = summary;
      return _exhaustive;
    }
  }
}

async function nameOfCommit(repo: Repo, hash: string, signal?: AbortSignal): Promise<SideName> {
  const [commit, branch] = await Promise.all([readHistoryCommit(repo, hash, signal), findBranchAt(repo, hash, signal)]);
  return { name: branch ?? titleOf(commit), hash: commit.hash, subject: commit.subject };
}

/** The name of a local branch at the commit, or null. */
export async function findBranchAt(repo: Repo, hash: string, signal?: AbortSignal): Promise<string | null> {
  const argv = ["for-each-ref", "--count=1", `--points-at=${hash}`, "--format=%(refname:lstrip=2)", "refs/heads"];
  return (await readGit(repo, argv, { signal })).trim() || null;
}

/** Whether this worktree has an operation or unresolved conflicts that block file-changing starts. */
export function isBusy(summary: OperationSummary | null): boolean {
  return summary !== null;
}
