import {
  SIGNING_FORMATS,
  type BranchSettings,
  type Changed,
  type Done,
  type Link,
  type Origin,
  type RemoteSettings,
  type RepoSettings,
  type Setting,
  type SettingKey,
} from "../../protocol";
import { AppFailure, maskUrl, toDetail } from "../errors";
import { fitting, jsonBytes, RESPONSE_BUDGET } from "./budget";
import { changeRepo, writeGit, type Limits } from "./change";
import { findRef, requireValidName } from "./refName";
import { upstreamBranch } from "./refs";
import { remoteNames } from "./remote";
import { readGit, type Repo } from "./repo";

/** One value as Git reads it, in the order that it does: the last one of a key counts. */
type Entry = {
  /** Section and name in lower case, and what is between them as it is written. */
  key: string;
  /** null for a key without `=`. */
  value: string | null;
  origin: Origin;
};

async function readEntries(repo: Repo, signal?: AbortSignal): Promise<Entry[]> {
  const read = async (...options: string[]) =>
    (await readGit(repo, ["config", ...options, "--show-origin", "-z", "--list"], { signal })).split("\0").slice(0, -1);
  const [all, own] = await Promise.all([read("--show-scope"), read("--local", "--no-includes")]);
  // Git calls what the file includes local too, but only the values in the file itself can be changed.
  const [ownFile] = own;
  const entries: Entry[] = [];
  for (let index = 0; index + 2 < all.length; index += 3) {
    const [scope, file, text] = all.slice(index, index + 3);
    // Only the value can have a line break before the first one.
    const end = text.indexOf("\n");
    entries.push({
      key: end === -1 ? text : text.slice(0, end),
      value: end === -1 ? null : text.slice(end + 1),
      origin: originOf(scope, file, ownFile),
    });
  }
  return entries;
}

function originOf(scope: string, file: string, ownFile: string | undefined): Origin {
  const path = file.replace(/^file:/, "");
  switch (scope) {
    case "local":
      return file === ownFile ? { scope: "repository" } : { scope: "include", file: path };
    case "worktree":
    case "global":
    case "system":
      return { scope, file: path };
    default:
      return { scope: "command" };
  }
}

function byKeyOf(entries: Entry[]): Map<string, Entry[]> {
  const byKey = new Map<string, Entry[]>();
  for (const entry of entries) byKey.set(entry.key, [...(byKey.get(entry.key) ?? []), entry]);
  return byKey;
}

const isOwn = ({ origin }: Entry) => origin.scope === "repository";

export async function readSettings(repo: Repo, signal?: AbortSignal): Promise<RepoSettings> {
  const [entries, refs] = await Promise.all([
    readEntries(repo, signal),
    readGit(repo, ["for-each-ref", "--format=%(refname)%00%(upstream)", "refs/heads", "refs/remotes"], { signal }),
  ]);
  const byKey = byKeyOf(entries);
  const setting = (key: SettingKey) => describeSetting(key, byKey.get(key) ?? []);
  const settings: RepoSettings["settings"] = {
    "user.name": setting("user.name"),
    "user.email": setting("user.email"),
    "commit.gpgsign": setting("commit.gpgsign"),
    "gpg.format": setting("gpg.format"),
    "user.signingkey": setting("user.signingkey"),
  };
  const remotes = remoteNames([...byKey.keys()]).map((name) => describeRemote(name, byKey));

  const tracking = new Map(
    refs.split("\n").flatMap((line): [string, string][] => {
      const [ref, upstream] = line.split("\0");
      return ref ? [[ref, upstream]] : [];
    }),
  );
  const branches = [...tracking].flatMap(([ref, upstream]) => {
    if (!ref.startsWith("refs/heads/")) return [];
    return describeBranch(ref.slice("refs/heads/".length), byKey, upstream !== "" && tracking.has(upstream));
  });
  const kept = branches.slice(0, fitting(branches, RESPONSE_BUDGET - jsonBytes([settings, remotes])));
  return { settings, remotes, branches: kept, branchesTruncated: kept.length < branches.length };
}

