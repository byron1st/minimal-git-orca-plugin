import type { RemoteTags } from "../../protocol";
import { AppFailure, maskUrl } from "../errors";
import type { RunResult } from "../exec/runner";
import { fitting, RESPONSE_BUDGET } from "./budget";
import { REQUEST_TIMEOUT_MS } from "./change";
import { readGit, runRemoteGit, type Repo } from "./repo";
import { listCheckouts } from "./worktree";
import { withWriteLock } from "./writeLock";

/**
 * The remotes that have a URL, from the keys of the settings. One whose name has user info in it is left out, because
 * the name would have to be shown and sent back.
 */
export function remoteNames(keys: string[]): string[] {
  const names = keys.flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
  return [...new Set(names)].filter((name) => maskUrl(name) === name);
}

export async function listRemotes(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(repo, ["config", "--list", "--name-only", "-z"], { signal });
  return remoteNames(output.split("\0"));
}

const timeLeft = (deadline: number) => Math.max(1_000, deadline - performance.now());

/** Updates what the settings of the remote name. Never overwrites a local tag, nor a local branch that has other commits. */
export async function fetchRemote(repo: Repo, remote: string, deadline: number, signal?: AbortSignal): Promise<void> {
  await withWriteLock(repo.key, { signal, timeoutMs: REQUEST_TIMEOUT_MS }, async () => {
    for (const { argv, isForBranches } of await fetchCommands(repo, remote, signal)) {
      // Without `signal`: a fetch that has started runs to its end.
      await runRemoteGit(repo, argv, { timeoutMs: timeLeft(deadline) }, (result) =>
        keptOnlyOurs(result, isForBranches),
      );
    }
  });
}

/** Gets a commit that is the tip of a branch on the remote, given by its name or address, if it is not here yet. */
export async function fetchCommit(
  repo: Repo,
  remote: string,
  commit: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  const found = await readGit(repo, ["cat-file", "--batch-check"], { signal, stdin: `${commit}\n` });
  if (!found.endsWith("missing\n")) return;
  // Only the objects: no ref and no FETCH_HEAD.
  const options = ["--no-recurse-submodules", "--no-tags", "--no-write-fetch-head"];
  await withWriteLock(repo.key, { signal, timeoutMs: timeLeft(deadline) }, () =>
    runRemoteGit(repo, ["fetch", ...options, "--", remote, commit], { timeoutMs: timeLeft(deadline) }),
  );
}

/** Asks a remote for its tags. Git keeps no record of them. */
export async function readRemoteTags(
  repo: Repo,
  remote: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<RemoteTags> {
  const refs = await readRemoteRefs(repo, remote, null, { deadline, signal });
  const tags = refs.map(({ ref, objectId }) => ({ name: ref.slice("refs/tags/".length), objectId }));
  const kept = tags.slice(0, fitting(tags, RESPONSE_BUDGET));
  return { tags: kept, truncated: kept.length < tags.length };
}

/** Asks a remote, given by its name or address, where these refs are, by their full names, or all of its tags. Leaves out those it lacks. */
export async function readRemoteRefs(
  repo: Repo,
  remote: string,
  refs: string[] | null,
  { deadline, signal }: { deadline: number; signal?: AbortSignal },
): Promise<{ ref: string; objectId: string }[]> {
  const output = await runRemoteGit(
    repo,
    ["ls-remote", ...(refs ? [] : ["--tags"]), "--refs", "--", remote, ...(refs ?? [])],
    { timeoutMs: timeLeft(deadline), signal },
  );
  return (
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [objectId, ref] = line.split("\t");
        return { ref, objectId };
      })
      // Git also finds longer names that end with the one asked for.
      .filter(({ ref }) => refs === null || refs.includes(ref))
  );
}

export async function requireRemote(repo: Repo, remote: string, signal?: AbortSignal): Promise<void> {
  if ((await listRemotes(repo, signal)).includes(remote)) return;
  throw new AppFailure({ code: "git_failed", message: "This remote does not exist anymore." }, "unknown remote");
}

type FetchCommand = {
  argv: string[];
  /** Whether it can write local branches. */
  isForBranches: boolean;
};

/** What the settings say to fetch from a remote. */
async function readRefspecs(repo: Repo, remote: string, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(
    repo,
    ["config", "-z", "--get-all", `remote.${remote}.fetch`],
    { signal },
    // 1 means that there is none.
    ({ exitCode }) => exitCode === 1,
  );
  return output.split("\0").filter(Boolean);
}

/**
 * Whether Git keeps its record of where `ref` is on the remote in a local branch or tag. After a push it would
 * overwrite or delete that one without a check.
 */
export async function isTrackedByLocalRef(
  repo: Repo,
  remote: string,
  ref: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Git takes the first refspec that matches.
  const refspec = (await readRefspecs(repo, remote, signal)).find((each) => {
    const [before, after] = each.replace(/^\+/, "").split(":")[0].split("*");
    if (destination(each) === "") return false;
    if (after === undefined) return before === ref;
    return ref.length >= before.length + after.length && ref.startsWith(before) && ref.endsWith(after);
  });
  return refspec !== undefined && /^refs\/(heads|tags)\//.test(localName(refspec, ref));
}

