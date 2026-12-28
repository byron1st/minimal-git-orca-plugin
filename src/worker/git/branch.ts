import { MAX_LOST_COMMITS, type AppError, type Done, type LostCommits, type LostInput } from "../../protocol";
import { AppFailure } from "../errors";
import { changeRepo, writeGit, type Limits } from "./change";
import { requireDeletable } from "./deleteRef";
import { shorten } from "./log";
import { orNameTaken, requireNewName, requireValidName } from "./refName";
import { readGit, type Repo } from "./repo";

/** Checks nothing out and sets no upstream. */
export async function createBranch(
  repo: Repo,
  { name, commit }: { name: string; commit: string },
  { deadline, signal }: Limits,
): Promise<void> {
  await changeRepo(repo, { deadline, signal }, async () => {
    await requireNewName(repo, "branch", name, { signal });
    await orNameTaken(writeGit(repo, ["branch", "--no-track", "--", name, commit], { deadline }));
  });
}

/** Renames the local branch. Its upstream stays the same. */
export async function renameBranch(
  repo: Repo,
  { name, newName }: { name: string; newName: string },
  { deadline, signal }: Limits,
): Promise<Done> {
  return changeRepo(repo, { deadline, signal }, async () => {
    await requireValidName(repo, "branch", name, signal);
    await requireNewName(repo, "branch", newName, { signal, renamed: name });
    try {
      await orNameTaken(writeGit(repo, ["branch", "-m", "--", name, newName], { deadline }));
    } catch (cause) {
      const message = cause instanceof AppFailure && whatKeptTheName(name, cause.error);
      if (!message) throw cause;
      return { warning: { ...cause.error, message } };
    }
    return {};
  });
}

/** Git renames the ref first, then what refers to it. Returns what it did not get to, or null when it renamed nothing. */
function whatKeptTheName(name: string, { detail = "" }: AppError): string | null {
  if (/branch renamed to .*, but HEAD is not updated/i.test(detail)) {
    return `HEAD of a worktree still points to ${name}. Its settings in the Git config, such as the upstream, did not move either.`;
  }
  if (/branch is renamed, but update of config-file failed/i.test(detail)) {
    return `Its settings in the Git config, such as the upstream, are still those of ${name}.`;
  }
  return null;
}

/**
 * The commits of the branches that go which no branch, remote branch or tag reaches afterwards. Rejects when the local
 * one cannot be deleted.
 */
export async function readLostCommits(
  repo: Repo,
  { local, remoteBranch }: Pick<LostInput, "local" | "remoteBranch">,
  signal?: AbortSignal,
): Promise<LostCommits> {
  if (local) await requireDeletable(repo, "branch", local, signal);
  const going = [
    ...(local ? [`refs/heads/${local.name}`] : []),
    ...(remoteBranch ? [`refs/remotes/${remoteBranch.remote}/${remoteBranch.branch}`] : []),
  ];
  // Refs such as `<remote>/HEAD`, which only point to another one and keep nothing without it.
  const symbolic = await readGit(
    repo,
    ["for-each-ref", "--format=%(symref)%00%(refname)", "refs/heads", "refs/remotes", "refs/tags"],
    { signal },
  );
  for (const line of symbolic.split("\n")) {
    const [target, ref] = line.split("\0");
    if (ref && going.includes(target)) going.push(ref);
  }
  // `--exclude` takes a pattern, but no ref name has a character that means something in one. It holds up to the next
  // `--branches`, `--remotes` or `--tags`, and leaves out the prefix that these stand for.
  const staying = [
    ["refs/heads/", "--branches"],
    ["refs/remotes/", "--remotes"],
    ["refs/tags/", "--tags"],
  ].flatMap(([prefix, option]) => [
    ...going.filter((ref) => ref.startsWith(prefix)).map((ref) => `--exclude=${ref.slice(prefix.length)}`),
    option,
  ]);
  const range = [
    ...(local ? [local.objectId] : []),
    ...(remoteBranch ? [remoteBranch.commit] : []),
    "--not",
    ...staying,
    "--",
  ];
  const format = ["%H", "%s", "%an"];
  const [log, total] = await Promise.all([
    readGit(
      repo,
      [
        ...["log", "-z", "--date-order", `--format=${format.join("%x00")}`, "--encoding=UTF-8", "--no-show-signature"],
        `--max-count=${MAX_LOST_COMMITS}`,
        ...range,
      ],
      { signal },
    ),
    readGit(repo, ["rev-list", "--count", ...range], { signal }),
  ]);
  const fields = log.split("\0");
  const commits: LostCommits["commits"] = [];
  for (let index = 0; index + format.length <= fields.length; index += format.length) {
    const [hash, subject, author] = fields.slice(index, index + format.length);
    commits.push({ hash, subject: shorten(subject), author: shorten(author) });
  }
  return { commits, total: Number(total) };
}
