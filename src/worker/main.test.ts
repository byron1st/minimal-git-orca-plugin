import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, test, vi } from "vitest";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import { fakeOrca } from "../../test/fakePrograms";
import type { Result, SearchPart } from "../protocol";
import * as main from "./main";

type Row = { path: string; hostId?: string | null };

/** Mounts the worker with one workspace for each row: `w0`, `w1`, … */
function mount(...rows: (string | Row)[]): Promise<TestWorker> {
  const workspaces = rows.map((row, index) => ({
    id: `w${index}`,
    kind: "worktree",
    name: "workspace",
    branch: null,
    hostId: "local",
    ...(typeof row === "string" ? { path: row } : row),
  }));
  return mountWorker(main, { host: mockHost({ results: { "workspace.list": { workspaces, truncated: false } } }) });
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}\n${result.error.detail}`);
  return result.value;
}

const readState = async (worker: TestWorker, workspaceId = "w0") =>
  valueOf(await worker.request("repo.state", { workspaceId }));
const readPage = async (worker: TestWorker, skip = 0, limit = 1000) =>
  valueOf(await worker.request("graph.page", { workspaceId: "w0", skip, limit }));

/** Puts a shell script in the place of `git`. */
function fakeGit(script: string): void {
  const folder = newPath("bin");
  mkdirSync(folder);
  writeFileSync(join(folder, "git"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, "git"), 0o755);
  vi.stubEnv("PATH", `${folder}:${process.env.PATH}`);
}

test("rejects invalid input without looking at a workspace", async () => {
  const worker = await mountWorker(main);
  const invalid = { code: "invalid_params" };
  const page = { workspaceId: "w0", skip: 0, limit: 300 };
  await expect(worker.request("repo.open")).rejects.toMatchObject(invalid);
  await expect(worker.request("repo.state", { workspaceId: "" })).rejects.toMatchObject(invalid);
  await expect(worker.request("repo.check", { workspaceId: "w0" } as never)).rejects.toMatchObject(invalid);
  for (const wrong of [{ skip: -1 }, { skip: 0.5 }, { limit: 0 }, { limit: 1001 }, { limit: "--all" as never }]) {
    await expect(worker.request("graph.page", { ...page, ...wrong })).rejects.toMatchObject(invalid);
  }
  const search = { ...page, query: "x" };
  for (const wrong of [{ query: "" }, { query: "x".repeat(1001) }, { limit: 5001 }]) {
    await expect(worker.request("graph.search", { ...search, ...wrong })).rejects.toMatchObject(invalid);
  }
  for (const hash of ["", "HEAD", "--all", "abc1234"]) {
    await expect(worker.request("commit.details", { workspaceId: "w0", hash })).rejects.toMatchObject(invalid);
  }
  await expect(worker.request("remote.fetch", { workspaceId: "w0", remote: "" })).rejects.toMatchObject(invalid);
});

test("workspace.focused names the focused workspace, and fails when Orca does not tell which one that is", async () => {
  const context = { displayName: "orders", branch: "main", terminals: [] };
  let answer: object | null = { ...context, workspaceId: "w0" };
  const worker = await mountWorker(main, { host: mockHost({ results: { "workspace.readContext": () => answer } }) });
  expect(await worker.request("workspace.focused")).toEqual({ ok: true, value: { id: "w0", name: "orders" } });
  expect(worker.logs).toEqual([]);

  const error = { code: "git_failed", message: "Orca did not say which workspace is focused." };
  for (answer of [null, context]) {
    expect(await worker.request("workspace.focused")).toEqual({ ok: false, error });
  }
  const logged: unknown = expect.stringContaining("workspace.focused: git_failed");
  expect(worker.logs).toEqual([logged, logged]);
});

test("repo.open describes the repository of a folder, a subfolder, a symlink and a worktree", async () => {
  const repo = initRepo(newPath("my\napp"));
  repo.commit("first");
  const subfolder = join(repo.path, "src");
  mkdirSync(subfolder);
  const link = newPath("link");
  symlinkSync(repo.path, link);
  const worktree = newPath("other");
  repo.git("worktree", "add", "--quiet", worktree);

  const worker = await mount({ path: repo.path, hostId: null }, subfolder, link, worktree);
  const open = async (workspaceId: string) => valueOf(await worker.request("repo.open", { workspaceId }));
  const main0 = await open("w0");
  expect(main0).toEqual({ name: "my\napp", key: expect.any(String), host: null, worktreePath: repo.path });
  expect(await open("w1")).toEqual(main0);
  expect(await open("w2")).toEqual(main0);
  expect(await open("w3")).toEqual({ ...main0, worktreePath: worktree });
  const another = valueOf(await (await mount(initRepo().path)).request("repo.open", { workspaceId: "w0" }));
  expect(another.key).not.toBe(main0.key);
});

test("repo.open reports what is not a usable repository", async () => {
  const folder = newPath("plain");
  mkdirSync(folder);
  const bare = newPath("bare.git");
  initRepo().git("init", "--quiet", "--bare", bare);
  fakeOrca({});
  const worker = await mount(folder, newPath("gone"), "", bare, { path: "/srv/app", hostId: "wsl:1" });
  const code = async (workspaceId: string) => {
    const result = await worker.request("repo.open", { workspaceId });
    return result.ok ? "ok" : result.error.code;
  };
  expect(await code("w0")).toBe("not_a_repo");
  expect(await code("w1")).toBe("not_a_repo");
  expect(await code("w2")).toBe("not_a_repo");
  expect(await code("w3")).toBe("not_a_repo");
  expect(await code("w4")).toBe("host_unsupported");
  // Not a folder without a repository, which `not_a_repo` stands for.
  expect(await code("unknown")).toBe("git_failed");
  expect(worker.logs.at(-1)).toContain("unknown");
});

test("repo.open names the required and the found version of an old Git", async () => {
  const { path } = initRepo();
  fakeGit('echo "git version 2.35.9 (Apple Git-1)"');
  const result = await (await mount(path)).request("repo.open", { workspaceId: "w0" });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "git_missing", gitVersion: "2.35.9" },
  });
  expect(JSON.stringify(result)).toMatch(/2\.36.*2\.35\.9/);
});

test("repo.open names the required version when there is no git", async () => {
  const { path } = initRepo();
  vi.stubEnv("PATH", newPath("empty"));
  const result = await (await mount(path)).request("repo.open", { workspaceId: "w0" });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "git_missing", message: expect.stringContaining("2.36") },
  });
});

test("repo.open names the required version when git only asks to install the developer tools", async () => {
  const { path } = initRepo();
  fakeGit('echo "xcode-select: note: No developer tools were found" >&2; exit 1');
  const result = await (await mount(path)).request("repo.open", { workspaceId: "w0" });
  expect(result).toMatchObject({
    ok: false,
    error: {
      code: "git_missing",
      message: expect.stringContaining("2.36"),
      detail: expect.stringContaining("xcode-select"),
    },
  });
});

test("masks credentials in the answer and in the log", async () => {
  const { path } = initRepo();
  fakeGit(`[ "$3" = version ] && { echo "git version 2.50.0"; exit; }
