import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { fakeProgram, fakeSsh } from "../../../test/fakePrograms";
import { initRepo, newPath } from "../../../test/gitRepo";
import { localRunner } from "./local";
import type { RunOptions } from "./runner";
import { privateFolder, quote, sshRunner } from "./ssh";

const options: RunOptions = { cwd: "/", env: {}, timeoutMs: 10_000 };
const run = (argv: string[], more: Partial<RunOptions> = {}) =>
  sshRunner("build-01").run(argv, { ...options, ...more });

const TRICKY = [
  "a b",
  "it's",
  '"$HOME"',
  "`id`",
  "$(id)",
  "\\",
  "\\'\\\\",
  "\n",
  "-x",
  "",
  "*",
  "~",
  "!!",
  "한글 ;&|<>#%",
];

const shells = ["sh", "bash", "dash", "zsh", "fish"].filter((shell) => {
  try {
    return execFileSync("sh", ["-c", `command -v ${shell}`], { stdio: "pipe" }).length > 0;
  } catch {
    return false;
  }
});

test.each(shells)("%s passes every argument on unchanged", async (shell) => {
  const words = ["printf", "%s\\0", ...TRICKY];
  const printed = execFileSync(shell, ["-c", words.map(quote).join(" ")], { encoding: "utf8" });
  expect(printed.split("\0").slice(0, -1)).toEqual(TRICKY);

  fakeSsh("", shell);
  const { path } = initRepo(newPath('it\'s a "$HOME" \\ `x`\n-repo'));
  expect((await run(["rev-parse", "--show-toplevel"], { cwd: path })).stdout).toBe(`${path}\n`);
});

test("asks ssh for one lasting connection without questions, and gives Git its environment there", async () => {
  const calls = fakeSsh('[ "$SSH_ASKPASS_REQUIRE" = never ] || exit 255');
  await run(["-c", "alias.show=!echo $GIT_ASKPASS-$LC_ALL", "show"], { env: { LC_ALL: "C", GIT_ASKPASS: "" } });
  const [host, flags, command] = calls()[1].split("|");
  expect(host).toBe("build-01");
  const [, folder] = /ControlPath=(\S+)\/%C/.exec(flags)!;
  expect(flags.trim().split(" -o ").join(" ").replace(/^-o /, "")).toBe(
    `BatchMode=yes ConnectTimeout=15 ServerAliveInterval=15 ServerAliveCountMax=4 ControlMaster=no ControlPersist=300 ClearAllForwardings=yes RemoteCommand=none RequestTTY=no ControlPath=${folder}/%C`,
  );
  // 40 characters of hash, and 17 that ssh adds. macOS takes 103.
  expect(folder.length + 1 + 40 + 17).toBeLessThanOrEqual(103);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(command).toContain("'env' 'LC_ALL=C' 'GIT_ASKPASS=' 'git' '-C' '/'");
});

test("passes long input and output, and the exit code of Git", async () => {
  fakeSsh();
  const { path } = initRepo();
  const stdin = "가나다\n".repeat(300_000);
  const { stdout: hash } = await run(["hash-object", "-w", "--stdin"], { cwd: path, stdin });
  expect((await run(["cat-file", "blob", hash.trim()], { cwd: path })).stdout).toBe(stdin);
  const failed = await run(["rev-parse", "--verify", "x"], { cwd: path });
  expect(failed).toMatchObject({ exitCode: 128, stdout: "", stderr: expect.stringContaining("fatal") });
});

test("leaves out what the startup files of the shell print", async () => {
  fakeSsh("echo Welcome; echo to the server >&2");
  expect((await run(["version"])).stdout).toMatch(/^git version/);
});

test("keeps the text in the output of Git that marks where that output starts", async () => {
  const calls = fakeSsh("echo Welcome");
  await run(["version"]);
  const marker = /printf %s '([^']+)'/.exec(calls()[1])![1];
  const echoed = await run(["-c", `alias.say=!printf '%s\\n' '${marker}' 'x${marker}'; echo '${marker}' >&2`, "say"]);
  expect(echoed).toEqual({ exitCode: 0, stdout: `${marker}\nx${marker}\n`, stderr: `${marker}\n` });
});

test("ends with the command although the connection in the background keeps stderr open", async () => {
  fakeSsh("(exec >&- </dev/null; sleep 5) &\necho first >&2");
  const start = performance.now();
  const { stdout, stderr } = await run(["version"]);
  expect(performance.now() - start).toBeLessThan(2_000);
  expect(stdout).toMatch(/^git version/);
  expect(stderr).toBe("first\n");
});

test.each([
  ["ada@build-01: Permission denied (publickey,password).", "asked for a password"],
  ["ada@build-01: Permission denied (publickey).", "did not accept an SSH key"],
  ["No ED25519 host key is known for build-01.\nHost key verification failed.", "does not know the host key"],
  ["@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.", "is not the one"],
  ["ssh: Could not resolve hostname build-01: Name or service not known", "cannot find a server"],
  ["ssh: connect to host build-01 port 22: Connection refused", "refused the connection"],
  ["ssh: connect to host build-01 port 22: Operation timed out", "did not answer in time"],
  ["", "The SSH connection failed."],
])("explains %j", async (stderr, message) => {
  fakeSsh(`cat >&2 <<'END'\n${stderr}\nEND\nexit 255`);
  await expect(run(["status"])).rejects.toMatchObject({
    error: {
      code: "host_unreachable",
      message: expect.stringContaining(message),
      detail: stderr || undefined,
      command: "ssh -o BatchMode=yes build-01 true",
    },
  });
});

