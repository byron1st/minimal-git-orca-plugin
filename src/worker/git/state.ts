import type { GraphPage, RepoState, SearchInput, SearchPart, Worktree } from "../../protocol";
import { fitting, jsonBytes, RESPONSE_BUDGET } from "./budget";
import { digest } from "./digest";
import { readLog, searchLog } from "./log";
import { readRefs, splitRemotePath, type Refs } from "./refs";
import { listRemotes } from "./remote";
import type { Repo } from "./repo";
import { readOperation, readStashIndex, type OperationSnapshot } from "./operation";
import { listWorktrees } from "./worktree";

export async function readState(repo: Repo, signal?: AbortSignal): Promise<RepoState> {
  const snapshot = await readSnapshot(repo, { track: true }, signal);
  const { refs, worktrees, remotes, operation, stashes } = snapshot;
  const { head, changedFiles, untrackedFiles } = operation.status;
  const remoteBranches = refs.remoteBranches
    .map(({ path, commit, at }) => ({ ...splitRemotePath(path, remotes), commit, at }))
    .filter(isBranch);

  let budget = RESPONSE_BUDGET - jsonBytes([worktrees, remotes, head]);
  const branches = refs.branches.slice(0, fitting(refs.branches, budget));
  budget -= jsonBytes(branches);
  // Tags can take what they need up to half, so that neither list pushes the other out.
  const forTags = Math.min(jsonBytes(refs.tags), budget / 2);
  const keptRemoteBranches = remoteBranches.slice(0, fitting(remoteBranches, budget - forTags));
  const tags = refs.tags.slice(0, fitting(refs.tags, budget - jsonBytes(keptRemoteBranches)));

  return {
    head,
    branches,
    branchesTruncated: branches.length < refs.branches.length,
    remoteBranches: keptRemoteBranches,
    remoteBranchesTruncated: keptRemoteBranches.length < remoteBranches.length,
    tags,
    tagsTruncated: tags.length < refs.tags.length,
    worktrees,
    remotes,
    changedFiles,
    untrackedFiles,
    operation: operation.summary,
    stashCount: stashes.length,
    fingerprint: fingerprintOf(snapshot),
    tips: digest(tipCommits(refs, worktrees)),
  };
}

export async function readFingerprint(repo: Repo, signal?: AbortSignal): Promise<string> {
  return fingerprintOf(await readSnapshot(repo, { track: false }, signal));
}

export async function readGraphPage(
  repo: Repo,
  { skip, limit }: { skip: number; limit: number },
  signal?: AbortSignal,
): Promise<GraphPage> {
  const { tips } = await readTips(repo, signal);
  return { ...(await readLog(repo, { tips, skip, limit }, signal)), tips: digest(tips) };
}

export async function searchGraph(
  repo: Repo,
  input: Omit<SearchInput, "workspaceId">,
  signal?: AbortSignal,
): Promise<SearchPart> {
  const { query, skip, limit } = input;
  const [{ refs, tips }, remotes] = await Promise.all([readTips(repo, signal), listRemotes(repo, signal)]);
  const named = commitsOfRefs(refs, query, remotes);
  return { ...(await searchLog(repo, { tips, query, named, skip, limit }, signal)), tips: digest(tips) };
}

/** `git svn` keeps refs such as `refs/remotes/trunk`, and `HEAD` only names the default branch. */
const isBranch = ({ branch }: { branch: string }) => branch !== "" && branch !== "HEAD";

/** The commits with a branch or a tag whose name has `query` in it. */
function commitsOfRefs({ branches, remoteBranches, tags }: Refs, query: string, remotes: string[]): Set<string | null> {
  const text = query.toLowerCase();
  const refs = [
    ...branches,
    ...remoteBranches.flatMap(({ path, commit }) =>
      isBranch(splitRemotePath(path, remotes)) ? { name: path, commit } : [],
    ),
    ...tags,
  ];
  return new Set(refs.filter(({ name }) => name.toLowerCase().includes(text)).map(({ commit }) => commit));
}

async function readTips(repo: Repo, signal?: AbortSignal): Promise<{ refs: Refs; tips: string[] }> {
  const [refs, worktrees] = await Promise.all([readRefs(repo, { track: false }, signal), listWorktrees(repo, signal)]);
  return { refs, tips: tipCommits(refs, worktrees) };
}

type Snapshot = {
  refs: Refs;
  worktrees: Worktree[];
  remotes: string[];
  operation: OperationSnapshot;
  stashes: Awaited<ReturnType<typeof readStashIndex>>;
};

async function readSnapshot(repo: Repo, options: { track: boolean }, signal?: AbortSignal): Promise<Snapshot> {
  const [refs, worktrees, remotes, operation, stashes] = await Promise.all([
    readRefs(repo, options, signal),
    listWorktrees(repo, signal),
    listRemotes(repo, signal),
    readOperation(repo, signal),
    readStashIndex(repo, signal),
  ]);
  return { refs, worktrees, remotes, operation, stashes };
}

/** Leaves out ahead, behind and gone: they follow from the refs, and a check does not compute them. */
function fingerprintOf({ refs, worktrees, remotes, operation, stashes }: Snapshot): string {
  const branches = refs.branches.map(({ name, commit, upstream }) => [
    name,
    commit,
    upstream && [upstream.remote, upstream.branch, upstream.ref],
  ]);
  const { status, summary, token, conflicts } = operation;
  return digest([
    branches,
    refs.remoteBranches,
    refs.tags,
    worktrees,
    [status.head, status.changedFiles, status.untrackedFiles],
    remotes,
    [summary, token, conflicts],
    stashes,
  ]);
}

/** Where the graph starts. Stashes are in none of these. */
function tipCommits({ branches, remoteBranches, tags }: Refs, worktrees: Worktree[]): string[] {
  const commits = [...branches, ...remoteBranches, ...tags, ...worktrees].map(({ commit }) => commit);
  return [...new Set(commits.filter((commit) => commit !== null))].sort();
}
