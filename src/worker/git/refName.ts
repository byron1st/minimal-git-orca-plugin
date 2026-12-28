import { AppFailure } from "../errors";
import { readGit, type Repo } from "./repo";

type Kind = "branch" | "tag";
/** What can have a name that Git refuses. */
type Named = Kind | "remote";

/** The full name, which Git cannot take for an option or for another kind of ref. */
export const fullName = (kind: Kind, name: string) => (kind === "branch" ? `refs/heads/${name}` : `refs/tags/${name}`);

/** What a local ref points to, by its full name. Empty when there is no such ref. */
export async function readObjectId(repo: Repo, ref: string, signal?: AbortSignal): Promise<string> {
  // 1 means that there is none.
  const isMissing = ({ exitCode }: { exitCode: number }) => exitCode === 1;
  return (await readGit(repo, ["rev-parse", "--verify", "--quiet", ref], { signal }, isMissing)).trim();
}

/**
 * A ref with exactly this name, or null. Not `readObjectId`: on a disk that ignores upper and lower case, that takes the
 * file of `feature` for `Feature`. `symref` is the full name of the ref that this one only stands for.
 */
export async function findRef(
  repo: Repo,
  ref: string,
  signal?: AbortSignal,
): Promise<{ objectId: string; symref: string } | null> {
  const output = await readGit(repo, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref], { signal });
  const refs = output.split("\n").map((line) => line.split(" "));
  const [, objectId, symref] = refs.find(([name]) => name === ref) ?? [];
  return objectId ? { objectId, symref } : null;
}

/** Whether Git allows this full name for a ref. */
export async function isRefName(repo: Repo, ref: string, signal?: AbortSignal): Promise<boolean> {
  // No program takes an argument with a NUL.
  if (ref.includes("\0")) return false;
  try {
    await readGit(repo, ["check-ref-format", ref], { signal });
    return true;
  } catch (cause) {
    // Git prints nothing when it only dislikes the name.
    if (!(cause instanceof AppFailure) || cause.error.code !== "git_failed" || cause.error.detail) throw cause;
    return false;
  }
}

/** Rejects a name that is no ref name. */
export async function requireValidName(repo: Repo, kind: Kind, name: string, signal?: AbortSignal): Promise<void> {
  if (!(await isRefName(repo, fullName(kind, name), signal))) throw invalidName(kind);
}

/**
 * Rejects a name for a new ref that Git does not allow, or that is taken. With `renamed`, that branch makes room for
 * the new one.
 */
export async function requireNewName(
  repo: Repo,
  kind: Kind,
  name: string,
  { signal, renamed }: { signal?: AbortSignal; renamed?: string } = {},
): Promise<void> {
  // Ref names, but `git branch` and `git tag` refuse them, or did not always.
  if (name.startsWith("-") || name === "HEAD") throw invalidName(kind);
  await requireValidName(repo, kind, name, signal);

  // Git keeps refs in folders, so `a` and `a/b` cannot both exist.
  const parts = name.split("/");
  const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  const output = await readGit(
    repo,
    ["for-each-ref", "--format=%(refname)", ...prefixes.map((prefix) => fullName(kind, prefix))],
    { signal },
  );
  const found = output
    .split("\n")
    .filter(Boolean)
    .map((ref) => ref.slice(fullName(kind, "").length))
    .filter((existing) => existing !== renamed);
  if (found.includes(name)) throw nameTaken(`A ${kind} named ${name} already exists.`);
  const inTheWay = found.find((existing) => name.startsWith(`${existing}/`) || existing.startsWith(`${name}/`));
  if (inTheWay !== undefined) {
    throw nameTaken(`The ${kind} ${inTheWay} exists, and Git cannot keep ${name} next to it.`);
  }
}

/** For what the check before could not see: a ref made in between, or a disk that ignores upper and lower case. */
export async function orNameTaken<T>(command: Promise<T>): Promise<T> {
  try {
    return await command;
  } catch (cause) {
    if (!(cause instanceof AppFailure)) throw cause;
    if (!/already exists|exists; cannot create/.test(cause.error.detail ?? "")) throw cause;
    throw nameTaken("Git found that this name is already taken.", cause.error.detail);
  }
}

export function invalidName(kind: Named): AppFailure {
  return new AppFailure(
    { code: "invalid_name", message: `Git does not allow this name for a ${kind}.` },
    `not a name for a ${kind}`,
  );
}

export function nameTaken(message: string, detail?: string): AppFailure {
  return new AppFailure({ code: "ref_exists", message, detail }, "the name is taken");
}