echo "fatal: Authentication failed for 'https://ada:s3cret@example.com/app.git/'" >&2; exit 128`);
  const worker = await mount(path);
  const result = await worker.request("repo.state", { workspaceId: "w0" });
  expect(result).toMatchObject({ ok: false, error: { code: "auth_failed" } });
  expect(JSON.stringify(result)).toContain("https://***@example.com");
  expect(worker.logs.join()).toMatch(/repo\.state: auth_failed: git rev-parse exited with 128 after \d+ ms/);
  expect(JSON.stringify([result, worker.logs])).not.toContain("s3cret");
});

test("repo.state reads branches, tags, worktrees and changed files", async () => {
  const origin = initRepo();
  const first = origin.commit("first");
  origin.git("branch", "feature/x");
  origin.git("branch", "old");
  const repo = cloneRepo(origin, "--origin=team/origin");
  repo.git("branch", "--track", "old", "team/origin/old");
  repo.git("branch", "--no-track", "alone");
  origin.git("branch", "-D", "old");
  const theirs = origin.commit("theirs");
  repo.git("fetch", "--quiet", "--prune");
  repo.commit("ours 1");
  repo.commit("ours 2");
  repo.git("tag", "light", first);
  repo.gitWith({ date: 1_900_000_000 }, "tag", "-a", "-m", "note", "annotated", first);
  repo.gitWith({ date: 1_900_000_060 }, "tag", "-a", "-m", "note", "nested", "annotated");
  repo.git("tag", "tree", "HEAD^{tree}");
  repo.gitWith({ date: 1_900_000_120 }, "tag", "-a", "-m", "note", "noted-tree", "HEAD^{tree}");
  const detached = newPath("detached");
  repo.git("worktree", "add", "--quiet", "--detach", detached, first);
  const gone = newPath("gone");
  repo.git("worktree", "add", "--quiet", "-b", "gone", gone, first);
  rmSync(gone, { recursive: true });
  repo.write("? old", "text\n");
  repo.git("add", ".");
  const base = repo.commit("a file");
  repo.git("mv", "? old", "2 renamed");
  repo.write("? new\nfile", "");

  const worker = await mount(repo.path, detached);
  const state = await readState(worker);
  const dateOf = (commit: string) => Number(repo.git("log", "-1", "--format=%ct", commit));
  const firstAt = dateOf(first);
  const upstream = { remote: "team/origin", gone: false, ahead: 0, behind: 0 };
  expect(state).toMatchObject({
    head: { kind: "branch", name: "main", commit: base },
    branchesTruncated: false,
    remoteBranchesTruncated: false,
    tagsTruncated: false,
    remotes: ["team/origin"],
    // The rename counts as two: the old path is gone and the new one is there.
    changedFiles: 3,
  });
  expect(state.branches).toHaveLength(4);
  expect(state.branches).toEqual(
    expect.arrayContaining([
      {
        name: "main",
        commit: base,
        at: dateOf(base),
        upstream: { ...upstream, branch: "main", ref: "refs/remotes/team/origin/main", ahead: 3, behind: 1 },
      },
      {
        name: "old",
        commit: first,
        at: firstAt,
        upstream: { ...upstream, branch: "old", ref: "refs/remotes/team/origin/old", gone: true },
      },
      { name: "alone", commit: first, at: firstAt },
      { name: "gone", commit: first, at: firstAt },
    ]),
  );
  expect(state.remoteBranches).toHaveLength(2);
  expect(state.remoteBranches).toEqual(
    expect.arrayContaining([
      { remote: "team/origin", branch: "main", commit: theirs, at: dateOf(theirs) },
      { remote: "team/origin", branch: "feature/x", commit: first, at: firstAt },
    ]),
  );
  const tagId = (name: string) => repo.git("rev-parse", `refs/tags/${name}`);
  // Newest first, by the date of the tag where it has one.
  expect(state.tags.slice(0, 3).map(({ name }) => name)).toEqual(["noted-tree", "nested", "annotated"]);
  expect(state.tags).toHaveLength(5);
  expect(state.tags).toEqual(
    expect.arrayContaining([
      { name: "light", objectId: first, commit: first, at: firstAt },
      { name: "annotated", objectId: tagId("annotated"), commit: first, at: 1_900_000_000 },
      { name: "nested", objectId: tagId("nested"), commit: first, at: 1_900_000_060 },
      { name: "tree", objectId: tagId("tree"), commit: null, at: null },
      { name: "noted-tree", objectId: tagId("noted-tree"), commit: null, at: 1_900_000_120 },
    ]),
  );
  expect(state.worktrees).toHaveLength(3);
  expect(state.worktrees).toEqual(
    expect.arrayContaining([
      { path: repo.path, branch: "main", commit: base, current: true, prunable: false },
      { path: detached, branch: null, commit: first, current: false, prunable: false },
      { path: gone, branch: "gone", commit: first, current: false, prunable: true },
    ]),
  );
  const other = await readState(worker, "w1");
  expect(other.head).toEqual({ kind: "detached", commit: first });
  expect(other.changedFiles).toBe(0);
  expect(other.worktrees.find(({ current }) => current)?.path).toBe(detached);
});

test("repo.check reports each kind of change and nothing else", async () => {
  const origin = initRepo();
  origin.commit("first");
  const repo = cloneRepo(origin);
  repo.write("file", "1\n");
  repo.git("add", ".");
  repo.commit("a file");
  repo.git("remote", "set-url", "origin", "https://unreachable.invalid/app.git");
  const worker = await mount(repo.path);

  const changes: [string, () => void][] = [
    ["commit", () => repo.commit("second")],
    ["branch", () => repo.git("branch", "topic")],
    ["tag", () => repo.git("tag", "v1")],
    ["tag object", () => repo.git("tag", "-f", "-a", "-m", "note", "v1")],
    ["upstream", () => repo.git("branch", "--set-upstream-to=origin/main", "topic")],
    ["switch", () => repo.git("switch", "--quiet", "topic")],
    ["detach", () => repo.git("switch", "--quiet", "--detach")],
    ["worktree", () => repo.git("worktree", "add", "--quiet", "--detach", newPath())],
    ["edit", () => repo.write("file", "2\n")],
    ["new file", () => repo.write("new", "")],
    ["remote branch", () => repo.git("update-ref", "-d", "refs/remotes/origin/main")],
  ];
  for (const [name, change] of changes) {
    const { fingerprint } = await readState(worker);
    const check = async () => valueOf(await worker.request("repo.check", { workspaceId: "w0", fingerprint }));
    expect(await check(), `before: ${name}`).toEqual({ changed: false });
    change();
    expect(await check(), `after: ${name}`).toEqual({ changed: true });
  }
  // The same number of changed files is no change.
  const { fingerprint } = await readState(worker);
  repo.write("file", "3\n");
  expect(valueOf(await worker.request("repo.check", { workspaceId: "w0", fingerprint }))).toEqual({ changed: false });
});

/** Two roots, two merges, a stash, and commits that only a tag or a worktree holds. */
function tangledRepo(): { repo: TestRepo; stashes: string[] } {
  const repo = initRepo();
  repo.write("file", "1\n");
  repo.git("add", ".");
  repo.commit("root");
  repo.git("switch", "--quiet", "-c", "topic");
  repo.commit("topic 1");
  repo.commit("topic 2");
  repo.git("switch", "--quiet", "main");
  repo.commit("main 1");
  repo.git("merge", "--quiet", "--no-ff", "-m", "merge topic", "topic");
  repo.git("switch", "--quiet", "--orphan", "island");
  repo.commit("second root");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--allow-unrelated-histories", "-m", "merge island", "island");
  repo.commit("main 2");
  repo.git("switch", "--quiet", "--detach");
  repo.commit("only a tag");
  repo.git("tag", "kept");
  repo.git("switch", "--quiet", "main");
  const worktree = newPath();
  repo.git("worktree", "add", "--quiet", "--detach", worktree);
  repo.git("-C", worktree, "commit", "--quiet", "--allow-empty", "-m", "only a worktree");
  repo.write("file", "2\n");
  repo.git("stash");
  return { repo, stashes: repo.git("log", "--format=%H", "--walk-reflogs", "stash").split("\n") };
}

test("graph.page puts children first, without gaps, doubles or stashes", async () => {
  const { repo, stashes } = tangledRepo();
  repo.git("config", "log.showSignature", "true");
  const worker = await mount(repo.path);
  const { commits, done, tips } = await readPage(worker);
  expect(done).toBe(true);
  expect(tips).toBe((await readState(worker)).tips);

  const subjects = commits.map(({ subject }) => subject);
  expect([...subjects].sort()).toEqual(
    [
      ...["root", "topic 1", "topic 2", "main 1", "merge topic", "second root", "merge island", "main 2"],
      ...["only a tag", "only a worktree"],
    ].sort(),
  );
  const position = new Map(commits.map(({ hash }, index) => [hash, index]));
  for (const { hash, parents } of commits) {
    for (const parent of parents) expect(position.get(parent)).toBeGreaterThan(position.get(hash) ?? Infinity);
  }
  expect(commits.filter(({ parents }) => parents.length === 2)).toHaveLength(2);
  expect(commits.filter(({ parents }) => parents.length === 0)).toHaveLength(2);
  expect(stashes.some((hash) => position.has(hash))).toBe(false);
  expect(commits[0]).toMatchObject({ author: "Ada", committedAt: expect.any(Number) });

  const pages = [];
  for (let skip = 0; skip < commits.length; skip += 3) pages.push(await readPage(worker, skip, 3));
  expect(pages.flatMap((page) => page.commits)).toEqual(commits);
  expect(pages.map((page) => page.done)).toEqual([false, false, false, true]);
  expect(await readPage(worker, commits.length, 3)).toEqual({ commits: [], done: true, tips });
});

test("graph.page puts a parent after its child when the clock ran backwards", async () => {
  const repo = initRepo();
  const tree = repo.git("hash-object", "-t", "tree", "-w", "/dev/null");
  const commitAt = (date: number, ...parents: string[]) =>
    repo.gitWith({ date }, "commit-tree", ...parents.flatMap((parent) => ["-p", parent]), "-m", "x", tree);
  const base = commitAt(1_900_000_000);
  const left = commitAt(1_700_000_000, base);
  const right = commitAt(1_800_000_000, base);
  repo.git("update-ref", "refs/heads/main", commitAt(1_600_000_000, left, right));
  const { commits } = await readPage(await mount(repo.path));
  expect(commits.map(({ committedAt }) => committedAt)).toEqual([
    1_600_000_000, 1_800_000_000, 1_700_000_000, 1_900_000_000,
  ]);
});

test("a repository without commits and a shallow clone work", async () => {
  const empty = initRepo();
  empty.write("new", "");
  const origin = initRepo();
  origin.commit("first");
  const last = origin.commit("second");
  const shallow = cloneRepo(origin, "--depth=1");

  const emptyWorker = await mount(empty.path);
  expect(await readState(emptyWorker)).toMatchObject({
    head: { kind: "unborn", name: "main" },
    branches: [],
    worktrees: [{ path: empty.path, branch: "main", commit: null, current: true }],
    changedFiles: 1,
  });
  expect(await readPage(emptyWorker)).toMatchObject({ commits: [], done: true });

  const shallowWorker = await mount(shallow.path);
  expect((await readState(shallowWorker)).head).toEqual({ kind: "branch", name: "main", commit: last });
  expect((await readPage(shallowWorker)).commits).toMatchObject([{ hash: last, parents: [] }]);
});

test("names a submodule and marks its worktree as the current one", async () => {
  const library = initRepo();
  library.commit("library");
  const repo = initRepo();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "lib");
  const path = join(repo.path, "lib");
  const worker = await mount(path);
  expect(valueOf(await worker.request("repo.open", { workspaceId: "w0" }))).toMatchObject({
    name: basename(path),
    worktreePath: path,
  });
  expect((await readState(worker)).worktrees).toMatchObject([{ path, current: true }]);
});

test("a worktree of a bare repository has the name of the project, and the bare folder is no worktree", async () => {
  const origin = initRepo();
  const commit = origin.commit("first");
  const project = newPath("app");
  mkdirSync(project);
  const bare = join(project, ".bare");
  origin.git("clone", "--quiet", "--bare", origin.path, bare);
  const path = join(project, "main");
  origin.git("-C", bare, "worktree", "add", "--quiet", path, "main");

  const worker = await mount(path);
  expect(valueOf(await worker.request("repo.open", { workspaceId: "w0" }))).toMatchObject({
    name: "app",
    worktreePath: path,
  });
  expect((await readState(worker)).worktrees).toEqual([
    { path, branch: "main", commit, current: true, prunable: false },
  ]);
});

test("counts a conflicted file as changed", async () => {
  const repo = initRepo();
  const commitFile = (content: string) => {
    repo.write("file", content);
    repo.git("add", ".");
    repo.commit(content);
  };
  commitFile("base");
  repo.git("switch", "--quiet", "-c", "topic");
  commitFile("theirs");
  repo.git("switch", "--quiet", "main");
  commitFile("ours");
  expect(() => repo.git("merge", "topic")).toThrow();
  expect((await readState(await mount(repo.path))).changedFiles).toBe(1);
});

test("graph.page returns fewer commits than asked for when they would not fit, and the next page goes on", async () => {
  const repo = initRepo();
  const total = 1000;
  // Three bytes for each character: 1000 of these subjects are about 1.4 MiB.
  const subject = (index: number) => `${index} ${"가".repeat(480)}`;
  const stream = Array.from({ length: total }, (_, index) => {
    const message = subject(index);
    const date = 1_700_000_000 + index;
    return `commit refs/heads/main\ncommitter Ada <ada@example.com> ${date} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
  });
  repo.gitWith({ input: stream.join("") }, "fast-import", "--quiet");
  const worker = await mount(repo.path);

  const first = await readPage(worker);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(1024 * 1024);
  expect(first.commits.length).toBeLessThan(total);
  expect(first.done).toBe(false);
  const second = await readPage(worker, first.commits.length);
  expect(second.done).toBe(true);
  expect([...first.commits, ...second.commits].map((commit) => commit.subject)).toEqual(
    Array.from({ length: total }, (_, index) => subject(total - 1 - index)),
  );
});

