import type { ForcePushReview, Pushed, RefAt } from "../../protocol";
import { AppFailure, classifyGitFailure, toGitDetail } from "../errors";
import { readCommitList } from "./log";
import { changeRepo, orUnsettled, timeToChange, type Limits } from "./change";
import { fetchCommit, isTrackedByLocalRef, readRemoteRefs, requireRemote } from "./remote";
import { fullName, readObjectId, requireValidName } from "./refName";
import { BASE_ENV, gitFailure, readGit, type Repo } from "./repo";

/**
 * What Git and the servers say when the connection or a helper breaks. The remote can have done its part before that,
 * but not when it is the hook that runs before the push.
 */
const BROKEN_OFF =
  /(?<!\/pre-push )died of signal|hung up unexpectedly|unexpected disconnect|RPC failed|failed to report status/;

type Target = { remote: string } & RefAt;

/** Pushes a local branch or tag, and nothing else, to the ref of the same name if that loses nothing by it. */
export async function pushRef(
  repo: Repo,
  { kind, remote, name, objectId }: Target & { kind: "branch" | "tag" },
  { deadline, signal }: Limits,
): Promise<Pushed> {
  const ref = fullName(kind, name);
  return changeRepo(repo, { deadline, signal }, async () => {
    await requireRemote(repo, remote, signal);
    await requireValidName(repo, kind, name, signal);
    const upstream = kind === "branch" ? await readUpstream(repo, name, signal) : null;
    let options: string[] = [];
    if (kind === "branch" && !(upstream?.remote === remote && upstream.ref === ref)) {
      // A branch that is new on the remote becomes the upstream.
      const { addresses } = await readableAddresses(repo, remote);
      const found = await readAt(repo, addresses, ref, { deadline, signal });
      if (found.every((each) => each === null)) options = ["--set-upstream"];
    }
    if ((await readObjectId(repo, ref, signal)) !== objectId) return { kind: "moved" };
    // By its name and not by its id: Git links only a branch, and hooks get to see what is pushed.
    const result = await runPush(repo, { remote, name, ref, source: ref, options }, deadline);
    if (result.kind === "ended") {
      const pushed = describeEnd(result, remote, name);
      const hasNewUpstream = pushed.kind === "pushed" && !pushed.warning && options.length > 0 && upstream !== null;
      return hasNewUpstream ? { ...pushed, hasNewUpstream } : pushed;
    }
    if (!isElsewhere(result)) throw refused(result, `${remote} did not accept the push.`);

    const detail = result.lines.join("\n").replaceAll("\t", " ");
    if (kind === "branch") {
      const message = `${remote} has commits that ${name} does not have.`;
      throw new AppFailure({ code: "push_rejected_non_ff", message, detail }, `${result.context}: no fast-forward`);
    }
    const message = `${remote} already has a different ${name}. Delete the tag from ${remote} first, then push again.`;
    throw new AppFailure(
      { code: "tag_exists_remote", message, detail },
      `${result.context}: the remote has another tag`,
    );
  });
}

/** Finds out what a remote branch would lose if the local one of the same name took its place. Changes no ref. */
export async function reviewForcePush(
  repo: Repo,
  { remote, name, objectId }: Target,
  { deadline, signal }: Limits,
): Promise<ForcePushReview> {
  await requireValidName(repo, "branch", name, signal);
  await requireRemote(repo, remote, signal);
  const ref = fullName("branch", name);
  // Not from the remote-tracking branch: a push can go to another address, and the settings can leave this branch out.
  const { addresses } = await readableAddresses(repo, remote);
  const found = await readAt(repo, addresses, ref, { deadline, signal });
  const [commit] = found;
  if (found.some((each) => each !== commit)) {
    const message = `The addresses that ${remote} pushes to do not have the same ${name}, so one check cannot cover them.`;
    throw new AppFailure({ code: "git_failed", message }, "the push addresses differ");
  }
  if (commit === null) return { kind: "notOnRemote" };
  await fetchCommit(repo, addresses[0], commit, deadline, signal);
  if ((await readObjectId(repo, ref, signal)) !== objectId) return { kind: "moved" };
  const [lost, ours] = await Promise.all([
    readCommitList(repo, [commit, "--not", objectId], signal),
    readGit(repo, ["rev-list", "--count", objectId, "--not", commit, "--"], { signal }),
  ]);
  if (lost.total === 0 || Number(ours) > 0) return { kind: "read", commit, lost };
  return { kind: "behind", ahead: { total: lost.total, isPartial: lost.isPartial } };
}

