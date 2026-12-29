import type { LocalBranch, Tag, Upstream } from "../../protocol";
import { maskUrl } from "../errors";
import { readGit, type Repo } from "./repo";

export type Refs = {
  branches: LocalBranch[];
  /** `path` is the ref name after `refs/remotes/`; `splitRemotePath` finds the remote in it. */
  remoteBranches: { path: string; commit: string; at: number | null }[];
  tags: Tag[];
};

const FIELDS = [
  "%(refname)",
  "%(objectname)",
  "%(objecttype)",
  "%(*objectname)",
  "%(*objecttype)",
  "%(upstream)",
  "%(upstream:remotename)",
  "%(upstream:remoteref)",
  "%(creatordate:unix)",
];

/**
 * Reads all branches and tags, newest first. Counting ahead and behind walks the history of every branch, so it
 * happens only with `track`; without it the counts are 0 and `gone` is false.
 */
export async function readRefs(repo: Repo, { track }: { track: boolean }, signal?: AbortSignal): Promise<Refs> {
  const format = (track ? [...FIELDS, "%(upstream:track,nobracket)"] : FIELDS).join("%00");
  const output = await readGit(
    repo,
    [
      "for-each-ref",
      "--sort=refname",
      "--sort=-creatordate",
      `--format=${format}`,
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ],
    { signal },
  );

  const refs: Refs = { branches: [], remoteBranches: [], tags: [] };
  const nestedTags: Tag[] = [];
  // A ref name cannot contain a newline.
  for (const line of output.split("\n").filter(Boolean)) {
    const [ref, objectId, type, peeledId, peeledType, upstream, remote, remoteRef, date, counts = ""] =
      line.split("\0");
    // Empty for a tag of a tree or a blob, and `Number("")` is 0.
    const at = date === "" ? null : Number(date);
    if (ref.startsWith("refs/heads/")) {
      const branch: LocalBranch = { name: ref.slice("refs/heads/".length), commit: objectId, at };
      if (upstream) branch.upstream = parseUpstream(upstream, remote, remoteRef, counts);
      refs.branches.push(branch);
    } else if (ref.startsWith("refs/remotes/")) {
      refs.remoteBranches.push({ path: ref.slice("refs/remotes/".length), commit: objectId, at });
    } else {
      const commit = type === "commit" ? objectId : peeledType === "commit" ? peeledId : null;
      const tag: Tag = { name: ref.slice("refs/tags/".length), objectId, commit, at };
      if (peeledType === "tag") nestedTags.push(tag);
      refs.tags.push(tag);
    }
  }
  if (nestedTags.length > 0) await peelNestedTags(repo, nestedTags, signal);
  return refs;
}

/** The name of an upstream as the panel knows it, from its full name on the remote. */
export const upstreamBranch = (remoteRef: string) => remoteRef.replace(/^refs\/heads\//, "");

function parseUpstream(ref: string, remote: string, remoteRef: string, counts: string): Upstream {
  return {
    // It can be the name of a remote that `remoteNames` leaves out.
    remote: maskUrl(remote),
    branch: upstreamBranch(remoteRef),
    ref,
    gone: counts === "gone",
    ahead: Number(/ahead (\d+)/.exec(counts)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(counts)?.[1] ?? 0),
  };
}

/** Before Git 2.45, `for-each-ref` looks only one step into a tag of a tag. */
async function peelNestedTags(repo: Repo, tags: Tag[], signal?: AbortSignal): Promise<void> {
  const stdin = tags.map(({ objectId }) => `${objectId}^{commit}\n`).join("");
  const output = await readGit(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { signal, stdin });
  output.split("\n").forEach((line, index) => {
    const [commit, type] = line.split(" ");
    if (type === "commit") tags[index].commit = commit;
  });
}

/** Splits `origin/feature/x` into remote and branch. A remote name can contain `/`, so the longest match wins. */
export function splitRemotePath(path: string, remotes: string[]): { remote: string; branch: string } {
  const known = remotes.filter((name) => path.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0];
  const remote = known ?? path.split("/", 1)[0];
  return { remote, branch: path.slice(remote.length + 1) };
}
