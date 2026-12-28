import { AppFailure, toDetail } from "../errors";
import { orUnsettled, timeToChange } from "./change";
import { readRemoteRefs, requireRemote } from "./remote";
import { BASE_ENV, gitFailure, readGit, type Repo } from "./repo";

/** What Git and the servers say when the connection or a helper breaks. The remote can have done its part before that. */
const BROKEN_OFF = /died of signal|hung up unexpectedly|unexpected disconnect|RPC failed|failed to report status/;

/**
 * Deletes `ref` on the remote if it still is at `objectId`. The remote compares it too, so a push in the meantime is
 * never lost.
 */
export async function deleteOnRemote(
  repo: Repo,
  { remote, ref, name, objectId }: { remote: string; ref: string; name: string; objectId: string },
  deadline: number,
): Promise<"deleted" | "not there"> {
  await requireRemote(repo, remote);
  const argv = [
    ...["push", "--porcelain"],
    // The user can have configured these, and they would push more than was asked for.
    ...["--no-follow-tags", "--recurse-submodules=no"],
    ...[`--force-with-lease=${ref}:${objectId}`, "--", remote, `:${ref}`],
  ];
  const start = performance.now();
  const { runner, cwd } = repo;
  const result = await orUnsettled(runner.run(argv, { cwd, env: BASE_ENV, timeoutMs: timeToChange(deadline) }));
  if (result.exitCode === 0) return "deleted";

  const failure = gitFailure(argv, result, performance.now() - start);
  const detail = toDetail(`${result.stderr}\n${result.stdout}`);
  // `--porcelain` prints a line for each ref and address: a sign, both names and the result, with tabs between.
  const lines = result.stdout.split("\n");
  const rejection = lines.find((line) => line.startsWith("!\t"));
  // A remote can have several addresses to push to, and each can end in its own way.
  const isDeletedSomewhere = lines.some((line) => line.startsWith("-\t"));
  if (isDeletedSomewhere || (rejection !== undefined && BROKEN_OFF.test(detail))) {
    const message = `${remote} did not say for sure that it deleted ${name}.`;
    throw new AppFailure({ code: "git_failed", message, detail, unsettled: true }, failure.message);
  }
  if (rejection === undefined) {
    if (failure.interrupted) throw new AppFailure({ ...failure.error, unsettled: true }, failure.message);
    if (failure.error.code !== "git_failed" || !BROKEN_OFF.test(result.stderr)) throw failure;
    const message = `The connection to ${remote} was lost.`;
    throw new AppFailure({ ...failure.error, message, unsettled: true }, failure.message);
  }
  if (!rejection.includes("(stale info)")) {
    const message = `${remote} did not accept the deletion.`;
    throw new AppFailure({ code: "push_rejected_remote", message, detail }, "the remote rejected git push");
  }
  const addresses = await pushAddresses(repo, remote);
  // Never as an argument, which other programs can see. Then it stays open whether the ref is still there.
  if (!addresses.some(hasPassword)) {
    const found = await Promise.all(addresses.map((address) => readRemoteRefs(repo, address, [ref], { deadline })));
    if (found.every((refs) => refs.length === 0)) return "not there";
  }
  const message = `${name} has changed on ${remote} since you checked it.`;
  throw new AppFailure({ code: "lease_stale", message, detail }, "the lease of git push is stale");
}

/** Whether the URL can hold a password or a token. The user name of an SSH address is neither. */
const hasPassword = (url: string) => /^https?:\/\/[^/]*@/i.test(url) || /^[^/]+:\/\/[^/]*:.*@/.test(url);

/** What `git push` pushes to, which can be other places than where Git fetches from. For `readRemoteRefs`. */
async function pushAddresses(repo: Repo, remote: string): Promise<string[]> {
  const read = async (...options: string[]) =>
    (await readGit(repo, ["remote", "get-url", ...options, "--", remote])).split("\n").filter(Boolean);
  const [[fetchUrl], pushUrls] = await Promise.all([read(), read("--push", "--all")]);
  // By its name, Git also uses the other settings of the remote, such as a proxy.
  return pushUrls.map((url) => (url === fetchUrl ? remote : url));
}