test("cuts what would not fit in a response, and says so", async () => {
  const repo = initRepo();
  const head = repo.commit("x".repeat(10_000));
  const name = (index: number) => `${"n".repeat(200)}-${index}`;
  const refs = Array.from({ length: 4000 }, (_, index) => [
    `create refs/tags/${name(index)} ${head}`,
    `create refs/remotes/origin/${name(index)} ${head}`,
  ]);
  repo.gitWith({ input: `${refs.flat().join("\n")}\n` }, "update-ref", "--stdin");
  const worker = await mount(repo.path);
  const state = await readState(worker);
  expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(1024 * 1024);
  expect(state).toMatchObject({ branchesTruncated: false, remoteBranchesTruncated: true, tagsTruncated: true });
  expect(state.tags.length).toBeGreaterThan(1000);
  expect(state.remoteBranches.length).toBeGreaterThan(1000);
  expect((await readPage(worker)).commits[0].subject.length).toBeLessThan(1000);
});

test("repo.state counts untracked files whatever the Git config says", async () => {
  const repo = initRepo();
  repo.git("config", "status.showUntrackedFiles", "no");
  repo.write("new", "");
  mkdirSync(join(repo.path, "folder"));
  repo.write("folder/one", "");
  repo.write("folder/two", "");
  expect((await readState(await mount(repo.path))).changedFiles).toBe(2);
});

