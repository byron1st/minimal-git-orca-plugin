import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Importing this file cuts the test and the worker under test off from the Git config of the machine.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.com",
});

const root = realpathSync(mkdtempSync(join(tmpdir(), "minimal-git-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Seconds; every commit is a minute younger than the one before. */
let clock = 1_800_000_000;
let folders = 0;

export type TestRepo = {
  path: string;
  /** Runs Git in the repository and returns its trimmed output. */
  git(...argv: string[]): string;
  /** The same with input for Git, or with a commit date in Unix seconds. */
  gitWith(options: { input?: string; date?: number }, ...argv: string[]): string;
  write(file: string, content: string): void;
  /** Makes an empty commit and returns its hash. */
  commit(subject: string): string;
};

/** A path in the temp folder of this test file. Nothing exists there yet. */
export function newPath(name = "repo"): string {
  const parent = join(root, String(folders++));
  mkdirSync(parent);
  return join(parent, name);
}

export function initRepo(path = newPath()): TestRepo {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", path]);
  return openTestRepo(path);
}

export function cloneRepo(source: TestRepo, ...options: string[]): TestRepo {
  const path = newPath();
  execFileSync("git", ["clone", "--quiet", ...options, `file://${source.path}`, path]);
  return openTestRepo(path);
}

export function openTestRepo(path: string): TestRepo {
  const gitWith: TestRepo["gitWith"] = ({ input, date = (clock += 60) }, ...argv) => {
    const env = { ...process.env, GIT_AUTHOR_DATE: `${date} +0000`, GIT_COMMITTER_DATE: `${date} +0000` };
    return execFileSync("git", ["-C", path, ...argv], { env, input, encoding: "utf8", stdio: "pipe" }).trim();
  };
  const git: TestRepo["git"] = (...argv) => gitWith({}, ...argv);
  return {
    path,
    git,
    gitWith,
    write: (file, content) => writeFileSync(join(path, file), content),
    commit(subject) {
      git("commit", "--quiet", "--allow-empty", "-m", subject);
      return git("rev-parse", "HEAD");
    },
  };
}
