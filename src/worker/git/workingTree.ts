import { MAX_CHANGED_FILES, type AppError, type Done } from "../../protocol";
import { AppFailure, toDetail } from "../errors";
import type { Runner } from "../exec/runner";
import { orUnsettled, timeToChange } from "./change";
import { SUBMODULE } from "./inTheWay";
import { orNameTaken, readObjectId } from "./refName";
import { BASE_ENV, readGit, runGit, runRemoteGit, type Repo } from "./repo";

/** Where HEAD is. `branch` is null when it is detached, and `commit` before the first commit. */
export type Place = { branch: string | null; commit: string | null };

export async function readPlace(repo: Repo, signal?: AbortSignal): Promise<Place> {
  // 1 means that HEAD is detached.
  const isDetached = ({ exitCode }: { exitCode: number }) => exitCode === 1;
  const [ref, commit] = await Promise.all([
    readGit(repo, ["symbolic-ref", "--quiet", "HEAD"], { signal }, isDetached),
    readObjectId(repo, "HEAD", signal),
  ]);
  return { branch: ref.trim().replace(/^refs\/heads\//, "") || null, commit: commit || null };
}

type Command = {
  /** With `--quiet` where there is one. Git would end halfway when it prints something and nobody reads that anymore. */
  argv: string[];
  env?: Record<string, string>;
  stdin?: string;
  /** The files that the command brings, so that no folder of a submodule goes for them. */
  arriving?: Arriving;
  /** The refs that change with the files, as commands of `git update-ref --stdin`. */
  refs?: string[];
  /** For a caller that does not call `explainFailure`: `before` is not read then. */
  noBefore?: true;
};

/** How a command ended. `before` is what `git status` listed before it, null when that could not be read. */
export type Ran = { failure: AppFailure | null; stderr: string; exitCode: number; before: string | null };

/**
 * Runs a Git command that changes the files of the worktree. Whether it did what it was to do is for the caller to find
 * out: a merge that stops at a conflict fails too. For use inside of `changeFiles`.
 */
export async function runHistory(
  repo: Repo,
  { argv, env, stdin, arriving, refs = [], noBefore }: Command,
  deadline: number,
): Promise<Ran> {
  const { cwd } = repo;
  const [before] = await Promise.all([
    noBefore ? null : readChanges(repo).catch(() => null),
    arriving && keepSubmodules(repo, arriving, deadline),
  ]);
  // Git changes the files first. If it only then found a ref locked, it would leave them as they are.
  if (refs.length > 0) {
    const commands = ["start", ...refs, "prepare", "abort", ""].join("\n");
    const options = { cwd, env: BASE_ENV, stdin: commands, timeoutMs: timeToChange(deadline) };
    await orNameTaken(runGit(repo.runner, ["update-ref", "--stdin"], options));
  }

  // The command itself has no time limit, but it does not start when the answer is nearly due.
  timeToChange(deadline);
  // All that Git says, also when it succeeds or says more than fits into the detail of an error.
  let stderr = "";
  let exitCode = 0;
  const runner: Runner = {
    async run(...args) {
      const result = await repo.runner.run(...args);
      ({ stderr, exitCode } = result);
      return result;
    },
  };
  const options = {
    cwd,
    // `git merge` shows its progress in spite of `--quiet`, but not before this many seconds.
    env: { ...BASE_ENV, GIT_PROGRESS_DELAY: "1000000", GIT_EDITOR: "true", ...env },
    stdin,
    timeoutMs: Infinity,
  };
  // A partial clone may contact its remote here, for the contents of the files.
  const failure = await orUnsettled(runGit(runner, argv, options)).then(
    () => null,
    (cause: unknown) => {
      if (cause instanceof AppFailure) return cause;
      throw cause;
    },
  );
  return { failure, stderr, exitCode, before };
}

type FilesChange = Omit<Command, "arriving"> & {
  /** The commit whose files are to be there. */
  commit: string;
  /** Whether HEAD is where the command was to take it. */
  isDone(place: Place): boolean;
};

/** `runHistory` for a command that also takes HEAD or its branch to a known place. */
export async function runOnFiles(
  repo: Repo,
  { commit, isDone, ...command }: FilesChange,
  deadline: number,
): Promise<Done> {
  const ran = await runHistory(repo, { ...command, arriving: { tree: commit } }, deadline);
  const { failure, stderr } = ran;
  const place = await readPlace(repo).catch(() => null);

  if (!failure) {
    if (place && !isDone(place)) {
      const message = "Something else has changed HEAD at the same time.";
      throw new AppFailure({ code: "git_failed", message, unsettled: true }, "HEAD is not where Git took it");
    }
    return warningOf(stderr);
  }
  if (place && isDone(place)) return lateFailure(failure);
  // Git also fails after it has done everything, and only HEAD would tell.
  if (!place && filesInTheWay(stderr).files.length === 0) {
    throw new AppFailure({ ...failure.error, unsettled: true }, `${failure.message}, and HEAD is unreadable`);
  }
  throw await explainFailure(repo, { ...ran, failure });
}

/** What a command had to say that succeeded: Git goes on when it cannot write or remove a file. */
export function warningOf(stderr: string): Done {
  if (!/^(error|fatal): |^warning: unable to unlink /m.test(stderr)) return {};
  const message = "Git or a hook reported a problem on the way, so some files may not be as they should be.";
  return { warning: { code: "git_failed", message, detail: toDetail(stderr) } };
}

/** For a command that failed although it has done everything, such as when only a hook has failed. */
export function lateFailure({ error: { code, detail, unsettled } }: AppFailure): Done {
  const message = unsettled
    ? "Nobody saw how Git ended, so a hook of this repository may not have run."
    : "Git reported a problem at the end. A hook of this repository has probably failed.";
  return { warning: { code, message, detail } };
}

/** The error for a command that failed and left HEAD and no operation: which files stopped it, or that some changed. */
export async function explainFailure(
  repo: Repo,
  { failure, stderr, before }: Pick<Ran, "stderr" | "before"> & { failure: AppFailure },
): Promise<AppFailure> {
  const { detail, unsettled } = failure.error;
  const inTheWay = filesInTheWay(stderr);
  if (inTheWay.files.length > 0) {
    const message = "Changes that are not committed are in the way.";
    return new AppFailure({ code: "dirty_conflict", message, detail, ...inTheWay }, failure.message);
  }
  // Git says these before it touches a file, so that others have made any change since then.
  const isEarly = /index\.lock': File exists|cannot switch branch while|have not concluded your/.test(stderr);
  if (unsettled || isEarly) return failure;
  const after = await readChanges(repo).catch(() => null);
  if (before !== null && after === before) return failure;
  const isKnown = before !== null && after !== null;
  const message = `Git did not finish: some files ${isKnown ? "have" : "may have"} changed while it ran, but HEAD has not. Look at git status in a terminal before you go on.`;
  return new AppFailure({ code: "git_failed", message, detail }, `${failure.message}, with some files changed`);
}

/** What `git status` lists, only to compare it. */
export const readChanges = (repo: Repo) =>
  readGit(repo, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"]);

type Files = Required<Pick<AppError, "files">> & Pick<AppError, "filesTruncated">;

const NOTHING = "000000";

/** The commit that a command takes files from, and which of them it writes; without `paths` all that differ. */
export type Arriving = { tree: string; paths?: Set<string> };

/**
 * Rejects when a file or a link arrives in the place of a submodule or of a folder around one. Git would delete the
 * folder of the submodule then, with all that is in it.
 */
export async function keepSubmodules(repo: Repo, { tree, paths }: Arriving, deadline: number): Promise<void> {
  const options = ["--cached", "--raw", "-z", "--no-renames", "--ignore-submodules=none"];
  // A partial clone may contact its remote here, for the folders of the commit.
  const output = await runRemoteGit(repo, ["diff-index", ...options, tree, "--"], {
    timeoutMs: timeToChange(deadline),
  });
  const submodules: string[] = [];
  const arriving = new Set<string>();
  // `:<mode in the commit> <mode in the index> …`, and then the path.
  for (const [, theirs, ours, path] of output.matchAll(/:(\d+) (\d+) [^\0]*\0([^\0]*)\0/g)) {
    if (ours === SUBMODULE && theirs !== SUBMODULE) submodules.push(path);
    if (theirs !== NOTHING && theirs !== SUBMODULE && (!paths || paths.has(path))) arriving.add(path);
  }
  const isReplaced = (path: string) =>
    path.split("/").some((_, index, parts) => arriving.has(parts.slice(0, index + 1).join("/")));
  const replaced = submodules.filter(isReplaced);
  if (replaced.length === 0) return;
  // Those whose folder is not there have nothing to lose.
  const missing = new Set((await readGit(repo, ["ls-files", "--deleted", "-z"])).split("\0"));
  const kept = replaced.filter((path) => !missing.has(path));
  if (kept.length === 0) return;
  const message = "Git would delete submodule folders with all that is in them.";
  throw new AppFailure(
    { code: "dirty_conflict", message, ...firstOf(kept), areSubmodules: true },
    "a submodule is in the way",
  );
}

/** The files with changes that Git would have to overwrite. It checks that before it changes a file. */
export function filesInTheWay(stderr: string): Files {
  const files = new Set<string>();
  let isList = false;
  let isCut = false;
  let last = "";
  // Git has no machine format for this: a sentence for each reason, the paths, each after a tab, and what to do, or an
  // empty line. It cuts all of that off after 4 KiB, which can be in the middle of a path.
  for (const printed of stderr.split("\n")) {
    // A progress such as `Rebasing (1/2)` ends with a return, and the next text takes its place on the same line.
    const line = printed.slice(printed.lastIndexOf("\r") + 1);
    if (line.startsWith("\t")) {
      if (isList) files.add((last = line.slice(1)));
      continue;
    }
    if (last && /^(error: |Aborting$)/.test(line)) {
      files.delete(last);
      isCut = true;
    }
    last = "";
    isList = /^error: .*(files would be (overwritten|removed) by|would lose untracked files)/.test(line);
  }
  return isCut ? { ...firstOf([...files]), filesTruncated: true } : firstOf([...files]);
}

/** The first of a list of files, as many as a response takes. */
export const firstOf = (files: string[]): Files => ({
  files: files.slice(0, MAX_CHANGED_FILES),
  ...(files.length > MAX_CHANGED_FILES && { filesTruncated: true }),
});