test("repo.state of a partial clone does not contact the remote", async () => {
  const origin = initRepo();
  origin.git("config", "uploadpack.allowFilter", "true");
  origin.write("old", "one\ntwo\nthree\nfour\n");
  origin.git("add", ".");
  origin.commit("first");
  const clone = cloneRepo(origin, "--filter=blob:none", "--no-checkout");
  clone.git("read-tree", "HEAD");
  expect(clone.git("rev-list", "--objects", "--missing=print", "HEAD")).toMatch(/^\?/m);
  rmSync(origin.path, { recursive: true });

  clone.git("rm", "--quiet", "--cached", "old");
  clone.write("new", "one\ntwo\nthree\n4\n");
  clone.git("add", "new");
  expect((await readState(await mount(clone.path))).changedFiles).toBe(2);
});

test("repo.state of a repository with a partially cloned submodule does not contact the remote", async () => {
  const origin = initRepo();
  origin.git("config", "uploadpack.allowFilter", "true");
  origin.write("old", "one\ntwo\nthree\nfour\n");
  origin.git("add", ".");
  origin.commit("first");
  const repo = initRepo();
  const library = openTestRepo(join(repo.path, "lib"));
  repo.git("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${origin.path}`, library.path);
  library.git("read-tree", "HEAD");
  repo.git("add", "lib");
  repo.commit("a submodule");
  expect(library.git("rev-list", "--objects", "--missing=print", "HEAD")).toMatch(/^\?/m);
  rmSync(origin.path, { recursive: true });

  // Git runs a `git status` of its own in the submodule.
  library.git("rm", "--quiet", "--cached", "old");
  library.write("new", "one\ntwo\nthree\n4\n");
  library.git("add", "new");
  expect((await readState(await mount(repo.path))).changedFiles).toBe(1);
});

test("repo.state counts a submodule with untracked files whatever its Git config says", async () => {
  const library = initRepo();
  library.commit("first");
  const repo = initRepo();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", `file://${library.path}`, "library");
  repo.commit("first");
  const submodule = openTestRepo(join(repo.path, "library"));
  submodule.git("config", "status.showUntrackedFiles", "no");
  submodule.write("new", "");
  expect((await readState(await mount(repo.path))).changedFiles).toBe(1);
});

test("repo.state does not fetch the missing folders of a treeless clone", async () => {
  const origin = initRepo();
  origin.git("config", "uploadpack.allowFilter", "true");
  origin.write("file", "");
  origin.git("add", ".");
  origin.commit("first");
  const clone = cloneRepo(origin, "--filter=tree:0", "--no-checkout");
  const missing = () => clone.git("rev-list", "--objects", "--missing=print", "HEAD").match(/^\?/gm)?.length;
  expect(missing()).toBe(1);

  const result = await (await mount(clone.path)).request("repo.state", { workspaceId: "w0" });
  expect(result).toMatchObject({ ok: false, error: { code: "git_failed" } });
  expect(missing()).toBe(1);
});

const readDetails = async (worker: TestWorker, hash: string) =>
  valueOf(await worker.request("commit.details", { workspaceId: "w0", hash }));

test("commit.details describes a first commit, a rename, a binary file and a merge", async () => {
  const repo = initRepo();
  mkdirSync(join(repo.path, "a folder"));
  repo.write("a folder/old\tname", "1\n2\n3\n4\n5\n");
  repo.write("image", "a\0b");
  repo.git("add", ".");
  const first = repo.commit("first");
  repo.git("mv", "a folder/old\tname", "새 이름\n");
  repo.write("새 이름\n", "1\n2\n3\n4\n5\n6\n");
  repo.write("image", "a\0c");
  repo.git("add", ".");
  const author = "--author=Grace <grace@example.com>";
  repo.git("commit", "--quiet", author, "-m", "Second\n\nWhy it was\nneeded.\n\nSigned-off-by: x");
  const second = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "-c", "topic", first);
  repo.write("topic", "1\n");
  repo.git("add", ".");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--no-ff", "-m", "merge", "topic");
  // None of these may change the answer.
  repo.git("config", "diff.renames", "false");
  repo.git("config", "log.showSignature", "true");
  const worker = await mount(repo.path);

  const root = await readDetails(worker, first);
  expect(root).toMatchObject({ hash: first, parents: [], subject: "first", body: "" });
  expect(root.committer).toEqual(root.author);
  expect(root.changes).toEqual({
    files: [
      { path: "a folder/old\tname", lines: { added: 5, deleted: 0 } },
      { path: "image", lines: "binary" },
    ],
    fileCount: 2,
    added: 5,
    deleted: 0,
  });

  expect(await readDetails(worker, second)).toEqual({
    hash: second,
    parents: [first],
    subject: "Second",
    body: "Why it was\nneeded.\n\nSigned-off-by: x",
    author: { name: "Grace", email: "grace@example.com", at: expect.any(Number) },
    committer: { name: "Ada", email: "ada@example.com", at: expect.any(Number) },
    changes: {
      files: expect.arrayContaining([
        { path: "image", lines: "binary" },
        { oldPath: "a folder/old\tname", path: "새 이름\n", lines: { added: 1, deleted: 0 } },
      ]),
      fileCount: 2,
      added: 1,
      deleted: 0,
    },
  });

  const merge = await readDetails(worker, repo.git("rev-parse", "HEAD"));
  expect(merge.parents).toEqual([second, topic]);
  expect(merge.changes?.files).toEqual([{ path: "topic", lines: { added: 1, deleted: 0 } }]);

  const missing = await worker.request("commit.details", { workspaceId: "w0", hash: "0".repeat(40) });
  expect(missing).toMatchObject({ ok: false, error: { code: "git_failed" } });
});

