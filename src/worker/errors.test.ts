import { expect, test } from "vitest";
import { classifyGitFailure, maskCredentials, maskUrl } from "./errors";

test.each([
  ["fatal: not a git repository (or any of the parent directories): .git", "not_a_repo"],
  ["fatal: cannot change to '/gone': No such file or directory", "not_a_repo"],
  ["fatal: Unable to create '/r/.git/index.lock': File exists.", "repo_locked"],
  ["error: could not lock config file .git/config: File exists", "repo_locked"],
  ["error: could not lock config file .git/config: Permission denied", "git_failed"],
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

test.each([
  ["fatal: 'ada:secret@host/a.git' does not appear", "fatal: '***@host/a.git' does not appear"],
  ["https:/ada:secret@host/a and //ada:secret@host/b", "https:/***@host/a and //***@host/b"],
  ["https//:secret@host/a", "https//***@host/a"],
  ["x@ada:secret@host/a", "x@***@host/a"],
])("masks user info without a proper scheme in %j", (text, masked) => {
  expect(maskCredentials(text)).toBe(masked);
});

test.each([
  "To git@host:team/a.git\n * [new branch] HEAD:refs/heads/a@b -> a@b",
  "2026-12-28 12:30:45 +0900 Ada <a@b.c>",
  "error: src/a.ts:12: see ada@example.com",
  "HEAD@{1}: checkout: moving from main to x@y",
  "ssh: connect to host git.example port 22: Connection refused",
  "/srv/a:b/c@d and https://host/a@b",
])("leaves ordinary output such as %j as it is", (text) => {
  expect(maskCredentials(text)).toBe(text);
});

test("hides the user that ssh names after a refused sign-in, but not git", () => {
  const stderr = "ada@git.example: Permission denied (publickey).\ngit@other.example: Permission denied (publickey).";
  expect(classifyGitFailure(stderr)).toMatchObject({
    code: "auth_failed",
    detail: "***@git.example: Permission denied (publickey).\ngit@other.example: Permission denied (publickey).",
  });
});

test.each([
  ["https://ada:p w/x@y@host/a.git", "https://***@host/a.git"],
  ["ada:secret@host/a.git", "***@host/a.git"],
  ["ext::ssh://token@host/a.git", "ext::ssh://***@host/a.git"],
  ["https://proxy/https://ada:secret@host/a.git", "https://proxy/https://***@host/a.git"],
  ["https://ada@proxy/https://ada:secret@host/a.git", "https://***@proxy/https://***@host/a.git"],
  ["https:/ada:secret@host/a.git", "https:/***@host/a.git"],
  ["https//ada:secret@host/a.git", "https//***@host/a.git"],
  ["//ada:secret@host/a.git", "//***@host/a.git"],
  [":secret@host/a.git", "***@host/a.git"],
  ["git@host:team/a.git", "git@host:team/a.git"],
  ["/srv/a@b", "/srv/a@b"],
])("masks the user info of %j as a whole", (url, masked) => {
  expect(maskUrl(url)).toBe(masked);
});

test("does not take long for a long line of a server", () => {
  const line = "://".repeat(300_000);
  const start = performance.now();
  expect(maskCredentials(`${line} https://ada@host/${line}`)).toBe(`${line} https://***@host/${line}`);
  expect(maskUrl(line)).toBe(line);
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("limits the detail to 64 KiB without a broken character", () => {
  const { detail = "" } = classifyGitFailure(`x${"é".repeat(100_000)}`);
  expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(64 * 1024);
  expect(detail).toMatch(/^xé+$/);
});

test("tells a tag that cannot be signed from a commit", () => {
  const failure = "error: gpg failed to sign the data";
  const messageOf = (stderr: string) => classifyGitFailure(stderr).message;
  expect(messageOf(`${failure}\nerror: unable to sign the tag`)).toBe(
    "Git could not sign the tag, so there is no new tag.",
  );
  expect(messageOf(`${failure}\nfatal: failed to write commit object`)).toBe("Git could not sign the commit.");
});
