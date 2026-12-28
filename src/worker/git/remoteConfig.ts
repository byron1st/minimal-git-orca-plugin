import type { Changed, Done, RemoteSettings, SeenRemote } from "../../protocol";
import { AppFailure, maskUrl, toDetail } from "../errors";
import { both, changeRepo, type Limits } from "./change";
import { isSame, readSettings, runSteps } from "./config";
import { invalidName, isRefName, nameTaken, orNameTaken } from "./refName";
import { readGit, type Repo } from "./repo";

/** Adds a remote and contacts nobody. */
export async function addRemote(
  repo: Repo,
  { name, url }: { name: string; url: string },
  limits: Limits,
): Promise<Done> {
  return changeRepo(repo, limits, async () => {
    const { remotes } = await readSettings(repo, limits.signal);
    await requireNewRemoteName(repo, name, remotes, limits.signal);
    // Git adds the URL first, so a remote that is there can still lack its other half.
    return orNameTaken(runSteps(repo, ["remote", "add", "--", name, url], limits, { isDone: () => false, url }));
  });
}

/** Renames a remote and replaces its URL, if it is still what the user saw. */
export async function editRemote(
  repo: Repo,
  { seen, name, url }: { seen: SeenRemote; name: string; url: string | null },
  limits: Limits,
): Promise<Changed> {
  return changeRepo(repo, limits, async () => {
    const { remotes } = await readSettings(repo, limits.signal);
    const remote = findSeen(remotes, seen);
    if (!remote || (url !== null && !remote.canChangeUrl)) return { kind: "moved" };
    let renamed: Done = {};
    if (name !== seen.name) {
      await requireNewRemoteName(repo, name, remotes, limits.signal, seen.name);
      // Git renames in the settings first and moves the remote branches last, so nothing tells that it is done.
      const argv = ["remote", "rename", "--", seen.name, name];
      const done = await runSteps(repo, argv, limits, { isDone: () => false });
      renamed = both(done, await findLeftovers(repo, seen.name, remotes));
    }
    if (url === null) return { kind: "changed", ...renamed };
    const argv = ["config", "--local", "--replace-all", "--", `remote.${name}.url`, url];
    try {
      const replaced = await runSteps(repo, argv, limits, {
        // What is hidden in a URL cannot be compared.
        isDone: (now) => maskUrl(url) === url && isSame(now.remotes.find((each) => each.name === name)?.urls, [url]),
        url,
      });
      return { kind: "changed", ...both(renamed, replaced) };
    } catch (cause) {
      if (name === seen.name || !(cause instanceof AppFailure)) throw cause;
      const { error } = cause;
      const outcome = error.unsettled ? "nobody knows yet whether its URL changed" : "its URL is still the old one";
      const warning = { ...error, message: `The remote has its new name, but ${outcome}. ${error.message}` };
      return { kind: "changed", ...both(renamed, { warning }) };
    }
  });
}

/** Removes a remote with its remote branches and the links to them, if it is still what the user saw. */
export async function removeRemote(repo: Repo, seen: SeenRemote, limits: Limits): Promise<Changed> {
  return changeRepo(repo, limits, async () => {
    const { remotes } = await readSettings(repo, limits.signal);
    if (!findSeen(remotes, seen)) return { kind: "moved" };
    // Older versions of Git take no `--` here, so such a name would be an option.
    if (seen.name.startsWith("-")) throw invalidName("remote");
    const done = await runSteps(repo, ["remote", "remove", seen.name], limits, {
      // Its settings are the last thing that Git removes.
      isDone: (now) => now.remotes.every(({ name }) => name !== seen.name),
    });
    return { kind: "changed", ...both(done, await findLeftovers(repo, seen.name, remotes)) };
  });
}

/**
 * A warning when remote branches of `name` are still there after it was removed or renamed. Git only touches those that
 * `remote.<name>.fetch` names. `remotes` are those from before.
 */
async function findLeftovers(repo: Repo, name: string, remotes: RemoteSettings[]): Promise<Done> {
  const others = remotes.filter((each) => each.name.startsWith(`${name}/`)).map((each) => `${each.name}/`);
  try {
    const refs = await readGit(repo, ["for-each-ref", "--format=%(refname)", `refs/remotes/${name}/`]);
    const left = refs
      .split("\n")
      .filter(Boolean)
      .map((ref) => ref.slice("refs/remotes/".length))
      // It is no branch, and the graph does not show it.
      .filter((path) => path !== `${name}/HEAD` && !others.some((folder) => path.startsWith(folder)));
    if (left.length === 0) return {};
    const count = left.length === 1 ? "1 remote branch is" : `${left.length} remote branches are`;
    const message = `${count} still here under ${name}/. If no other remote uses ${left.length === 1 ? "it" : "them"}, delete ${left.length === 1 ? "it" : "them"} with git branch -dr in a terminal.`;
    return { warning: { code: "git_failed", message, detail: toDetail(left.join("\n")) } };
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    // The change itself is made.
    const message = `Could not check whether remote branches are still here under ${name}/. ${cause.error.message}`;
    return { warning: { ...cause.error, message } };
  }
}

function findSeen(remotes: RemoteSettings[], seen: SeenRemote): RemoteSettings | undefined {
  return remotes.find(({ name, urls, pushUrls, origin }) => origin === null && isSame({ name, urls, pushUrls }, seen));
}

/** Rejects a name that Git does not allow or that is taken. `renamed` is the remote that gets the name. */
async function requireNewRemoteName(
  repo: Repo,
  name: string,
  remotes: RemoteSettings[],
  signal?: AbortSignal,
  renamed?: string,
): Promise<void> {
  if (name.startsWith("-") || !(await isRefName(repo, `refs/remotes/${name}/x`, signal))) throw invalidName("remote");
  if (remotes.some((remote) => remote.name === name)) throw nameTaken(`A remote named ${name} already exists.`);
  // The remote branches of `team/x` would be among those of `team`.
  const isInside = (inner: string, outer: string) => inner.startsWith(`${outer}/`);
  if (renamed !== undefined && (isInside(name, renamed) || isInside(renamed, name))) {
    throw nameTaken(`Git could mix up the branches of ${renamed} and ${name} while it renames them. Use another name.`);
  }
  const inTheWay = remotes.find((remote) => isInside(remote.name, name) || isInside(name, remote.name));
  if (inTheWay) {
    throw nameTaken(`The remote ${inTheWay.name} exists, and Git would mix up its branches with those of ${name}.`);
  }
  // Git keeps refs in folders, so `trunk/x/main` cannot be next to a `trunk`, which `git svn` makes. Git finds out only
  // after it has done a part.
  const parts = name.split("/");
  const outer = parts.map((_, index) => `refs/remotes/${parts.slice(0, index + 1).join("/")}`);
  const refs = (await readGit(repo, ["for-each-ref", "--format=%(refname)", ...outer], { signal })).split("\n");
  const taken = outer.find((ref) => refs.includes(ref))?.slice("refs/remotes/".length);
  if (taken !== undefined) {
    throw nameTaken(`There is a remote branch named ${taken}, and Git cannot keep those of ${name} next to it.`);
  }
  if (renamed === undefined) return;
  // `git remote rename` would take the branches of that one along.
  const inside = remotes.find((remote) => isInside(remote.name, renamed));
  if (inside) throw nameTaken(`The remote ${inside.name} is inside ${renamed}, and Git would move its branches too.`);
  // Git finds these only after it has renamed a part.
  if (await readGit(repo, ["for-each-ref", "--count=1", `refs/remotes/${name}`], { signal })) {
    throw nameTaken(`There already are remote branches under ${name}/.`);
  }
}