test("a connection that breaks under Git, and a server that runs no commands, are no failures of Git", async () => {
  fakeSsh(
    '[ "$command" = true ] && echo > "$connection" && exit; sh -c "$command"; echo "Connection refused" >&2; exit 255',
  );
  await expect(run(["version"])).rejects.toMatchObject({
    error: { code: "host_unreachable", message: "The SSH connection was lost." },
  });
  fakeSsh("echo This account is currently not available.; exit 1");
  await expect(run(["version"])).rejects.toMatchObject({
    error: { code: "host_unreachable", detail: expect.stringContaining("not available") },
  });
});

test("an ssh that is killed before Git answers leaves open what the host did", async () => {
  fakeSsh('[ "$command" = true ] || kill -9 $$');
  await expect(run(["version"])).rejects.toMatchObject({ error: { code: "host_unreachable" }, interrupted: true });
});

test("reports a host without git, and a machine without ssh", async () => {
  fakeSsh('PATH=/nowhere exec /bin/sh -c "$(echo "$command" | sed "s:\'env\':/usr/bin/env:")"');
  await expect(run(["version"])).rejects.toMatchObject({ error: { code: "git_missing" } });
  vi.stubEnv("PATH", newPath());
  await expect(run(["version"])).rejects.toMatchObject({ error: { code: "host_unreachable" } });
});

test.each(["", "-oProxyCommand=touch x"])("does not give %j to ssh as a host", async (host) => {
  const calls = fakeSsh();
  await expect(sshRunner(host).run(["version"], options)).rejects.toMatchObject({
    error: { code: "host_unsupported" },
  });
  expect(calls()).toEqual([]);
});

test("commands that start at the same time open one connection, and share its failure", async () => {
  const calls = fakeSsh('[ "$command" = true ] && sleep 0.2');
  const cancelled = new AbortController();
  const waiting = run(["version"], { signal: cancelled.signal });
  const others = [run(["version"]), run(["version"])];
  await vi.waitFor(() => expect(calls()).toHaveLength(1));
  cancelled.abort();
  await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
  for (const { exitCode } of await Promise.all(others)) expect(exitCode).toBe(0);
  expect(calls().map((call) => call.endsWith("|true"))).toEqual([true, false, false]);
  // A command that opened it would take the connection along when it is stopped.
  const firstMaster = calls().map((call) => /ControlMaster=(\w+)/.exec(call)![1]);
  expect(firstMaster).toEqual(["auto", "no", "no"]);

  const refused = fakeSsh("sleep 0.2; echo Connection refused >&2; exit 255");
  for (const { status } of await Promise.allSettled([run(["version"]), run(["status"])]))
    expect(status).toBe("rejected");
  expect(refused()).toHaveLength(1);
});

test("a host that never answers is given up, and ssh stopped with its children", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const late = newPath("late");
  const calls = fakeSsh(`(sleep 1; echo > ${late}) & wait`);
  const failure = expect(run(["status"])).rejects.toMatchObject({
    error: { code: "host_unreachable", message: "The server did not answer in time." },
  });
  await vi.waitFor(() => expect(calls()).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(25_000);
  await failure;
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(existsSync(late)).toBe(false);
});

test("a connection in which no command starts anymore is left", async () => {
  const calls = fakeSsh('[ "$command" = true ] || [ -n "$control" ] || sleep 3');
  await expect(run(["status"], { timeoutMs: 300 })).rejects.toMatchObject({
    error: { code: "host_unreachable", message: "The server did not answer in time." },
  });
  expect(calls().map((call) => call.includes("-O stop"))).toEqual([false, false, true]);
});

test("a timeout of Git spares the connection, and is no failure of the host", async () => {
  const alive = newPath("alive");
  fakeSsh(`if [ "$command" = true ]; then (exec >&- 2>&- </dev/null; sleep 0.8; echo > ${alive}) &
elif [ -z "$control" ]; then sh -c "$(printf %s "$command" | sed "s/; .*//")"; sleep 3; fi`);
  await expect(run(["log"], { timeoutMs: 300 })).rejects.toMatchObject({
    error: { code: "timeout" },
    interrupted: true,
  });
  await vi.waitFor(() => expect(existsSync(alive)).toBe(true), { timeout: 3_000 });
});

test("a cancelled request stops ssh, and one that was cancelled before never starts it", async () => {
  const calls = fakeSsh("sleep 3");
  const controller = new AbortController();
  const running = run(["status"], { signal: controller.signal });
  controller.abort();
  await expect(running).rejects.toMatchObject({ code: "cancelled" });
  const before = calls().length;
  await expect(run(["status"], { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(calls().length).toBe(before);
});

test("uses no folder for the connections that someone else can open", () => {
  const folder = newPath("sockets");
  expect(privateFolder(folder)).toBe(folder);
  expect(privateFolder(folder)).toBe(folder);
  const link = newPath("link");
  symlinkSync(folder, link);
  const open = newPath("open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  for (const path of [link, open]) expect(() => privateFolder(path)).toThrow("not a private folder");
});

test("a program that keeps stdout open past the exit is waited for", async () => {
  fakeProgram("git", "(sleep 0.3; echo late) &");
  expect((await localRunner.run(["version"], options)).stdout).toBe("late\n");
});