test("commit.details lists 500 files and counts them all, and always fits in a response", async () => {
  const repo = initRepo();
  const blob = repo.gitWith({ input: "1\n" }, "hash-object", "-w", "--stdin");
  const stage = (name: (index: number) => string) =>
    repo.gitWith(
      { input: Array.from({ length: 501 }, (_, index) => `100644 ${blob}\t${name(index)}\n`).join("") },
      "update-index",
      "--index-info",
    );
  stage((index) => `short/${index}`);
  const short = repo.commit("short names");
  const folder = Array(12).fill("가".repeat(80)).join("/");
  stage((index) => `${folder}/${index}`);
  repo.git("commit", "--quiet", "-m", "long names", "-m", "\u0001".repeat(60_000));
  const long = repo.git("rev-parse", "HEAD");

  const worker = await mount(repo.path);
  const { changes } = await readDetails(worker, short);
  expect(changes).toMatchObject({ fileCount: 501, added: 501, deleted: 0 });
  expect(changes?.files).toHaveLength(500);
  const details = await readDetails(worker, long);
  expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThan(1024 * 1024);
  expect(details.changes?.fileCount).toBe(501);
  expect(details.changes?.files.length).toBeGreaterThan(50);
  expect(details.body.endsWith("…")).toBe(true);
});

test("commit.details of a partial clone shows what is here and does not contact the remote", async () => {
  const origin = initRepo();
  origin.git("config", "uploadpack.allowFilter", "true");
  origin.write("file", "1\n");
  origin.git("add", ".");
  origin.commit("first");
  origin.write("file", "2\n");
  origin.git("add", ".");
  const second = origin.commit("second");
  const blobless = cloneRepo(origin, "--filter=blob:none", "--no-checkout");
  const treeless = cloneRepo(origin, "--filter=tree:0", "--no-checkout");
  const missing = () =>
    [blobless, treeless].map((clone) => clone.git("rev-list", "--objects", "--missing=print", "HEAD").match(/^\?/gm));
  const before = missing();

  const withNames = await readDetails(await mount(blobless.path), second);
  expect(withNames).toMatchObject({ subject: "second", changes: { fileCount: 1 } });
  expect(withNames.changes?.files).toEqual([{ path: "file", lines: "unknown" }]);
  const withoutNames = await readDetails(await mount(treeless.path), second);
  expect(withoutNames).toMatchObject({ subject: "second", changes: null });
  expect(missing()).toEqual(before);
});