/** Puts `objectId` in the place of the remote branch if that still is at `lease`. The remote compares it too. */
export async function forcePush(
  repo: Repo,
  { remote, name, objectId, lease }: Target & { lease: string },
  { deadline, signal }: Limits,
): Promise<Pushed> {
  const ref = fullName("branch", name);
  return changeRepo(repo, { deadline, signal }, async () => {
    await requireRemote(repo, remote, signal);
    await requireValidName(repo, "branch", name, signal);
    if ((await readObjectId(repo, ref, signal)) !== objectId) return { kind: "moved" };
    // By its id: a branch that moves right now must not replace anything unseen.
    const push = { remote, name, ref, source: objectId, options: [`--force-with-lease=${ref}:${lease}`] };
    const result = await runPush(repo, push, deadline);
    if (result.kind === "ended") return describeEnd(result, remote, name);
    throw isElsewhere(result) ? stale(result, remote, name) : refused(result, `${remote} did not accept the push.`);
  });
}

/**
 * Deletes `ref` on the remote if it still is at `objectId`. The remote compares it too, so a push in the meantime is
 * never lost.
 */
export async function deleteOnRemote(
  repo: Repo,
  { remote, ref, name, objectId }: Target & { ref: string },
  deadline: number,
): Promise<"deleted" | "not there"> {
  await requireRemote(repo, remote);
  const push = { remote, name, ref, source: "", options: [`--force-with-lease=${ref}:${objectId}`] };
  const result = await runPush(repo, push, deadline);
  if (result.kind === "ended") return "deleted";
  if (!isElsewhere(result)) throw refused(result, `${remote} did not accept the deletion.`);
  const { addresses, isExact } = await readableAddresses(repo, remote);
  if (isExact) {
    const found = await readAt(repo, addresses, ref, { deadline });
    if (found.every((each) => each === null)) return "not there";
  }
  throw stale(result, remote, name);
}

type Push = {
  remote: string;
  name: string;
  ref: string;
  /** What goes to `ref`; empty to delete it. */
  source: string;
  options: string[];
};

/** Every address has it as it was asked for. */
type Ended = { kind: "ended"; hasChanged: boolean; stderr: string };
/** No address took anything. `lines` tell why, and `context` how Git ended, for the log. */
type Rejected = { kind: "rejected"; lines: string[]; detail: string; context: string };

/** Runs `git push` for one ref. Rejects with `unsettled` when the remote may have changed without a clear answer. */
async function runPush(
  repo: Repo,
  { remote, name, ref, source, options }: Push,
  deadline: number,
): Promise<Ended | Rejected> {
  const isMirror = (await readConfig(repo, ["--type=bool", "--get", `remote.${remote}.mirror`])) === "true";
  const isTrackedLocally = await isTrackedByLocalRef(repo, remote, ref);
  const argv = [
    // Such a remote takes no push of a single ref.
    ...(isMirror ? ["-c", `remote.${remote}.mirror=false`] : []),
    // Adds an exclusion, so that Git does not note the push in a branch or a tag of the user. Git only looks at it
    // for a ref that is also fetched by its own name, or by a pattern that is the same on both sides.
    ...(isTrackedLocally ? [ref, `^${ref}`].flatMap((each) => ["-c", `remote.${remote}.fetch=${each}`]) : []),
    ...["push", "--porcelain"],
    // The user can have configured these, and they would push more than was asked for.
    ...["--no-follow-tags", "--recurse-submodules=no"],
    ...[...options, "--", remote, `${source}:${ref}`],
  ];
  const start = performance.now();
  const { runner, cwd } = repo;
  const result = await orUnsettled(runner.run(argv, { cwd, env: BASE_ENV, timeoutMs: timeToChange(deadline) }));
  // `--porcelain` prints a line for each address: a sign, both names and the result, with tabs between. The output of
  // a hook can come before that.
  const lines = result.stdout.split("\n").filter((line) => /^[ +*=!-]\t/.test(line) && line.includes(`:${ref}\t`));
  const hasChanged = lines.some((line) => /^[ +*-]/.test(line));
  if (result.exitCode === 0) return { kind: "ended", hasChanged, stderr: result.stderr };

  const failure = gitFailure(argv, result, performance.now() - start);
  const detail = toGitDetail(`${result.stderr}\n${result.stdout}`);
  const rejections = lines.filter((line) => line.startsWith("!"));
  // A remote can have several addresses to push to, and each can end in its own way.
  if (hasChanged || (rejections.length > 0 && BROKEN_OFF.test(detail))) {
    const message = `${remote} did not say for sure that it ${source ? "took" : "deleted"} ${name}.`;
    throw new AppFailure({ code: "git_failed", message, detail, unsettled: true }, failure.message);
  }
  if (rejections.length > 0) return { kind: "rejected", lines: rejections, detail, context: failure.message };
  if (failure.interrupted) throw new AppFailure({ ...failure.error, detail, unsettled: true }, failure.message);
  // Git ends so, and not with 128, when it has reached the remote but told it nothing. All else that was printed can be
  // of the hook, whatever it looks like.
  const isStopped = result.exitCode === 1 && /^error: failed to push some refs/m.test(result.stderr);
  if (!isStopped && failure.error.code !== "git_failed") {
    throw new AppFailure({ ...failure.error, detail }, failure.message);
  }
  if (BROKEN_OFF.test(result.stderr)) {
    const message = `The connection to ${remote} was lost.`;
    throw new AppFailure({ code: "git_failed", message, detail, unsettled: true }, failure.message);
  }
  const message = isStopped
    ? "Git could not complete the request. A pre-push hook has probably stopped it."
    : failure.error.message;
  throw new AppFailure({ code: "git_failed", message, detail }, failure.message);
}

