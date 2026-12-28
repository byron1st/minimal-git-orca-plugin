import { expect, test } from "vitest";
import { classifyGitFailure, maskCredentials } from "./errors";

test.each([
  ["fatal: not a git repository (or any of the parent directories): .git", "not_a_repo"],
  ["fatal: cannot change to '/gone': No such file or directory", "not_a_repo"],
  ["fatal: Unable to create '/r/.git/index.lock': File exists.", "repo_locked"],
  ["fatal: could not read Username for 'https://example.com': terminal prompts disabled", "auth_failed"],
  ["git@example.com: Permission denied (publickey).", "auth_failed"],
  ["fatal: detected dubious ownership in repository at '/r'", "git_failed"],
  ["", "git_failed"],
])("classifies %j as %s", (stderr, code) => {
  expect(classifyGitFailure(stderr)).toMatchObject({ code, detail: stderr });
});

test("masks the user info of every URL and nothing else", () => {
  expect(maskCredentials("'https://ada:p@ss@host/a.git' and ssh://git@host:22/b")).toBe(
    "'https://***@host/a.git' and ssh://***@host:22/b",
  );
  const harmless = "https://host/a@b git@host:a.git ada@example.com";
  expect(maskCredentials(harmless)).toBe(harmless);
});

test("limits the detail to 64 KiB without a broken character", () => {
  const { detail = "" } = classifyGitFailure(`x${"é".repeat(100_000)}`);
  expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(64 * 1024);
  expect(detail).toMatch(/^xé+$/);
});
