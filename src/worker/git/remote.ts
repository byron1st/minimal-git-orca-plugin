import type { RemoteTags } from "../../protocol";
import { AppFailure } from "../errors";
import type { RunResult } from "../exec/runner";
import { fitting, RESPONSE_BUDGET } from "./budget";
import { REQUEST_TIMEOUT_MS } from "./change";
import { readGit, runRemoteGit, type Repo } from "./repo";
import { withWriteLock } from "./writeLock";

/** Names of the remotes that have a URL. */
export async function listRemotes(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(repo, ["config", "--list", "--name-only", "-z"], { signal });
  const names = output.split("\0").flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
  return [...new Set(names)];
}

const timeLeft = (deadline: number) => Math.max(1_000, deadline - performance.now());

export async function fetchRemote(repo: Repo, remote: string, deadline: number, signal?: AbortSignal): Promise<void> {
  await withWriteLock(repo.key, { signal, timeoutMs: REQUEST_TIMEOUT_MS }, async () => {
    for (const argv of await fetchCommands(repo, remote, signal)) {
      // Without `signal`: a fetch that has started runs to its end.
      await runRemoteGit(repo, argv, { timeoutMs: timeLeft(deadline) }, isOnlyTagClash);
    }
  });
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

async function fetchCommands(repo: Repo, remote: string, signal?: AbortSignal): Promise<string[][]> {
  await requireRemote(repo, remote, signal);
  const output = await readGit(
    repo,
    ["config", "-z", "--get-all", `remote.${remote}.fetch`],
    { signal },
    // 1 means that there is none.
    ({ exitCode }) => exitCode === 1,
  );
  const refspecs = output.split("\0").filter(Boolean);
  // A submodule has remotes and settings of its own.
  const fetch = (prune: "--prune" | "--no-prune", tags: "--tags" | "--no-tags", ...chosen: string[]) => [
    ...["fetch", "--no-recurse-submodules", prune, "--no-prune-tags", tags, "--", remote],
    ...chosen,
  ];
  const fetchTags = fetch("--no-prune", "--no-tags", "refs/tags/*:refs/tags/*");

  // A configured refspec for tags would delete tags that are only here and overwrite those that differ. Refspecs on
  // the command line take the place of the configured ones.
  const others = refspecs.filter((refspec) => !destination(refspec).startsWith("refs/tags/"));
  if (others.length === 0 && refspecs.length > 0) return [fetchTags];
  // So would one for everything, as in a mirror clone. It gets the tags left out, and they come on their own.
  if (others.some((refspec) => isPatternForTags(destination(refspec)))) {
    return [fetch("--no-prune", "--no-tags", ...others, "^refs/tags/*"), fetchTags];
  }
  // Outside of `refs/remotes/`, as in many bare repositories, pruning would delete branches that are only here.
  const isSafeToPrune = others.map(destination).every((ref) => ref === "" || ref.startsWith("refs/remotes/"));
  return [
    fetch(isSafeToPrune ? "--prune" : "--no-prune", "--tags", ...(others.length < refspecs.length ? others : [])),
  ];
}

/** Whether a pattern such as `refs/*` takes in `refs/tags/`. */
function isPatternForTags(ref: string): boolean {
  return ref.includes("*") && "refs/tags/".startsWith(ref.slice(0, ref.indexOf("*")));
}

/** The local side of a refspec such as `+refs/heads/*:refs/remotes/origin/*`. Empty when it has none. */
function destination(refspec: string): string {
  return refspec.split(":")[1] ?? "";
}

/** Git ends with 1 when it keeps a local tag that differs from the remote one, although it fetched all the rest. */
function isOnlyTagClash({ exitCode, stderr }: RunResult): boolean {
  const refused = stderr.split("\n").filter((line) => line.startsWith(" ! "));
  return exitCode === 1 && refused.length > 0 && refused.every((line) => line.endsWith("(would clobber existing tag)"));
}