function describeSetting(key: SettingKey, entries: Entry[]): Setting {
  const last = entries.at(-1);
  const own = entries.filter(isOwn).map(({ value }) => value);
  if (!last) return { value: null, origin: null, own, isReadOnly: false, isInvalid: false };
  const { origin } = last;
  const value = key === "commit.gpgsign" ? readBoolean(last.value) : last.value;
  return {
    value,
    origin,
    own,
    isReadOnly: ["include", "worktree", "command"].includes(origin.scope),
    isInvalid: !isAllowed(key, value),
  };
}

/** `true` or `false` as Git understands the value, or the value itself when it does not. */
function readBoolean(value: string | null): string {
  if (value === null || /^(true|yes|on)$/i.test(value)) return "true";
  if (/^(false|no|off|)$/i.test(value)) return "false";
  const number = /^\s*[+-]?(0x[\da-f]+|\d+)[kmg]?$/i.exec(value);
  return number ? String(Number(number[1]) !== 0) : value;
}

/** Whether Git can use the value. */
export function isAllowed(key: SettingKey, value: string | null): boolean {
  if (key === "commit.gpgsign") return value === "true" || value === "false";
  return value !== null && (key !== "gpg.format" || SIGNING_FORMATS.some((format) => format === value));
}

function describeRemote(name: string, byKey: Map<string, Entry[]>): RemoteSettings {
  const read = (key: string) => byKey.get(`remote.${name}.${key}`) ?? [];
  const [urls, pushUrls] = [read("url"), read("pushurl")].map((entries) =>
    entries.flatMap(({ value }) => (value ? [maskUrl(value)] : [])),
  );
  const origin = read("url").find((entry) => !isOwn(entry))?.origin ?? null;
  return {
    name,
    urls,
    pushUrls,
    isMasked: read("url").some(({ value }) => value !== null && maskUrl(value) !== value),
    canChangeUrl: origin === null && read("url").length === 1,
    origin,
  };
}

function describeBranch(name: string, byKey: Map<string, Entry[]>, isThere: boolean): BranchSettings {
  const [remotes, merges] = ["remote", "merge"].map((key) => byKey.get(`branch.${name}.${key}`) ?? []);
  const [remote, merge] = [remotes, merges].map((entries) => entries.at(-1)?.value);
  // Git also takes a URL for the remote.
  const upstream = remote && merge ? { remote: maskUrl(remote), branch: upstreamBranch(merge) } : null;
  // `git branch` takes the name `HEAD` for the current branch, and would change that one.
  const isReadOnly =
    name === "HEAD" || remotes.length > 1 || merges.length > 1 || ![...remotes, ...merges].every(isOwn);
  return { name, upstream, isGone: upstream !== null && !isThere, isReadOnly };
}

/** Whether two things are the same as far as JSON can tell. Both have to be made in the same way. */
export const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** Sets a value in the config file of the repository, or removes it from there, if that still has what the user saw. */
export async function writeSetting(
  repo: Repo,
  { key, seen, value }: { key: SettingKey; seen: Setting["own"]; value: string | null },
  limits: Limits,
): Promise<Changed> {
  return changeRepo(repo, limits, async () => {
    const entries = byKeyOf(await readEntries(repo, limits.signal)).get(key) ?? [];
    const { own, isReadOnly } = describeSetting(key, entries);
    if (isReadOnly || !isSame(own, seen)) return { kind: "moved" };
    const wanted = value === null ? [] : [value];
    if (isSame(own, wanted)) return { kind: "changed" };
    const argv = value === null ? ["--unset-all", key] : ["--replace-all", "--", key, value];
    const done = await runSteps(repo, ["config", "--local", ...argv], limits, {
      isDone: ({ settings }) => isSame(settings[key].own, wanted),
    });
    return { kind: "changed", ...done };
  });
}

