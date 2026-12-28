import type { Commit, SearchPart } from "../../protocol";
import { fitting, RESPONSE_BUDGET } from "./budget";
import { readGit, type Repo } from "./repo";

const MAX_TEXT_LENGTH = 500;

type Range = { tips: string[]; skip: number; limit: number };

/**
 * Reads the `format` fields of the commits that `tips` reach. The same tips always give the same order.
 * Reads one commit more than `limit`, which tells whether more follow.
 */
async function readFields(
  repo: Repo,
  format: string[],
  { tips, skip, limit }: Range,
  signal?: AbortSignal,
): Promise<string[][]> {
  // Without a tip, `git log` would start at HEAD.
  if (tips.length === 0) return [];
  const output = await readGit(
    repo,
    [
      "log",
      "-z",
      // By default Git sorts by date alone, which puts a parent first when a clock was wrong.
      "--date-order",
      `--format=${format.join("%x00")}`,
      "--encoding=UTF-8",
      "--no-show-signature",
      `--skip=${skip}`,
      `--max-count=${limit + 1}`,
      "--stdin",
    ],
    { signal, stdin: toLines(tips) },
  );
  const fields = output.split("\0");
  const commits: string[][] = [];
  for (let index = 0; index + format.length <= fields.length; index += format.length) {
    commits.push(fields.slice(index, index + format.length));
  }
  return commits;
}

const toLines = (hashes: string[]) => hashes.map((hash) => `${hash}\n`).join("");

export async function readLog(
  repo: Repo,
  range: Range,
  signal?: AbortSignal,
): Promise<{ commits: Commit[]; done: boolean }> {
  const found = (await readFields(repo, ["%H", "%P", "%s", "%an", "%ct"], range, signal)).map(
    ([hash, parents, subject, author, committedAt]): Commit => ({
      hash,
      parents: parents ? parents.split(" ") : [],
      subject: shorten(subject),
      author: shorten(author),
      committedAt: Number(committedAt),
    }),
  );
  const page = found.slice(0, range.limit);
  // At least one, so that the next page always starts further on.
  const commits = page.slice(0, Math.max(1, fitting(page, RESPONSE_BUDGET)));
  return { commits, done: commits.length === found.length };
}

/** Looks for `query` in the messages and hashes of a part of the graph. */
export async function searchLog(
  repo: Repo,
  { query, include, ...range }: Range & { query: string; include: string[] },
  signal?: AbortSignal,
): Promise<Omit<SearchPart, "tips">> {
  const [found, total] = await Promise.all([
    readFields(repo, ["%H", "%B"], range, signal),
    range.skip === 0 ? countCommits(repo, range.tips, signal) : null,
  ]);
  const text = query.toLowerCase();
  // Git takes no shorter abbreviations either, and `a` would find every sixteenth commit.
  const isHash = /^[0-9a-f]{4,}$/.test(text);
  const included = new Set(include);
  const scanned = found.slice(0, range.limit);
  const matches = scanned.flatMap(([hash, message], index) =>
    message.toLowerCase().includes(text) || (isHash && hash.startsWith(text)) || included.has(hash)
      ? { hash, position: range.skip + index }
      : [],
  );
  return { matches, scanned: scanned.length, total, done: scanned.length === found.length };
}

async function countCommits(repo: Repo, tips: string[], signal?: AbortSignal): Promise<number> {
  if (tips.length === 0) return 0;
  return Number(await readGit(repo, ["rev-list", "--count", "--stdin"], { signal, stdin: toLines(tips) }));
}

function shorten(text: string): string {
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}