test("graph.search finds messages, hashes and names of refs, part by part, at their place in the graph", async () => {
  const { repo } = tangledRepo();
  repo.git("commit", "--quiet", "--allow-empty", "-m", "Résumé a.c", "-m", "needle in the BODY");
  const worker = await mount(repo.path);
  const { commits, tips } = await readPage(worker);
  const rowOf = (subject: string) => commits.findIndex((commit) => commit.subject === subject);
  const search = async (query: string, options: Partial<{ skip: number; limit: number }> = {}) =>
    valueOf(
      await worker.request("graph.search", {
        ...{ workspaceId: "w0", query, skip: 0, limit: 5000 },
        ...options,
      }),
    );
  const rows = ({ matches }: SearchPart) => matches.map((match) => commits.findIndex(({ hash }) => hash === match));

  const topics = await search("TOPIC");
  expect(topics).toMatchObject({ scanned: commits.length, total: commits.length, done: true, tips });
  expect(rows(topics)).toEqual(["merge topic", "topic 2", "topic 1"].map(rowOf).sort((a, b) => a - b));

  expect(rows(await search("Needle in the body"))).toEqual([rowOf("Résumé a.c")]);
  expect(rows(await search("RÉSUMÉ"))).toEqual([rowOf("Résumé a.c")]);
  // The text as it is, not a pattern.
  expect(rows(await search("a.c"))).toEqual([rowOf("Résumé a.c")]);
  expect(rows(await search("a.*c"))).toEqual([]);
  expect(rows(await search("--all"))).toEqual([]);

  const root = commits[rowOf("root")].hash;
  expect(rows(await search(root.slice(0, 7).toUpperCase()))).toEqual([rowOf("root")]);
  expect(rows(await search(root.slice(1, 9)))).toEqual([]);
  repo.git("tag", "Release-1", root);
  repo.git("update-ref", "refs/remotes/team/origin/Release-2", root);
  repo.git("update-ref", "refs/remotes/origin/HEAD", root);
  expect(rows(await search("release-1"))).toEqual([rowOf("root")]);
  expect(rows(await search("origin/release"))).toEqual([rowOf("root")]);
  expect(rows(await search("origin/head"))).toEqual([]);

  const parts: SearchPart[] = [];
  while (!parts.at(-1)?.done) {
    const skip = parts.reduce((sum, { scanned }) => sum + scanned, 0);
    parts.push(await search("topic", { skip, limit: 4 }));
  }
  expect(parts.flatMap(({ matches }) => matches)).toEqual(topics.matches);
  expect(parts.map(({ total }) => total)).toEqual([commits.length, null, null]);

  const empty = await (
    await mount(initRepo().path)
  ).request("graph.search", {
    ...{ workspaceId: "w0", query: "x", skip: 0, limit: 5000 },
  });
  expect(valueOf(empty)).toMatchObject({ matches: [], scanned: 0, total: 0, done: true });
});

const fetchFrom = (worker: TestWorker, remote = "origin") =>
  worker.request("remote.fetch", { workspaceId: "w0", remote });

/** A bare remote, a clone of it, and another clone that pushes to it. */
function sharedRepo() {
  const seed = initRepo();
  seed.commit("first");
  seed.git("branch", "old");
  seed.git("tag", "same");
  seed.git("tag", "moved");
  const bare = cloneRepo(seed, "--bare");
  const repo = cloneRepo(bare);
  const other = cloneRepo(bare);
  return { bare, repo, other };
}

/** `extraRefspec` is one that would make `--prune` delete local tags. */
test.each([[null], ["+refs/tags/*:refs/tags/*"]])(
  "remote.fetch brings news, drops deleted branches, keeps local tags and compares them (%s)",
  async (extraRefspec) => {
    const { repo, other } = sharedRepo();
    if (extraRefspec) repo.git("config", "--add", "remote.origin.fetch", extraRefspec);
    repo.git("config", "fetch.pruneTags", "true");
    repo.git("tag", "mine");
    repo.git("tag", "-f", "-a", "-m", "note", "moved");
    const mine = repo.git("rev-parse", "refs/tags/moved");
    other.git("push", "--quiet", "origin", ":old");
    const theirs = other.commit("theirs");
    other.git("tag", "-a", "-m", "note", "new");
    other.git("push", "--quiet", "origin", "main", "refs/tags/new");

    const worker = await mount(repo.path);
    const before = await readState(worker);
    expect(before.remoteBranches.map(({ branch }) => branch)).toContain("old");
    const { tags, truncated } = valueOf(valueOf(await fetchFrom(worker)).remoteTags);
    const after = await readState(worker);
    expect(after.head).toEqual(before.head);
    expect(after.remoteBranches).toEqual([
      { remote: "origin", branch: "main", commit: theirs, at: expect.any(Number) },
    ]);
    expect(after.tags.map(({ name }) => name).sort()).toEqual(["mine", "moved", "new", "same"]);
    expect(repo.git("rev-parse", "refs/tags/moved")).toBe(mine);

    expect(truncated).toBe(false);
    const remoteIds = new Map(tags.map(({ name, objectId }) => [name, objectId]));
    const compared = after.tags.map(({ name, objectId }) => [
      name,
      remoteIds.get(name),
      objectId === remoteIds.get(name),
    ]);
    expect(compared).toEqual(
      expect.arrayContaining([
        ["same", expect.any(String), true],
        ["new", other.git("rev-parse", "refs/tags/new"), true],
        ["moved", expect.any(String), false],
        ["mine", undefined, false],
      ]),
    );
  },
);

test("remote.fetch reads the tags of a remote whose only refspec is for tags", async () => {
  const { repo, other } = sharedRepo();
  repo.git("config", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
  repo.git("config", "fetch.prune", "true");
  repo.git("tag", "mine");
  other.git("tag", "new");
  other.git("push", "--quiet", "origin", "refs/tags/new");
  const worker = await mount(repo.path);
  valueOf(await fetchFrom(worker));
  expect((await readState(worker)).tags.map(({ name }) => name).sort()).toEqual(["mine", "moved", "new", "same"]);
});

test("remote.fetch of one remote does not depend on another that fails", async () => {
  const { repo, other } = sharedRepo();
  repo.git("remote", "add", "mirror", newPath("gone"));
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "main");
  const worker = await mount(repo.path);
  expect(await fetchFrom(worker, "mirror")).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: expect.stringContaining("does not appear to be a git repository") },
  });
  expect(await fetchFrom(worker, "nowhere")).toMatchObject({ ok: false, error: { code: "git_failed" } });
  valueOf(await fetchFrom(worker));
  expect((await readState(worker)).remoteBranches).toContainEqual({
    remote: "origin",
    branch: "main",
    commit: theirs,
    at: expect.any(Number),
  });
});

test("remote.fetch that cannot read the tags afterwards says so, and the news are there", async () => {
  const { repo, other } = sharedRepo();
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "main");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fakeGit(`[ "$3" = ls-remote ] || exec ${git} "$@"
echo "fatal: the remote hung up" >&2; exit 128`);
  const worker = await mount(repo.path);
  expect(valueOf(await fetchFrom(worker)).remoteTags).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: "fatal: the remote hung up" },
  });
  expect(worker.logs.join()).toContain("git ls-remote exited with 128");
  expect((await readState(worker)).remoteBranches).toContainEqual({
    remote: "origin",
    branch: "main",
    commit: theirs,
    at: expect.any(Number),
  });
});