/** Makes a local branch follow a remote one, or nothing, if it still follows what the user saw. */
export async function followBranch(
  repo: Repo,
  { name, seen, upstream }: { name: string; seen: Link | null; upstream: Link | null },
  limits: Limits,
): Promise<Changed> {
  const { signal } = limits;
  return changeRepo(repo, limits, async () => {
    await requireValidName(repo, "branch", name, signal);
    const [entries, found] = await Promise.all([
      readEntries(repo, signal),
      findRef(repo, `refs/heads/${name}`, signal),
    ]);
    const branch = describeBranch(name, byKeyOf(entries), true);
    if (!found || branch.isReadOnly || !isSame(branch.upstream, seen)) return { kind: "moved" };
    if (upstream === null) {
      if (seen === null) return { kind: "changed" };
      const done = await runSteps(repo, ["branch", "--unset-upstream", "--", name], limits, {
        isDone: ({ branches }) => branches.find((each) => each.name === name)?.upstream === null,
      });
      return { kind: "changed", ...done };
    }
    const path = `${upstream.remote}/${upstream.branch}`;
    await requireValidName(repo, "branch", path, signal);
    if (!(await findRef(repo, `refs/remotes/${path}`, signal))) {
      throw new AppFailure({ code: "git_failed", message: `${path} does not exist anymore.` }, "no such remote branch");
    }
    const argv = ["branch", `--set-upstream-to=refs/remotes/${path}`, "--", name];
    // The names in the settings can differ from those here, so a failure in the middle is never taken for a success.
    return { kind: "changed", ...(await runSteps(repo, argv, limits, { isDone: () => false })) };
  });
}

/**
 * Runs a Git command that can change the settings and remote branches in several steps. When it fails, this finds out
 * what it has done until then. `isDone` tells whether all that matters is done. `url` is one that Git could print with a
 * password in it.
 */
export async function runSteps(
  repo: Repo,
  argv: string[],
  { deadline }: Limits,
  { isDone, url }: { isDone(now: RepoSettings): boolean; url?: string },
): Promise<Done> {
  const mask = (text: string) => toDetail(url === undefined ? text : text.replaceAll(url, () => maskUrl(url)));
  const before = await readRaw(repo);
  try {
    const notes = await writeGit(repo, argv, { deadline });
    // `git config` has nothing to add when it worked, so that is of something else, such as a startup file. `git branch`
    // tells there what it did, too.
    if (argv[0] === "config" || !/^(warning|error|Note): /m.test(notes)) return {};
    const message = "Git did it, but it also printed a message.";
    return { warning: { code: "git_failed", message, detail: mask(notes) } };
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    const { code, message, detail: output, unsettled } = cause.error;
    const detail = output && mask(output);
    const error = { ...cause.error, detail };
    const failure = new AppFailure(error, cause.message, cause.interrupted);
    const now = await Promise.all([readRaw(repo), readSettings(repo)]).catch(() => null);
    if (!now) throw new AppFailure({ ...error, unsettled: true }, `${cause.message}, and the settings are unreadable`);
    const [after, settings] = now;
    if (unsettled) {
      if (!isDone(settings)) throw failure;
      const text = `Nobody saw how Git ended, but the settings show that it is done. ${message}`;
      return { warning: { code, message: text, detail } };
    }
    if (after === before) throw failure;
    if (isDone(settings)) return { warning: { ...error, message: `Git did not finish all of it. ${error.message}` } };
    throw new AppFailure({ ...error, message: `${error.message} It had done a part before that.` }, cause.message);
  }
}

/** The config file and the remote branches, only to compare them. */
async function readRaw(repo: Repo): Promise<string> {
  const parts = await Promise.all([
    readGit(repo, ["config", "--local", "--no-includes", "--list", "-z"]),
    readGit(repo, ["for-each-ref", "refs/remotes"]),
  ]);
  return parts.join("\0\0");
}