/** The refspecs of the settings, but so that none of them can lose a tag or a commit of a branch that is only here. */
async function fetchCommands(repo: Repo, remote: string, signal?: AbortSignal): Promise<FetchCommand[]> {
  await requireRemote(repo, remote, signal);
  const refspecs = await readRefspecs(repo, remote, signal);
  // A submodule has remotes and settings of its own. Refspecs on the command line take the place of the configured
  // ones, which Git would follow as well without the `--refmap`.
  const fetch = (prune: "--prune" | "--no-prune", tags: "--tags" | "--no-tags", ...chosen: string[]) => [
    // Without a look at forced updates, Git takes every update for one that loses nothing.
    ...["fetch", "--show-forced-updates", "--no-recurse-submodules", prune, "--no-prune-tags", tags],
    ...(chosen.length > 0 ? ["--refmap="] : []),
    ...["--", remote, ...chosen],
  ];

  // A configured refspec for tags would delete tags that are only here and overwrite those that differ.
  const others = refspecs.filter((refspec) => !destination(refspec).startsWith("refs/tags/"));
  const exclusions = others.filter((refspec) => refspec.startsWith("^"));
  const chosen = others.filter((refspec) => !refspec.startsWith("^"));
  // Outside of `refs/remotes/`, pruning would delete refs that are only here.
  const isSafeToPrune = (refspec: string) => /^(refs\/remotes\/|$)/.test(destination(refspec));
  if (chosen.every(isSafeToPrune) && (others.length > 0 || refspecs.length === 0)) {
    const argv = fetch("--prune", "--tags", ...(others.length < refspecs.length ? others : []));
    return [{ argv, isForBranches: false }];
  }

  // One for everything, as in a mirror clone, would overwrite tags and branches too.
  const isForAll = (refspec: string) => includesFolder(destination(refspec), "refs/tags/");
  const isForBranches = (refspec: string) =>
    destination(refspec).startsWith("refs/heads/") || includesFolder(destination(refspec), "refs/heads/");
  // Without a `+`, Git keeps a branch that has commits of its own. Nor does it ever overwrite a tag then.
  const branches = chosen
    .filter(isForBranches)
    .map((refspec) => (isForAll(refspec) ? "refs/heads/*:refs/heads/*" : refspec.replace(/^\+/, "")));
  const isSameName = (refspec: string) => fullLocalName(refspec.split(":")[0]) === destination(refspec);
  const sameName = branches.filter(isSameName);
  // Git refuses all of a fetch that includes a branch which is checked out. An exclusion has the name on the remote, so
  // it only helps where both are the same.
  const checkouts = sameName.length > 0 ? await listCheckouts(repo, signal) : [];
  const checkedOut = checkouts.map(({ branch }) => `^refs/heads/${branch}`);

  // One by one, since an exclusion counts for every refspec of a command, and so does pruning.
  const command = (prune: "--prune" | "--no-prune", isForBranches: boolean, group: string[], ...excluded: string[]) =>
    group.length > 0 ? [{ argv: fetch(prune, "--no-tags", ...group, ...exclusions, ...excluded), isForBranches }] : [];
  const elsewhere = chosen.filter((refspec) => !isForBranches(refspec) && !isSafeToPrune(refspec));
  return [
    ...command("--no-prune", false, chosen.filter(isForAll), "^refs/tags/*", "^refs/heads/*"),
    ...command("--no-prune", false, elsewhere),
    ...command("--prune", false, chosen.filter(isSafeToPrune)),
    ...command("--no-prune", true, ["refs/tags/*:refs/tags/*", ...sameName], ...checkedOut),
    ...command(
      "--no-prune",
      true,
      branches.filter((refspec) => !isSameName(refspec)),
    ),
  ];
}

/** Whether a pattern such as `refs/*` takes in all of a folder such as `refs/tags/`. */
function includesFolder(pattern: string, folder: string): boolean {
  return pattern.includes("*") && folder.startsWith(pattern.slice(0, pattern.indexOf("*")));
}

/** The local side of a refspec such as `+refs/heads/*:refs/remotes/origin/*`, in full. Empty when it has none. */
function destination(refspec: string): string {
  return fullLocalName(refspec.split(":")[1] ?? "");
}

/** How Git reads a short name on the local side. */
function fullLocalName(ref: string): string {
  if (ref === "" || ref.startsWith("refs/")) return ref;
  return /^(heads|tags|remotes)\//.test(ref) ? `refs/${ref}` : `refs/heads/${ref}`;
}

/** Where a refspec that matches `ref` puts it here. */
function localName(refspec: string, ref: string): string {
  const [before, after = ""] = refspec.replace(/^\+/, "").split(":")[0].split("*");
  return destination(refspec).replace("*", () => ref.slice(before.length, ref.length - after.length));
}

/**
 * Git ends with 1 when it keeps a local tag that differs from the remote one, although it fetched all the rest. The
 * same goes for a branch.
 */
function keptOnlyOurs({ exitCode, stderr }: RunResult, isForBranches: boolean): boolean {
  const reason = isForBranches
    ? /\((would clobber existing tag|non-fast-forward)\)$/
    : /\(would clobber existing tag\)$/;
  const refused = stderr.split("\n").filter((line) => line.startsWith(" ! "));
  return exitCode === 1 && refused.length > 0 && refused.every((line) => reason.test(line));
}