test("remote.fetch does not take another refused ref for a tag that differs", async () => {
  const { repo, other } = sharedRepo();
  repo.git("tag", "-f", "-a", "-m", "note", "moved");
  // Without the `+`, Git refuses the rewritten branch.
  repo.git("config", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*");
  other.git("commit", "--quiet", "--amend", "--allow-empty", "-m", "rewritten");
  other.git("push", "--quiet", "--force", "origin", "main");
  expect(await fetchFrom(await mount(repo.path))).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: expect.stringContaining("non-fast-forward") },
  });
});

test("two fetches of one repository do not overlap, also from two worktrees, and no window asks for a login", async () => {
  const { repo } = sharedRepo();
  const worktree = newPath();
  repo.git("worktree", "add", "--quiet", "--detach", worktree);
  const log = newPath("log");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fakeGit(`[ "$3" = fetch ] || exec ${git} "$@"
echo "start $GIT_TERMINAL_PROMPT <$GIT_ASKPASS> $SSH_ASKPASS_REQUIRE" >> ${log}; sleep 0.3; echo end >> ${log}`);
  vi.stubEnv("GIT_ASKPASS", "/usr/bin/a-window");
  const worker = await mount(repo.path, worktree);
  const both = await Promise.all(
    ["w0", "w1"].map((workspaceId) => worker.request("remote.fetch", { workspaceId, remote: "origin" })),
  );
  both.forEach(valueOf);
  const start = "start 0 <> never";
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([start, "end", start, "end"]);
});

test("an empty message moves no field of the commits around it", async () => {
  const repo = initRepo();
  const first = repo.commit("first");
  repo.git("commit", "--quiet", "--allow-empty", "--allow-empty-message", "-m", "");
  const empty = repo.git("rev-parse", "HEAD");
  const last = repo.commit("last");
  const worker = await mount(repo.path);
  expect(await readDetails(worker, empty)).toMatchObject({
    ...{ hash: empty, parents: [first], subject: "", body: "" },
    changes: { files: [], fileCount: 0, added: 0, deleted: 0 },
  });
  expect((await readPage(worker)).commits.map(({ hash, subject }) => [hash, subject])).toEqual([
    [last, "last"],
    [empty, ""],
    [first, "first"],
  ]);
  const found = await worker.request("graph.search", {
    ...{ workspaceId: "w0", query: "first", skip: 0, limit: 5000 },
  });
  expect(valueOf(found).matches).toEqual([first]);
});

test("commit.details reads a message in another encoding and file names that are not UTF-8", async () => {
  const repo = initRepo();
  const blob = repo.gitWith({ input: "1\n" }, "hash-object", "-w", "--stdin");
  const gitWithBytes = (input: string, ...argv: string[]) =>
    execFileSync("git", ["-C", repo.path, ...argv], { input: Buffer.from(input, "latin1") });
  // Only through the index: macOS does not take such names in a folder.
  gitWithBytes(`100644 ${blob}\tcaf\xe9\x00100644 ${blob}\tplain\x00`, "update-index", "-z", "--index-info");
  gitWithBytes("Caf\xe9\n\nD\xe9j\xe0 vu", "-c", "i18n.commitEncoding=ISO-8859-1", "commit", "--quiet", "-F", "-");
  const details = await readDetails(await mount(repo.path), repo.git("rev-parse", "HEAD"));
  expect(details).toMatchObject({ subject: "Café", body: "Déjà vu" });
  expect(details.changes).toEqual({
    files: [
      { path: "caf\ufffd", lines: { added: 1, deleted: 0 } },
      { path: "plain", lines: { added: 1, deleted: 0 } },
    ],
    ...{ fileCount: 2, added: 2, deleted: 0 },
  });
});

test.each([[null], ["all"]])("commit.details lists a submodule that moved, with ignore = %s", async (ignore) => {
  const library = initRepo();
  const before = library.commit("before");
  const after = library.commit("after");
  const repo = initRepo();
  const settings = `[submodule "lib"]\n\tpath = lib\n\turl = ${library.path}\n${ignore ? `\tignore = ${ignore}\n` : ""}`;
  repo.write(".gitmodules", settings);
  repo.git("add", ".gitmodules");
  repo.git("update-index", "--add", "--cacheinfo", `160000,${before},lib`);
  repo.commit("a submodule");
  repo.git("update-index", "--cacheinfo", `160000,${after},lib`);
  const moved = repo.commit("move the submodule");
  const { changes } = await readDetails(await mount(repo.path), moved);
  expect(changes?.files).toEqual([{ path: "lib", lines: { added: 1, deleted: 1 } }]);
});

test("remote.fetch keeps local tags when the remote has no refspec, as in a bare clone", async () => {
  const { repo } = sharedRepo();
  repo.git("config", "--unset-all", "remote.origin.fetch");
  repo.git("tag", "mine");
  const worker = await mount(repo.path);
  valueOf(await fetchFrom(worker));
  expect((await readState(worker)).tags.map(({ name }) => name).sort()).toEqual(["mine", "moved", "same"]);
});

test("remote.fetch keeps tags that are only here or differ in a mirror clone", async () => {
  const { bare, other } = sharedRepo();
  const mirror = cloneRepo(bare, "--mirror");
  mirror.git("tag", "mine");
  mirror.git("tag", "-f", "-a", "-m", "note", "moved");
  const mine = mirror.git("rev-parse", "refs/tags/moved");
  const path = newPath();
  mirror.git("worktree", "add", "--quiet", "--detach", path);
  const theirs = other.commit("theirs");
  other.git("tag", "new");
  other.git("push", "--quiet", "origin", "main", "refs/tags/new");

  const worker = await mount(path);
  valueOf(await fetchFrom(worker));
  const { branches, tags } = await readState(worker);
  expect(branches.find(({ name }) => name === "main")?.commit).toBe(theirs);
  expect(tags.map(({ name }) => name).sort()).toEqual(["mine", "moved", "new", "same"]);
  expect(mirror.git("rev-parse", "refs/tags/moved")).toBe(mine);
});

