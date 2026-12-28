import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { fakeProgram } from "../../../test/fakePrograms";
import { initRepo, newPath } from "../../../test/gitRepo";
import { readGit } from "../git/repo";
import { localRunner } from "./local";
import type { RunOptions, Runner } from "./runner";

const options: RunOptions = { cwd: "/", env: {}, timeoutMs: 10_000 };

function slowGit(): void {
  const folder = newPath("bin");
  mkdirSync(folder);
  // The child of the shell keeps the pipes open after the shell is killed.
  writeFileSync(join(folder, "git"), "#!/bin/sh\nsleep 3\necho late\n");
  chmodSync(join(folder, "git"), 0o755);
  vi.stubEnv("PATH", `${folder}:${process.env.PATH}`);
}

test("resolves with the output of a failing command", async () => {
  const result = await localRunner.run(["rev-parse", "--verify", "x"], { ...options, cwd: initRepo().path });
  expect(result).toMatchObject({ exitCode: 128, stdout: "" });
  expect(result.stderr).toContain("fatal");
});

test("passes arguments without a shell, and stdin", async () => {
  const { path } = initRepo();
  const argument = "a b'\"$HOME;`id`\n-x";
  const echoed = await localRunner.run(["rev-parse", "--sq-quote", argument], { ...options, cwd: path });
  expect(echoed.stdout).toContain("$HOME;`id`\n-x");
  const hashed = await localRunner.run(["hash-object", "--stdin"], { ...options, cwd: path, stdin: "hello\n" });
  expect(hashed.stdout.trim()).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
});

test("ignores a repository that the environment names", async () => {
  const { path } = initRepo();
  vi.stubEnv("GIT_DIR", initRepo().path);
  const { stdout } = await localRunner.run(["rev-parse", "--show-toplevel"], { ...options, cwd: path });
  expect(stdout.trim()).toBe(path);
});

test("reports a timeout without waiting for the command", async () => {
  slowGit();
  const start = performance.now();
  await expect(localRunner.run(["status"], { ...options, timeoutMs: 100 })).rejects.toMatchObject({
    error: { code: "timeout" },
    interrupted: true,
  });
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a timeout also stops the programs that Git has started", async () => {
  const folder = newPath("bin");
  mkdirSync(folder);
  const late = join(folder, "late");
  writeFileSync(join(folder, "git"), `#!/bin/sh\n(sleep 0.5; echo >"${late}") &\nwait\n`);
  chmodSync(join(folder, "git"), 0o755);
  vi.stubEnv("PATH", `${folder}:${process.env.PATH}`);
  await expect(localRunner.run(["fetch"], { ...options, timeoutMs: 100 })).rejects.toMatchObject({
    error: { code: "timeout" },
  });
  await new Promise((resolve) => setTimeout(resolve, 800));
  expect(existsSync(late)).toBe(false);
});

test("passes long output, and the exit code of a program that does not read its long input", async () => {
  const { path } = initRepo();
  const stdin = "가나다\n".repeat(300_000);
  const { stdout: hash } = await localRunner.run(["hash-object", "-w", "--stdin"], { ...options, cwd: path, stdin });
  const { stdout } = await localRunner.run(["cat-file", "blob", hash.trim()], { ...options, cwd: path });
  expect(stdout === stdin).toBe(true);

  fakeProgram("git", "echo out; echo err >&2; exit 3");
  expect(await localRunner.run(["log", "--stdin"], { ...options, stdin })).toMatchObject({
    ...{ exitCode: 3, stdout: "out\n", stderr: "err\n" },
  });
});

test.each([127, 255])("an exit code of %i has no special meaning on this machine", async (exitCode) => {
  fakeProgram("git", `exit ${exitCode}`);
  expect(await localRunner.run(["status"], options)).toMatchObject({ exitCode });
});

test("a git that is killed is a failure that names the signal", async () => {
  fakeProgram("git", "echo half; kill -9 $$");
  const result = await localRunner.run(["status"], options);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("SIGKILL");
});

test("reports a missing git", async () => {
  vi.stubEnv("PATH", newPath());
  await expect(localRunner.run(["status"], options)).rejects.toMatchObject({ error: { code: "git_missing" } });
});

test("stops when the request is cancelled", async () => {
  slowGit();
  const controller = new AbortController();
  const running = localRunner.run(["status"], { ...options, signal: controller.signal });
  controller.abort();
  await expect(running).rejects.toMatchObject({ code: "cancelled" });
  await expect(localRunner.run(["status"], { ...options, signal: controller.signal })).rejects.toMatchObject({
    code: "cancelled",
  });
});

test("reads run without prompts, locks or a foreign language, for at most 30 seconds", async () => {
  const run = vi.fn<Runner["run"]>(async () => ({ exitCode: 0, stdout: "out", stderr: "" }));
  expect(await readGit({ runner: { run }, cwd: "/repo" }, ["status"])).toBe("out");
  expect(run).toHaveBeenCalledWith(["status"], {
    cwd: "/repo",
    env: {
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      GCM_INTERACTIVE: "never",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
    },
    timeoutMs: 30_000,
  });
});
