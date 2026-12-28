import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, test, vi } from "vitest";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import type { Result } from "../protocol";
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

test("answers app.ping", async () => {
  const worker = await mountWorker(main);
  expect(await worker.request("app.ping")).toEqual({ ok: true });
});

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
  const worker = await mount(folder, newPath("gone"), "", bare, { path: "/srv/app", hostId: "ssh:1" });
  const code = async (workspaceId: string) => {
    const result = await worker.request("repo.open", { workspaceId });
    return result.ok ? "ok" : result.error.code;
  };
  expect(await code("w0")).toBe("not_a_repo");
  expect(await code("w1")).toBe("not_a_repo");
  expect(await code("w2")).toBe("not_a_repo");
  expect(await code("w3")).toBe("not_a_repo");
  expect(await code("w4")).toBe("host_unsupported");
  expect(await code("unknown")).toBe("not_a_repo");
  expect(worker.logs.at(-1)).toContain("unknown");
});

test("repo.open names the required and the found version of an old Git", async () => {
  const { path } = initRepo();
  fakeGit('echo "git version 2.35.9 (Apple Git-1)"');
  const result = await (await mount(path)).request("repo.open", { workspaceId: "w0" });
  expect(result).toMatchObject({ ok: false, error: { code: "git_missing" } });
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
  repo.git("tag", "-a", "-m", "note", "annotated", first);
  repo.git("tag", "-a", "-m", "note", "nested", "annotated");
  repo.git("tag", "tree", "HEAD^{tree}");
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
        upstream: { ...upstream, branch: "main", ref: "refs/remotes/team/origin/main", ahead: 3, behind: 1 },
      },
      {
        name: "old",
        commit: first,
        upstream: { ...upstream, branch: "old", ref: "refs/remotes/team/origin/old", gone: true },
      },
      { name: "alone", commit: first },
      { name: "gone", commit: first },
    ]),
  );
  expect(state.remoteBranches).toHaveLength(2);
  expect(state.remoteBranches).toEqual(
    expect.arrayContaining([
      { remote: "team/origin", branch: "main", commit: theirs },
      { remote: "team/origin", branch: "feature/x", commit: first },
    ]),
  );
  const tagId = (name: string) => repo.git("rev-parse", `refs/tags/${name}`);
  expect(state.tags).toHaveLength(4);
  expect(state.tags).toEqual(
    expect.arrayContaining([
      { name: "light", objectId: first, commit: first },
      { name: "annotated", objectId: tagId("annotated"), commit: first },
      { name: "nested", objectId: tagId("nested"), commit: first },
      { name: "tree", objectId: tagId("tree"), commit: null },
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