test("remote.fetch keeps a local branch that a refspec of a bare repository covers", async () => {
  const { bare } = sharedRepo();
  const mirror = cloneRepo(bare, "--bare");
  mirror.git("config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  const path = newPath();
  mirror.git("worktree", "add", "--quiet", "-b", "mine", path);
  const worker = await mount(path);
  valueOf(await fetchFrom(worker));
  expect((await readState(worker)).branches.map(({ name }) => name)).toContain("mine");
});

test.each([
  ["everything", "+refs/*:refs/*"],
  ["all branches", "+refs/heads/*:refs/heads/*"],
])("remote.fetch into local branches (%s) keeps their own commits and brings the rest", async (_, refspec) => {
  const { bare, other } = sharedRepo();
  const mirror = cloneRepo(bare, "--bare");
  mirror.git("config", "remote.origin.fetch", refspec);
  // With this, Git takes every update for a fast-forward unless it is told to look.
  mirror.git("config", "fetch.showForcedUpdates", "false");
  const path = newPath();
  // Git refuses a fetch into a branch that is checked out.
  mirror.git("worktree", "add", "--quiet", path, "old");
  const first = bare.git("rev-parse", "main");
  const [ours, ahead] = [openTestRepo(path).commit("ours"), openTestRepo(path).commit("ahead")];
  mirror.git("update-ref", "refs/heads/split", ours);
  mirror.git("update-ref", "refs/heads/ahead", ahead);
  mirror.git("tag", "-f", "-a", "-m", "note", "moved", first);
  const tag = mirror.git("rev-parse", "refs/tags/moved");
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "main", "main:split", "main:old", `${first}:refs/heads/ahead`);
  const place = mirror.git("rev-parse", "old");

  const worker = await mount(path);
  // The second one has nothing new, and Git still refuses the same branches.
  for (let count = 0; count < 2; count++) valueOf(await fetchFrom(worker));
  const at = (...refs: string[]) => mirror.git("rev-parse", ...refs).split("\n");
  expect(at("split", "ahead", "old", "refs/tags/moved")).toEqual([ours, ahead, place, tag]);
  expect(at("main")).toEqual([theirs]);
});

test.each([["+refs/heads/main:refs/heads/copy"], ["+main:copy"]])(
  "remote.fetch follows the other refspecs also when one is for a local branch (%s)",
  async (refspec) => {
    const { repo, other } = sharedRepo();
    repo.git("config", "--add", "remote.origin.fetch", refspec);
    const ours = repo.git("commit-tree", "-m", "ours", "HEAD^{tree}");
    repo.git("update-ref", "refs/heads/copy", ours);
    const theirs = other.commit("theirs");
    other.git("tag", "new");
    other.git("push", "--quiet", "origin", "main", "refs/tags/new");
    const worker = await mount(repo.path);
    valueOf(await fetchFrom(worker));
    expect(repo.git("rev-parse", "refs/heads/copy", "refs/remotes/origin/main", "refs/tags/new")).toBe(
      [ours, theirs, theirs].join("\n"),
    );
    // Only what the user has here is kept without a word: another refused ref is a failure.
    repo.git("config", "--replace-all", "remote.origin.fetch", "refs/heads/main:refs/remotes/origin/main", "remotes");
    repo.git("update-ref", "refs/remotes/origin/main", ours);
    expect(await fetchFrom(worker)).toMatchObject({ ok: false, error: { code: "git_failed" } });
  },
);

test("remote.fetch brings the remote branches also next to a refspec for everything", async () => {
  const { repo, other } = sharedRepo();
  repo.git("checkout", "--quiet", "--detach");
  repo.git("config", "--add", "remote.origin.fetch", "+refs/*:refs/*");
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "main");
  valueOf(await fetchFrom(await mount(repo.path)));
  expect(repo.git("rev-parse", "refs/remotes/origin/main", "refs/heads/main")).toBe(`${theirs}\n${theirs}`);
});

test.each([
  ["a checked-out branch", "refs/heads/main:refs/heads/main"],
  ["a checked-out branch by its short name", "main:main"],
  ["notes", "+refs/notes/*:refs/notes/*"],
])("remote.fetch drops remote branches that are gone, also next to a refspec for %s", async (_, refspec) => {
  const { repo, other } = sharedRepo();
  other.git("push", "--quiet", "origin", "main:gone");
  repo.git("config", "--add", "remote.origin.fetch", refspec);
  const worker = await mount(repo.path);
  valueOf(await fetchFrom(worker));
  repo.git("update-ref", "refs/notes/ours", "HEAD");
  const place = repo.git("rev-parse", "HEAD");
  const theirs = other.commit("theirs");
  other.git("tag", "new");
  other.git("push", "--quiet", "origin", ":gone");
  other.git("push", "--quiet", "origin", "main", "main:gone/deeper", "refs/tags/new");
  valueOf(await fetchFrom(worker));
  const refs = ["refs/remotes/origin/gone/deeper", "refs/tags/new", "refs/notes/ours", "HEAD"];
  expect(repo.git("rev-parse", ...refs)).toBe([theirs, theirs, place, place].join("\n"));
});

test.each(["rebase", "bisect"])(
  "remote.fetch into local branches leaves out one that is in a %s",
  async (operation) => {
    const { bare, other } = sharedRepo();
    const mirror = cloneRepo(bare, "--bare");
    mirror.git("config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
    const path = newPath();
    mirror.git("worktree", "add", "--quiet", path, "old");
    const worktree = openTestRepo(path);
    if (operation === "rebase") {
      worktree.commit("ours");
      worktree.git("-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "--quiet", "-i", "HEAD~1");
    } else {
      worktree.git("bisect", "start");
      worktree.git("checkout", "--quiet", "--detach");
    }
    const place = mirror.git("rev-parse", "old");
    const theirs = other.commit("theirs");
    other.git("push", "--quiet", "origin", "main", "main:old");
    valueOf(await fetchFrom(await mount(path)));
    expect(mirror.git("rev-parse", "main", "old")).toBe(`${theirs}\n${place}`);
  },
);

test("commit.details refuses a hash that is not a commit", async () => {
  const repo = initRepo();
  repo.write("file", "text");
  repo.git("add", ".");
  repo.commit("first");
  const hash = repo.git("rev-parse", "HEAD:file");
  const result = await (await mount(repo.path)).request("commit.details", { workspaceId: "w0", hash });
  expect(result).toMatchObject({ ok: false, error: { code: "git_failed" } });
});

/** Git itself leaves the password out of a URL that it can take apart, but not out of the second one. */
test.each([["s3cret"], ["s3/cret"]])("remote.fetch shows and logs no password of a remote (%s)", async (password) => {
  const { repo } = sharedRepo();
  repo.git("config", "http.proxy", "");
  repo.git("config", "remote.origin.url", `http://ada:${password}@127.0.0.1:1/app.git`);
  const worker = await mount(repo.path);
  const result = await fetchFrom(worker);
  expect(result).toMatchObject({ ok: false, error: { detail: expect.stringContaining("127.0.0.1:1/app.git") } });
  expect(JSON.stringify([result, worker.logs])).not.toContain("cret");
});
