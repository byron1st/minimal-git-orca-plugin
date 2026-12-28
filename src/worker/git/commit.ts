import { MAX_CHANGED_FILES, type ChangedFile, type Changes, type CommitDetails } from "../../protocol";
import { AppFailure } from "../errors";
import { fitting, jsonBytes, RESPONSE_BUDGET } from "./budget";
import { readGit, type Repo } from "./repo";

const FORMAT = ["%H", "%P", "%an", "%ae", "%at", "%cn", "%ce", "%ct", "%s", "%b"];
/** Even with six bytes of JSON for each character, a message leaves room for the files. */
const MAX_MESSAGE_LENGTH = 50_000;

export async function readCommit(repo: Repo, hash: string, signal?: AbortSignal): Promise<CommitDetails> {
  const [output, changes] = await Promise.all([
    readGit(
      repo,
      ["log", "-1", "-z", `--format=${FORMAT.join("%x00")}`, "--encoding=UTF-8", "--no-show-signature", hash, "--"],
      { signal },
    ),
    readChanges(repo, hash, signal),
  ]);
  if (output === "") {
    throw new AppFailure({ code: "git_failed", message: "This is not a commit." }, "the hash names another object");
  }
  const [id, parents, author, authorEmail, authoredAt, committer, committerEmail, committedAt, subject, body] =
    output.split("\0");
  const details = {
    hash: id,
    parents: parents ? parents.split(" ") : [],
    subject: cut(subject),
    body: cut(body.trimEnd()),
    author: { name: cut(author), email: cut(authorEmail), at: Number(authoredAt) },
    committer: { name: cut(committer), email: cut(committerEmail), at: Number(committedAt) },
  };
  if (!changes) return { ...details, changes };
  const files = changes.files.slice(0, MAX_CHANGED_FILES);
  const fitted = files.slice(0, fitting(files, RESPONSE_BUDGET - jsonBytes(details)));
  return { ...details, changes: { ...changes, files: fitted } };
}

function cut(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

async function readChanges(repo: Repo, hash: string, signal?: AbortSignal): Promise<Changes | null> {
  const compare = (...options: string[]) =>
    readGit(
      repo,
      // The repository can name programs that turn files into text for a diff; do not run them.
      [
        "diff-tree",
        "-r",
        "-z",
        "--root",
        "--no-commit-id",
        "--diff-merges=first-parent",
        "--ignore-submodules=none",
        "--no-ext-diff",
        "--no-textconv",
        ...options,
        hash,
      ],
      { signal },
    );
  try {
    return summarize(parseNumstat(await compare("--numstat", "--find-renames")));
  } catch (cause) {
    if (!isMissingObject(cause)) throw cause;
  }
  // Names need only the folders, which most partial clones have.
  try {
    const output = await compare("--name-only", "--no-renames");
    return summarize(
      output
        .split("\0")
        .filter(Boolean)
        .map((path) => ({ path, lines: "unknown" })),
    );
  } catch (cause) {
    if (!isMissingObject(cause)) throw cause;
    return null;
  }
}

/**
 * What Git says when GIT_NO_LAZY_FETCH keeps it from fetching an object that a partial clone left out. The words depend
 * on the version: 2.56 says `unable to read tree`.
 */
function isMissingObject(cause: unknown): boolean {
  return (
    cause instanceof AppFailure &&
    /from promisor remote|lazy fetching disabled|unable to read (tree|[0-9a-f]{40})/.test(cause.error.detail ?? "")
  );
}

/** `added deleted path`, or for a rename `added deleted` and then both paths. Binary files have `-` as numbers. */
function parseNumstat(output: string): ChangedFile[] {
  const fields = output.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; fields[index]; index++) {
    // Only the first two tabs separate; a path can contain more.
    const [, added, deleted, path] = /^(\S+)\t(\S+)\t(.*)$/s.exec(fields[index]) ?? [];
    const lines = added === "-" ? "binary" : { added: Number(added), deleted: Number(deleted) };
    if (path) files.push({ path, lines });
    else files.push({ oldPath: fields[++index], path: fields[++index], lines });
  }
  return files;
}

function summarize(files: ChangedFile[]): Changes {
  let added = 0;
  let deleted = 0;
  for (const { lines } of files) {
    if (typeof lines === "string") continue;
    added += lines.added;
    deleted += lines.deleted;
  }
  return { files, fileCount: files.length, added, deleted };
}