/** What a server says when its ref has moved, was made or was deleted while it handled the push. */
const MOVED_MEANWHILE =
  /cannot lock ref '.*': (is at \S+ but expected|reference already exists|unable to resolve reference)/;

/**
 * Whether the remote refused because its ref is not where this push needs it. Git notices that itself, or the server
 * does. A server that has a rule against the push does not count.
 */
function isElsewhere({ lines, detail }: Rejected): boolean {
  return lines.every(
    (line) =>
      /\t\[rejected\] \((fetch first|non-fast-forward|already exists|stale info)\)/.test(line) ||
      /\t\[remote rejected\] \((incorrect old value provided|reference does not exist)\)/.test(line) ||
      MOVED_MEANWHILE.test(line) ||
      // The reason is in another line then. The second one is also what Git says about a ref that is locked.
      (/\t\[remote rejected\] \((failed to update ref|reference already exists)\)/.test(line) &&
        MOVED_MEANWHILE.test(detail)),
  );
}

function stale({ detail, context }: Rejected, remote: string, name: string): AppFailure {
  const message = `${name} has changed on ${remote} since you checked it.`;
  return new AppFailure({ code: "lease_stale", message, detail }, `${context}: the lease is stale`);
}

/** What the settings name as the upstream of a branch, whether it exists or not. */
async function readUpstream(
  repo: Repo,
  name: string,
  signal?: AbortSignal,
): Promise<{ remote: string; ref: string } | null> {
  const read = (key: string) => readConfig(repo, ["--get", `branch.${name}.${key}`], signal);
  const [remote, ref] = await Promise.all([read("remote"), read("merge")]);
  return remote && ref ? { remote, ref } : null;
}

/** A value of the settings. Empty when it is not set. */
async function readConfig(repo: Repo, options: string[], signal?: AbortSignal): Promise<string> {
  // 1 means that it is not set.
  const isMissing = ({ exitCode }: { exitCode: number }) => exitCode === 1;
  return (await readGit(repo, ["config", ...options], { signal }, isMissing)).trim();
}

function describeEnd({ hasChanged, stderr }: Ended, remote: string, name: string): Pushed {
  if (!hasChanged) return { kind: "upToDate" };
  // Git does not call this a failure.
  if (!stderr.includes("unable to write upstream branch configuration")) return { kind: "pushed" };
  const message = `Git could not make ${remote}/${name} the upstream of ${name}.`;
  return { kind: "pushed", warning: { ...classifyGitFailure(stderr), message } };
}

/** For a rejection without a better explanation: by the server, or by Git itself. */
function refused({ lines, detail, context }: Rejected, message: string): AppFailure {
  const isByRemote = lines.some((line) => line.includes("\t[remote rejected]"));
  return isByRemote
    ? new AppFailure({ code: "push_rejected_remote", message, detail }, `${context}: the remote rejected it`)
    : new AppFailure({ code: "git_failed", message: "Git refused to push this.", detail }, `${context}: rejected`);
}

/** Whether the URL can hold a password or a token. The user name of an SSH address is neither. */
const hasPassword = (url: string) => /^https?:\/\/[^/]*@/i.test(url) || /^[^/]+:\/\/[^/]*:.*@/.test(url);

/**
 * Where to read what `git push` pushes to, which can be other places than where Git fetches from. Not `isExact` when
 * that has to be the place to fetch from after all.
 */
async function readableAddresses(repo: Repo, remote: string): Promise<{ addresses: string[]; isExact: boolean }> {
  const read = async (...options: string[]) =>
    (await readGit(repo, ["remote", "get-url", ...options, "--", remote])).split("\n").filter(Boolean);
  const [[fetchUrl], pushUrls] = await Promise.all([read(), read("--push", "--all")]);
  // By its name, Git also uses the other settings of the remote, such as a proxy.
  const addresses = pushUrls.map((url) => (url === fetchUrl ? remote : url));
  // Never as an argument, which other programs can see.
  return addresses.some(hasPassword) ? { addresses: [remote], isExact: false } : { addresses, isExact: true };
}

/** Where `ref` is at each of the addresses; null for none. */
async function readAt(repo: Repo, addresses: string[], ref: string, limits: Limits): Promise<(string | null)[]> {
  const found = await Promise.all(addresses.map((address) => readRemoteRefs(repo, address, [ref], limits)));
  return found.map(([at]) => at?.objectId ?? null);
}
