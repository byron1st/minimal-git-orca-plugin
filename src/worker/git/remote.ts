import type { RemoteTags } from "../../protocol";
import { AppFailure } from "../errors";
import type { RunResult } from "../exec/runner";
import { fitting, RESPONSE_BUDGET } from "./budget";
import { readGit, runRemoteGit, type Repo } from "./repo";
import { withWriteLock } from "./writeLock";

/** Names of the remotes that have a URL. */
export async function listRemotes(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const output = await readGit(repo, ["config", "--list", "--name-only", "-z"], { signal });
  const names = output.split("\0").flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
  return [...new Set(names)];
}

const REMOTE_TIMEOUT_MS = 110_000;

/** Fetches from a remote and then reads its tags. Git keeps no record of the tags of a remote. */
export async function fetchRemote(repo: Repo, remote: string, signal?: AbortSignal): Promise<RemoteTags> {
  const deadline = performance.now() + REMOTE_TIMEOUT_MS;
  const timeLeft = () => Math.max(1_000, deadline - performance.now());
  await withWriteLock(repo.key, { signal, timeoutMs: REMOTE_TIMEOUT_MS }, async () => {
    const argv = await fetchCommand(repo, remote, signal);
    // Without `signal`: a fetch that has started runs to its end.
    await runRemoteGit(repo, argv, { timeoutMs: timeLeft() }, isOnlyTagClash);
  });
  const output = await runRemoteGit(repo, ["ls-remote", "--tags", "--refs", "--", remote], {
    timeoutMs: timeLeft(),
    signal,
  });
  const tags = output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [objectId, ref] = line.split("\t");
      return { name: ref.slice("refs/tags/".length), objectId };
    });
  const kept = tags.slice(0, fitting(tags, RESPONSE_BUDGET));
  return { tags: kept, truncated: kept.length < tags.length };
}

async function fetchCommand(repo: Repo, remote: string, signal?: AbortSignal): Promise<string[]> {
  if (!(await listRemotes(repo, signal)).includes(remote)) {
    throw new AppFailure({ code: "git_failed", message: "This remote does not exist anymore." }, "unknown remote");
  }
  const output = await readGit(
    repo,
    ["config", "-z", "--get-all", `remote.${remote}.fetch`],
    { signal },
    // 1 means that there is none.
    ({ exitCode }) => exitCode === 1,
  );
  const refspecs = output.split("\0").filter(Boolean);
  // A submodule has remotes and settings of its own.
  const options = ["--no-recurse-submodules", "--no-prune-tags", "--tags", "--", remote];
  // A configured refspec for tags would delete tags that are only here and overwrite those that differ. Refspecs on
  // the command line take the place of the configured ones.
  const others = refspecs.filter((refspec) => !destination(refspec).startsWith("refs/tags/"));
  if (others.length === 0 && refspecs.length > 0) {
    return ["fetch", "--no-prune", ...options, "refs/tags/*:refs/tags/*"];
  }
  // Outside of `refs/remotes/`, as in a mirror clone, pruning would delete branches and tags that are only here.
  const isSafeToPrune = others.map(destination).every((ref) => ref === "" || ref.startsWith("refs/remotes/"));
  const prune = isSafeToPrune ? "--prune" : "--no-prune";
  return ["fetch", prune, ...options, ...(others.length < refspecs.length ? others : [])];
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
