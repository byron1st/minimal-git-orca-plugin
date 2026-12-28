import type { Commit } from "../../protocol";
import { fitting, RESPONSE_BUDGET } from "./budget";
import { readGit, type Repo } from "./repo";

const FORMAT = ["%H", "%P", "%s", "%an", "%ct"];
const MAX_TEXT_LENGTH = 500;

/** Reads a page of the commits that `tips` reach. The same tips always give the same order. */
export async function readLog(
  repo: Repo,
  { tips, skip, limit }: { tips: string[]; skip: number; limit: number },
  signal?: AbortSignal,
): Promise<{ commits: Commit[]; done: boolean }> {
  // Without a tip, `git log` would start at HEAD.
  if (tips.length === 0) return { commits: [], done: true };
  const output = await readGit(
    repo,
    [
      "log",
      "-z",
      // By default Git sorts by date alone, which puts a parent first when a clock was wrong.
      "--date-order",
      `--format=${FORMAT.join("%x00")}`,
      "--encoding=UTF-8",
      "--no-show-signature",
      `--skip=${skip}`,
      `--max-count=${limit + 1}`,
      "--stdin",
    ],
    { signal, stdin: tips.map((tip) => `${tip}\n`).join("") },
  );

  const fields = output.split("\0");
  const found: Commit[] = [];
  for (let index = 0; index + FORMAT.length <= fields.length; index += FORMAT.length) {
    const [hash, parents, subject, author, committedAt] = fields.slice(index, index + FORMAT.length);
    found.push({
      hash,
      parents: parents ? parents.split(" ") : [],
      subject: shorten(subject),
      author: shorten(author),
      committedAt: Number(committedAt),
    });
  }
  const page = found.slice(0, limit);
  // At least one, so that the next page always starts further on.
  const commits = page.slice(0, Math.max(1, fitting(page, RESPONSE_BUDGET)));
  return { commits, done: commits.length === found.length };
}

function shorten(text: string): string {
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}
