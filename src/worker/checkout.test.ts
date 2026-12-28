import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, onTestFinished, test, vi } from "vitest";
import { fakeOrca, fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import type { SwitchTarget, Upstream } from "../protocol";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { openRepo } from "./git/repo";
import { switchTo } from "./git/switch";
import { updateBranch } from "./git/update";
import * as main from "./main";

// Switching, updating and opening worktrees, with real repositories, bare remotes and hooks.

const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
/** Runs `script` before Git, which knows the name of the command as `$3`. */
const beforeGit = (script: string) => fakeProgram("git", `${script}\nexec ${realGit} "$@"`);

/** Runs `script` after a Git command, which it does not change the end of. It knows Git as `$git`. */
const afterGit = (command: string, script: string) =>
  beforeGit(`[ "$3" = ${command} ] && { ${realGit} "$@"; code=$?; git="${realGit} -C $2"; ${script}; exit $code; }`);

type Row = { id: string; path: string; hostId: string | null };

/** The first row is the workspace of the panel. `opened` collects what Orca was told to show. */
async function mountRows(rows: Row[], opened: unknown[] = [], truncated = false): Promise<TestWorker> {
  const workspaces = rows.map((row) => ({ kind: "worktree", name: row.id, branch: null, ...row }));
  const results = {
    "workspace.list": { workspaces, truncated },
    "workspace.open": (input: unknown) => {
      opened.push(input);
      return { opened: true };
    },
  };
  return mountWorker(main, { host: mockHost({ results }) });
}
const mount = (repo: TestRepo, hostId = "local") => mountRows([{ id: "w0", path: repo.path, hostId }]);

/**
 * A clone of a bare remote, on `main`. `topic` changes `file` and adds `added`; it is on the remote too, and `theirs` is
 * only there. `keep` is the same everywhere.
 */
function workspace() {
  const seed = initRepo();
  const save = (name: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) seed.write(file, content);
    seed.git("add", ".");
    seed.git("commit", "--quiet", "-m", name);
    return seed.git("rev-parse", "HEAD");
  };
  const first = save("first", { file: "one\n", keep: "same\n" });
  seed.git("branch", "theirs");
  seed.git("switch", "--quiet", "-c", "topic");
  const topic = save("topic", { file: "topic\n", added: "new\n" });
  seed.git("switch", "--quiet", "theirs");
  const theirs = save("theirs", { other: "theirs\n" });
  seed.git("switch", "--quiet", "main");
  const bare = cloneRepo(seed, "--bare");
  const repo = cloneRepo(bare);
  repo.git("branch", "--quiet", "--track", "topic", "origin/topic");
  return { repo, bare, other: cloneRepo(bare), first, topic, theirs };
}

const read = (repo: TestRepo, file: string) => readFileSync(join(repo.path, file), "utf8");

/** All that a switch or an update that fails must leave alone: HEAD, local refs, the settings, the index, every file. */
const everythingOf = (repo: TestRepo) => ({
  head: read(repo, ".git/HEAD"),
  refs: repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"),
  config: read(repo, ".git/config"),
  index: repo.git("ls-files", "--stage"),
  status: repo.git("status", "--porcelain=v2", "--ignored"),
  stash: repo.git("stash", "list"),
  files: readdirSync(repo.path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !`${entry.parentPath}/`.includes("/.git/"))
    .map((entry) => [entry.name, readFileSync(join(entry.parentPath, entry.name), "utf8")]),
});

const headOf = (repo: TestRepo) => read(repo, ".git/HEAD").trim();
const upstreamOf = (repo: TestRepo, name: string) =>
  repo.git("for-each-ref", "--format=%(upstream)", `refs/heads/${name}`);

const goTo = (worker: TestWorker, target: SwitchTarget, workspaceId = "w0") =>
  worker.request("head.switch", { workspaceId, target });
const update = (
  worker: TestWorker,
  name: string,
  objectId: string,
  upstream: Pick<Upstream, "remote" | "branch"> = { remote: "origin", branch: name },
) => worker.request("branch.update", { workspaceId: "w0", name, objectId, upstream });

const switched = { ok: true, value: { kind: "switched" } };
const updated = { ok: true, value: { kind: "updated" } };
const upToDate = { ok: true, value: { kind: "upToDate" } };
const moved = { ok: true, value: { kind: "moved" } };
const failure = (code: string, message = "") => ({
  ok: false,
  error: { code, message: expect.stringContaining(message) },
});

function hook(repo: TestRepo, name: string, script: string): void {
  const path = join(repo.path, ".git", "hooks", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

/** Puts a commit with these files on a branch of the remote. */
function pushFrom(other: TestRepo, branch: string, files: Record<string, string>): string {
  other.git("switch", "--quiet", branch);
  for (const [file, content] of Object.entries(files)) other.write(file, content);
  other.git("add", ".");
  other.git("commit", "--quiet", "-m", "from another clone");
  other.git("push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
  return other.git("rev-parse", "HEAD");
}

test("rejects invalid input", async () => {
  const worker = await mountWorker(main);
  const id = "a".repeat(40);
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["head.switch", {}],
    ["head.switch", { target: { kind: "branch", name: "x" } }],
    ["head.switch", { target: { kind: "commit", commit: "HEAD" } }],
    ["head.switch", { target: { kind: "newBranch", name: "", commit: id } }],
    ["head.switch", { target: { kind: "remoteBranch", branch: "x", commit: id } }],
    ["head.switch", { target: { kind: "force", name: "x", objectId: id } }],
    ["branch.update", { name: "x", objectId: id }],
    ["branch.update", { name: "x", objectId: id, upstream: { remote: "origin" } }],
    ["worktree.open", { path: "code" }],
    ["worktree.open", {}],
  ];
  for (const [name, input] of wrong) {
    const request = worker.request(name, { workspaceId: "w0", ...input } as never);
    await expect(request, JSON.stringify([name, input])).rejects.toMatchObject({ code: "invalid_params" });
  }
});

test("switches to a branch and takes along the changes that are not in the way", async () => {
  const { repo, topic } = workspace();
  repo.write("keep", "changed\n");
  repo.write("untracked", "mine\n");
  const worker = await mount(repo);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/topic");
  expect(["file", "keep", "untracked"].map((file) => read(repo, file))).toEqual(["topic\n", "changed\n", "mine\n"]);
});

test.each([
  ["a changed file", (repo: TestRepo) => repo.write("file", "mine\n"), ["file"]],
  ["an untracked file", (repo: TestRepo) => repo.write("added", "mine\n"), ["added"]],
  [
    "an ignored file",
    (repo: TestRepo) => {
      repo.write(".git/info/exclude", "added\n");
      repo.write("added", "secret\n");
    },
    ["added"],
  ],
  [
    "a staged and an untracked file",
    (repo: TestRepo) => {
      repo.write("file", "mine\n");
      repo.git("add", "file");
      repo.write("added", "mine\n");
      repo.write("free", "mine\n");
    },
    ["file", "added"],
  ],
])("%s in the way stops the switch and the update, names it, and nothing changes", async (_name, change, files) => {
  const { repo, bare, topic, first } = workspace();
  change(repo);
  for (const [key, value] of [
    ["merge.autoStash", "true"],
    ["rebase.autoStash", "true"],
    ["pull.rebase", "true"],
  ]) {
    repo.git("config", key, value);
  }
  bare.git("update-ref", "refs/heads/main", topic);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  for (const target of [
    { kind: "branch", name: "topic", objectId: topic },
    { kind: "commit", commit: topic },
    { kind: "newBranch", name: "new", commit: topic },
  ] satisfies SwitchTarget[]) {
    const result = await goTo(worker, target);
    expect(result).toMatchObject(failure("dirty_conflict"));
    expect(result).toMatchObject({ error: { files } });
    expect(everythingOf(repo)).toEqual(before);
  }
  expect(await update(worker, "main", first)).toMatchObject({ error: { code: "dirty_conflict", files } });
  expect(everythingOf(repo)).toEqual(before);
});

test("a remote branch gets a local one that follows it, whatever the settings say", async () => {
  const { repo, theirs } = workspace();
  for (const [key, value] of [
    ["branch.autoSetupMerge", "false"],
    ["checkout.guess", "false"],
    ["checkout.defaultRemote", "nowhere"],
  ]) {
    repo.git("config", key, value);
  }
  // New versions of Git do not add a remote with such a name, but a repository can still have one.
  repo.git("config", "remote.origin/x.url", "/nowhere");
  repo.git("config", "remote.origin/x.fetch", "+refs/heads/*:refs/remotes/origin/x/*");
  const worker = await mount(repo);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await goTo(worker, { ...target, commit: "a".repeat(40) })).toEqual(moved);
  expect(await goTo(worker, target)).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/theirs");
  expect(upstreamOf(repo, "theirs")).toBe("refs/remotes/origin/theirs");
  expect(read(repo, "other")).toBe("theirs\n");
});

test("a remote whose name has a slash gives the branch its name without that", async () => {
  const { repo, bare, theirs } = workspace();
  repo.git("remote", "add", "team/fork", `file://${bare.path}`);
  repo.git("fetch", "--quiet", "team/fork");
  const target = { kind: "remoteBranch", remote: "team/fork", branch: "theirs", commit: theirs } as const;
  expect(await goTo(await mount(repo), target)).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/theirs");
  expect(upstreamOf(repo, "theirs")).toBe("refs/remotes/team/fork/theirs");
});

test("a local branch of the name is used as it is, and the answer says when it is somewhere else", async () => {
  const { repo, topic, theirs, first } = workspace();
  repo.git("branch", "theirs", first);
  const before = repo.git("for-each-ref", "refs/heads");
  const worker = await mount(repo);
  const differs = { ok: true, value: { kind: "switched", differs: true } };
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await goTo(worker, target)).toEqual(differs);
  // Also when it is checked out already.
  expect(await goTo(worker, target)).toEqual(differs);
  expect(await goTo(worker, { ...target, branch: "topic", commit: topic })).toEqual(switched);
  expect(repo.git("for-each-ref", "refs/heads")).toBe(before);
  expect(upstreamOf(repo, "theirs")).toBe("");
});

test("a new branch that cannot be linked is a success with a warning", async () => {
  const { repo, bare, theirs } = workspace();
  // Two remotes that keep their branches in the same place.
  repo.git("remote", "add", "two", bare.path);
  repo.git("config", "remote.two.fetch", "+refs/heads/*:refs/remotes/origin/*");
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await goTo(await mount(repo), target)).toMatchObject({
    ok: true,
    value: { kind: "switched", warning: { message: expect.stringContaining("could not make origin/theirs") } },
  });
  expect(headOf(repo)).toBe("ref: refs/heads/theirs");
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("a tag and a commit are checked out without a branch, also a tag with a message", async () => {
  const { repo, topic, first } = workspace();
  repo.git("tag", "-m", "note", "noted", topic);
  // The names of other things.
  repo.git("branch", "noted", first);
  const worker = await mount(repo);
  const objectId = repo.git("rev-parse", "refs/tags/noted");
  expect(await goTo(worker, { kind: "tag", name: "noted", objectId: topic })).toEqual(moved);
  expect(await goTo(worker, { kind: "tag", name: "noted", objectId })).toEqual(switched);
  expect(headOf(repo)).toBe(topic);
  expect(await goTo(worker, { kind: "commit", commit: first })).toEqual(switched);
  expect(headOf(repo)).toBe(first);
  expect(read(repo, "file")).toBe("one\n");
});

test("a new branch is made and switched to, without an upstream, or refused by its name", async () => {
  const { repo, topic, theirs } = workspace();
  repo.git("config", "branch.autoSetupMerge", "always");
  const worker = await mount(repo);
  expect(await goTo(worker, { kind: "newBranch", name: "topic", commit: theirs })).toMatchObject(failure("ref_exists"));
  expect(await goTo(worker, { kind: "newBranch", name: "-x", commit: theirs })).toMatchObject(failure("invalid_name"));
  expect(headOf(repo)).toBe("ref: refs/heads/main");
  expect(await goTo(worker, { kind: "newBranch", name: "new", commit: theirs })).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/new");
  expect(repo.git("rev-parse", "HEAD", "topic")).toBe(`${theirs}\n${topic}`);
  expect(upstreamOf(repo, "new")).toBe("");
});

test("names that Git could read as something else are the branches that they name", async () => {
  const { repo, topic, first } = workspace();
  repo.git("tag", "both", first);
  const worker = await mount(repo);
  for (const name of ["both", first, "-f", "refs/heads/main"]) {
    repo.git("update-ref", `refs/heads/${name}`, topic);
    expect(await goTo(worker, { kind: "branch", name, objectId: topic }), name).toEqual(switched);
    expect(headOf(repo)).toBe(`ref: refs/heads/${name}`);
    expect(read(repo, "file")).toBe("topic\n");
    repo.git("switch", "--quiet", "main");
  }
  repo.git("update-ref", "refs/heads/-", topic);
  expect(await goTo(worker, { kind: "branch", name: "-", objectId: topic })).toMatchObject(failure("invalid_name"));
  expect(headOf(repo)).toBe("ref: refs/heads/main");
});

test("a branch that moved since the user saw it is neither switched to nor updated", async () => {
  const { repo, topic, first } = workspace();
  const before = everythingOf(repo);
  const worker = await mount(repo);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: first })).toEqual(moved);
  expect(await goTo(worker, { kind: "branch", name: "gone", objectId: first })).toEqual(moved);
  expect(await update(worker, "topic", first)).toEqual(moved);
  // It follows something else than the menu said.
  expect(await update(worker, "topic", topic, { remote: "origin", branch: "main" })).toEqual(moved);
  expect(await update(worker, "topic", topic, { remote: "fork", branch: "topic" })).toEqual(moved);
  repo.git("branch", "--unset-upstream", "topic");
  expect(await update(worker, "topic", topic)).toEqual(moved);
  expect({ ...everythingOf(repo), config: "" }).toEqual({ ...before, config: "" });
});

test("a branch of another worktree is not switched to or updated, also during a rebase there", async () => {
  const { repo, topic, first, theirs } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", path, "topic");
  const linked = openTestRepo(path);
  const worker = await mount(repo);
  const elsewhere = { ok: true, value: { kind: "elsewhere", path } };
  const both = async () => {
    expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(elsewhere);
    const target = { kind: "remoteBranch", remote: "origin", branch: "topic", commit: topic } as const;
    expect(await goTo(worker, target)).toEqual(elsewhere);
    expect(await update(worker, "topic", topic)).toEqual(elsewhere);
  };
  await both();
  expect(() => linked.git("rebase", "--quiet", "--exec", "false", first)).toThrow();
  expect(linked.git("branch", "--show-current")).toBe("");
  await both();
  expect(repo.git("rev-parse", "topic", "HEAD")).toBe(`${topic}\n${first}`);
  expect(theirs).not.toBe(topic);
});

test("a merge or a rebase that is not finished is named, and nothing changes", async () => {
  const { repo, topic, first } = workspace();
  repo.write("file", "ours\n");
  repo.git("commit", "--quiet", "-am", "ours");
  const ours = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  for (const command of ["merge", "rebase"]) {
    expect(() => repo.git(command, "topic")).toThrow();
    const before = everythingOf(repo);
    const result = await goTo(worker, { kind: "commit", commit: first });
    expect(result).toMatchObject(failure("git_failed", "is not finished in this worktree"));
    expect(result).toMatchObject({ error: { detail: expect.stringContaining("cannot switch branch while") } });
    expect(everythingOf(repo)).toEqual(before);
    if (command === "rebase") {
      expect(await update(worker, "main", ours)).toMatchObject(failure("ref_checked_out", "is not finished"));
    }
    repo.git(command, "--abort");
  }
  expect(topic).not.toBe(first);
});

test.each(["index.lock", "HEAD.lock", "refs/heads/main.lock"])(
  "a locked repository (%s) is reported before any file changes, and the lock stays",
  async (lock) => {
    const { repo, bare, topic, first } = workspace();
    bare.git("update-ref", "refs/heads/main", topic);
    const before = everythingOf(repo);
    repo.write(`.git/${lock}`, "");
    const worker = await mount(repo);
    const locked = failure("repo_locked");
    expect(await update(worker, "main", first)).toMatchObject(locked);
    // The branch that HEAD leaves does not change, so its lock does not matter.
    if (lock !== "refs/heads/main.lock") {
      expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toMatchObject(locked);
      expect(await goTo(worker, { kind: "newBranch", name: "new", commit: topic })).toMatchObject(locked);
    }
    expect(existsSync(join(repo.path, ".git", lock))).toBe(true);
    rmSync(join(repo.path, ".git", lock));
    expect(everythingOf(repo)).toEqual(before);
  },
);

test("a hook that fails after the switch does not make it a failure", async () => {
  const { repo, topic, theirs } = workspace();
  hook(repo, "post-checkout", "echo no-tools >&2; exit 3");
  const worker = await mount(repo);
  const warned = {
    ok: true,
    value: {
      kind: "switched",
      warning: { message: expect.stringContaining("hook"), detail: expect.stringContaining("no-tools") },
    },
  };
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toMatchObject(warned);
  expect(headOf(repo)).toBe("ref: refs/heads/topic");
  expect(await goTo(worker, { kind: "commit", commit: theirs })).toMatchObject(warned);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await goTo(worker, target)).toMatchObject(warned);
  expect(upstreamOf(repo, "theirs")).toBe("refs/remotes/origin/theirs");
  // As if a signal had ended it.
  hook(repo, "post-checkout", "exit 143");
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toMatchObject({
    value: { kind: "switched", warning: {} },
  });
});

test("a switch that was cut off has an unknown result", async () => {
  const { repo, topic } = workspace();
  const worker = await mount(repo);
  beforeGit('[ "$3" = switch ] && kill -9 $$');
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toMatchObject({
    error: { unsettled: true },
  });
});

test("no time limit stops a switch, and the next action waits for it", async () => {
  const { repo, topic, first } = workspace();
  const limits: [string, number][] = [];
  let finish: () => void = () => undefined;
  const slow: Runner = {
    async run(argv, options) {
      const name = argv.find((each) => ["switch", "merge", "update-ref"].includes(each));
      if (name) limits.push([name, options.timeoutMs]);
      if (name === "switch") await new Promise<void>((resolve) => (finish = resolve));
      return localRunner.run(argv, options);
    },
  };
  const target = await openRepo(slow, "slow", repo.path);
  const answer = switchTo(
    target,
    { kind: "branch", name: "topic", objectId: topic },
    { deadline: performance.now() + 5_800 },
  );
  await expect(answer).rejects.toMatchObject({ error: { code: "timeout", unsettled: true } });
  expect(headOf(repo)).toBe("ref: refs/heads/main");
  const next = switchTo(target, { kind: "commit", commit: first }, { deadline: performance.now() + 60_000 });
  finish();
  await expect.poll(() => headOf(repo)).toBe("ref: refs/heads/topic");
  await expect.poll(() => limits.filter(([name]) => name === "switch")).toHaveLength(2);
  finish();
  expect(await next).toEqual({ kind: "switched" });
  expect(limits.filter(([name]) => name === "switch")).toEqual(Array(2).fill(["switch", Infinity]));
}, 20_000);

test("a branch that is not checked out is updated without touching HEAD or a file", async () => {
  const { repo, other, first, topic } = workspace();
  repo.write("file", "mine\n");
  repo.write("untracked", "mine\n");
  for (const [key, value] of [
    ["fetch.prune", "true"],
    ["fetch.showForcedUpdates", "false"],
    ["remote.origin.tagOpt", "--tags"],
  ]) {
    repo.git("config", key, value);
  }
  const before = everythingOf(repo);
  other.git("tag", "theirs-only");
  other.git("push", "--quiet", "origin", "theirs-only");
  const next = pushFrom(other, "topic", { file: "later\n" });
  const worker = await mount(repo);
  expect(await update(worker, "topic", topic)).toEqual(updated);
  expect(await update(worker, "topic", next)).toEqual(upToDate);
  expect(repo.git("rev-parse", "topic", "origin/topic", "main")).toBe(`${next}\n${next}\n${first}`);
  expect(everythingOf(repo)).toEqual({ ...before, refs: before.refs.replace(topic, next) });
});

test("the upstream can have another name, or be a local branch", async () => {
  const { repo, first, topic, theirs } = workspace();
  repo.git("branch", "mine", first);
  repo.git("branch", "--quiet", "--set-upstream-to=origin/theirs", "mine");
  repo.git("branch", "copy", first);
  repo.git("branch", "--quiet", "--set-upstream-to=topic", "copy");
  const worker = await mount(repo);
  expect(await update(worker, "mine", first, { remote: "origin", branch: "theirs" })).toEqual(updated);
  expect(await update(worker, "copy", first, { remote: ".", branch: "topic" })).toEqual(updated);
  expect(repo.git("rev-parse", "mine", "copy")).toBe(`${theirs}\n${topic}`);
  repo.git("branch", "--quiet", "--set-upstream-to=topic", "main");
  expect(await update(worker, "main", first, { remote: ".", branch: "topic" })).toEqual(updated);
  expect(repo.git("rev-parse", "HEAD")).toBe(topic);
});

test("the current branch is updated with its files, whatever the settings say, and keeps other changes", async () => {
  const { repo, other, first } = workspace();
  repo.write("keep", "mine\n");
  repo.write("untracked", "mine\n");
  for (const [key, value] of [
    ["merge.ff", "false"],
    ["branch.main.mergeOptions", "--squash --no-commit -s ours"],
    ["pull.twohead", "ours"],
    ["pull.rebase", "true"],
  ]) {
    repo.git("config", key, value);
  }
  const next = pushFrom(other, "main", { file: "later\n" });
  hook(repo, "post-merge", "exit 1");
  const worker = await mount(repo);
  expect(await update(worker, "main", first)).toEqual(updated);
  expect(await update(worker, "main", next)).toEqual(upToDate);
  expect(headOf(repo)).toBe("ref: refs/heads/main");
  expect(repo.git("rev-parse", "HEAD", "origin/main")).toBe(`${next}\n${next}`);
  expect(["file", "keep", "untracked"].map((file) => read(repo, file))).toEqual(["later\n", "mine\n", "mine\n"]);
});

test("a branch with commits of its own is not updated: only ahead is up to date, both is split", async () => {
  const { repo, other, topic, first } = workspace();
  const commitOn = (name: string) => {
    const parent = repo.git("rev-parse", name);
    const commit = repo.git("commit-tree", "-p", parent, "-m", "ours", `${parent}^{tree}`);
    repo.git("update-ref", `refs/heads/${name}`, commit);
    return commit;
  };
  const ours = { topic: commitOn("topic"), main: commitOn("main") };
  repo.write("untracked", "mine\n");
  repo.git("config", "fetch.showForcedUpdates", "false");
  const before = everythingOf(repo);
  const worker = await mount(repo);
  for (const name of ["topic", "main"] as const) expect(await update(worker, name, ours[name])).toEqual(upToDate);

  pushFrom(other, "main", { file: "a\n" });
  const theirs = { main: pushFrom(other, "main", { file: "b\n" }), topic: pushFrom(other, "topic", { file: "c\n" }) };
  expect(await update(worker, "main", ours.main)).toEqual({
    ok: true,
    value: { kind: "diverged", ahead: 1, behind: 2, detail: "fatal: Not possible to fast-forward, aborting." },
  });
  const split = { ok: true, value: { kind: "diverged", ahead: 1, behind: 1 } };
  expect(await update(worker, "topic", ours.topic)).toEqual(split);
  expect(everythingOf(repo)).toEqual(before);
  expect(repo.git("rev-parse", "origin/main", "origin/topic")).toBe(`${theirs.main}\n${theirs.topic}`);
  expect([topic, first]).not.toContain(ours.topic);
});

test("an update from a remote that keeps its branches among the local ones overwrites none", async () => {
  const { repo, bare, other, topic, first } = workspace();
  repo.git("config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  repo.git("update-ref", "refs/heads/theirs", first);
  const next = pushFrom(other, "topic", { file: "later\n" });
  const worker = await mount(repo);
  expect(await update(worker, "topic", topic)).toEqual(updated);
  expect(repo.git("rev-parse", "topic", "theirs")).toBe(`${next}\n${first}`);
  bare.git("update-ref", "refs/heads/topic", first);
  expect(await update(worker, "topic", next)).toEqual(upToDate);
  expect(repo.git("rev-parse", "topic")).toBe(next);
});

test("an update tells when the remote or its branch is gone, and when it was cut off", async () => {
  const { repo, bare, topic, first } = workspace();
  const before = everythingOf(repo);
  bare.git("update-ref", "-d", "refs/heads/topic");
  const worker = await mount(repo);
  expect(await update(worker, "topic", topic)).toMatchObject(
    failure("git_failed", "origin does not have topic anymore"),
  );
  repo.git("remote", "set-url", "origin", "/nowhere");
  expect(await update(worker, "main", first)).toMatchObject({ ok: false });
  beforeGit('[ "$3" = fetch ] && kill -9 $$');
  // Nothing here can have changed yet.
  for (const cutOff of [await update(worker, "topic", topic), await update(worker, "main", first)]) {
    expect(cutOff).toMatchObject({ ok: false });
    expect(cutOff).not.toMatchObject({ error: { unsettled: true } });
  }
  expect({ ...everythingOf(repo), config: "" }).toEqual({ ...before, config: "" });

  repo.git("remote", "set-url", "origin", bare.path);
  bare.git("update-ref", "refs/heads/topic", bare.git("commit-tree", "-p", topic, "-m", "next", `${topic}^{tree}`));
  beforeGit('[ "$3" = update-ref ] && kill -9 $$');
  expect(await update(worker, "topic", topic)).toMatchObject({ error: { unsettled: true } });
});

test("over SSH, unusual names arrive unchanged, and a connection that breaks leaves the result unknown", async () => {
  const { repo, first, topic } = workspace();
  const name = "it's-$HOME;`id`";
  repo.git("branch", name, topic);
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  const worker = await mount(repo, "ssh:t1");
  expect(await goTo(worker, { kind: "branch", name, objectId: topic })).toEqual(switched);
  expect(headOf(repo)).toBe(`ref: refs/heads/${name}`);
  repo.write("added", "mine\n");
  expect(await goTo(worker, { kind: "commit", commit: first })).toMatchObject({
    error: { code: "dirty_conflict", files: ["added"] },
  });
  repo.git("checkout", "--", "added");
  fakeSsh(`case "$command" in *"'switch'"*) echo "client_loop: send disconnect" >&2; exit 255;; esac`);
  expect(await goTo(worker, { kind: "commit", commit: first })).toMatchObject({ error: { unsettled: true } });
});

test("a worktree opens the workspace in its folder, on its own host", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", path, "topic");
  fakeOrca({
    hosts: [
      { id: "ssh:t1", name: "build-01" },
      { id: "ssh:t2", name: "build-02" },
    ],
    environments: [
      { id: "e0", name: "off" },
      { id: "e1", name: "studio", orcadDeployment: { sshTargetId: "t2" } },
    ],
    worktrees: { e1: [{ id: "far", path }] },
  });
  fakeSsh();
  const rows: Row[] = [
    { id: "w0", path: repo.path, hostId: "local" },
    { id: "w1", path: repo.path, hostId: "ssh:t1" },
    { id: "w2", path: repo.path, hostId: "ssh:t2" },
    { id: "there", path: `${path}/`, hostId: "ssh:t1" },
    { id: "here", path: `${path}/.`, hostId: null },
  ];
  const opened: unknown[] = [];
  const worker = await mountRows(rows, opened);
  for (const workspaceId of ["w0", "w1", "w2"]) {
    expect(await worker.request("worktree.open", { workspaceId, path })).toEqual({
      ok: true,
      value: { kind: "opened" },
    });
  }
  expect(opened).toEqual(["here", "there", "far"].map((workspaceId) => ({ workspaceId })));
});

test("a worktree without a workspace, without a folder, or of another repository opens nothing", async () => {
  const { repo, other } = workspace();
  const [path, gone] = [newPath("linked"), newPath("gone")];
  repo.git("worktree", "add", "--quiet", path, "topic");
  repo.git("worktree", "add", "--quiet", "--detach", gone);
  rmSync(gone, { recursive: true });
  const plain = newPath("plain");
  mkdirSync(plain);
  const opened: unknown[] = [];
  const row = (id: string, folder: string) => ({ id, path: folder, hostId: "local" });
  const rows = [row("w0", repo.path), row("w1", other.path), row("w2", gone), row("w3", plain)];
  const worker = await mountRows(rows, opened);
  const open = (folder: string) => worker.request("worktree.open", { workspaceId: "w0", path: folder });
  expect(await open(path)).toEqual({ ok: true, value: { kind: "notListed" } });
  const cut = await mountRows(rows, opened, true);
  expect(await cut.request("worktree.open", { workspaceId: "w0", path })).toEqual({
    ok: true,
    value: { kind: "notListed", truncated: true },
  });
  for (const folder of [gone, plain, other.path]) {
    expect(await open(folder)).toEqual({ ok: true, value: { kind: "gone" } });
  }
  expect(opened).toEqual([]);
});

test("a workspace that Orca does not open is a failure with Orca's reason", async () => {
  const { repo } = workspace();
  const list = {
    workspaces: [{ id: "w0", kind: "worktree", name: "x", branch: null, path: repo.path, hostId: null }],
    truncated: false,
  };
  const refuse = () => {
    throw new Error("Needs the desktop app");
  };
  const host = mockHost({ results: { "workspace.list": list, "workspace.open": refuse } });
  const worker = await mountWorker(main, { host });
  expect(await worker.request("worktree.open", { workspaceId: "w0", path: repo.path })).toMatchObject({
    error: { code: "git_failed", message: "Orca could not open this workspace.", detail: "Needs the desktop app" },
  });
});

test.each(["remoteBranch", "newBranch"] as const)(
  "before the first commit here, a %s with the name of HEAD is really checked out",
  async (kind) => {
    const { bare, first } = workspace();
    const repo = initRepo();
    repo.git("remote", "add", "origin", `file://${bare.path}`);
    repo.git("fetch", "--quiet", "origin");
    const target: SwitchTarget =
      kind === "newBranch"
        ? { kind, name: "main", commit: first }
        : { kind, remote: "origin", branch: "main", commit: first };
    const result = await goTo(await mount(repo), target);
    expect(repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")).toBe(
      `refs/heads/main ${first}`,
    );
    expect(read(repo, "file")).toBe("one\n");
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(result).toEqual(switched);
  },
);

test("before the first commit here, a switch overwrites no file, staged or not", async () => {
  const { bare, topic } = workspace();
  const repo = initRepo();
  repo.git("remote", "add", "origin", `file://${bare.path}`);
  repo.git("fetch", "--quiet", "origin");
  repo.write("mine", "mine\n");
  repo.write("file", "mine\n");
  const worker = await mount(repo);
  const target = { kind: "remoteBranch", remote: "origin", branch: "topic", commit: topic } as const;
  for (const isStaged of [false, true]) {
    if (isStaged) repo.git("add", ".");
    const before = everythingOf(repo);
    expect(await goTo(worker, target)).toMatchObject({ error: { code: "dirty_conflict", files: ["file"] } });
    expect(everythingOf(repo)).toEqual(before);
  }
  repo.git("rm", "--quiet", "--cached", "file");
  rmSync(join(repo.path, "file"));
  expect(await goTo(worker, target)).toEqual(switched);
  expect(["mine", "file"].map((file) => read(repo, file))).toEqual(["mine\n", "topic\n"]);
  expect(repo.git("status", "--porcelain")).toBe("A  mine");
});

test.each<[string, (repo: TestRepo) => void, string]>([
  ["an untracked folder where a file comes", (repo) => folder(repo, "added", "mine"), "added"],
  [
    "an ignored folder where a file comes",
    (repo) => {
      repo.write(".git/info/exclude", "mine\n");
      folder(repo, "added", "mine");
    },
    "added",
  ],
  ["an untracked file where a folder comes", (repo) => repo.write("dir", "mine\n"), "dir"],
  [
    "an ignored file where a folder comes",
    (repo) => {
      repo.write(".git/info/exclude", "dir\n");
      repo.write("dir", "mine\n");
    },
    "dir",
  ],
  [
    "a new file that was staged",
    (repo) => {
      repo.write("added", "mine\n");
      repo.git("add", "added");
    },
    "added",
  ],
  ["a changed file that goes away", (repo) => repo.write("old", "mine\n"), "old"],
])("%s stops a switch and an update, and stays", async (_name, change, file) => {
  const { repo, bare } = workspace();
  repo.write("old", "old\n");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "base");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("rm", "--quiet", "old");
  repo.write("added", "new\n");
  folder(repo, "dir", "inside");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "next");
  const next = repo.git("rev-parse", "HEAD");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("branch", "next");
  repo.git("reset", "--quiet", "--hard", base);
  change(repo);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  const conflict = { error: { code: "dirty_conflict", files: [expect.stringContaining(file)] } };
  expect(await goTo(worker, { kind: "branch", name: "next", objectId: next })).toMatchObject(conflict);
  expect(everythingOf(repo)).toEqual(before);
  expect(await update(worker, "main", base)).toMatchObject(conflict);
  expect(everythingOf(repo)).toEqual(before);
  expect(bare.git("rev-parse", "main")).toBe(next);
});

/** Puts a file into a new folder. */
function folder(repo: TestRepo, name: string, file: string): void {
  mkdirSync(join(repo.path, name));
  repo.write(`${name}/${file}`, "mine\n");
}

test("files in the way are named as they are, whatever is in the name", async () => {
  const { repo } = workspace();
  const names = ["-dash", 'quote"', "sp ace", "ta\tb", "한글"];
  repo.git("switch", "--quiet", "-c", "names");
  for (const name of names) repo.write(name, "theirs\n");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "names");
  const objectId = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  for (const name of names) repo.write(name, "mine\n");
  const result = await goTo(await mount(repo), { kind: "branch", name: "names", objectId });
  expect(result).toMatchObject({ error: { code: "dirty_conflict", files: names } });
});

test("a change that is staged comes along staged", async () => {
  const { repo, topic } = workspace();
  repo.write("mine", "mine\n");
  repo.git("add", "mine");
  repo.write("keep", "staged\n");
  repo.git("add", "keep");
  repo.write("keep", "later\n");
  repo.git("rm", "--quiet", "--cached", "mine");
  repo.git("add", "--intent-to-add", "mine");
  const status = repo.git("status", "--porcelain");
  const staged = repo.git("diff", "--cached", "--", "keep");
  expect(await goTo(await mount(repo), { kind: "branch", name: "topic", objectId: topic })).toEqual(switched);
  expect(repo.git("status", "--porcelain")).toBe(status);
  expect(repo.git("diff", "--cached", "--", "keep")).toBe(staged);
});

test("a sparse checkout stays one", async () => {
  const { repo, other, topic, first } = workspace();
  const next = pushFrom(other, "main", { file: "later\n", more: "more\n" });
  repo.git("sparse-checkout", "set", "--no-cone", "/keep");
  expect(readdirSync(repo.path).sort()).toEqual([".git", "keep"]);
  const worker = await mount(repo);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(switched);
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: first })).toEqual(switched);
  expect(await update(worker, "main", first)).toEqual(updated);
  expect(repo.git("rev-parse", "HEAD")).toBe(next);
  expect(readdirSync(repo.path).sort()).toEqual([".git", "keep"]);
  expect(repo.git("status", "--porcelain")).toBe("");
  // A file outside of it that the user made is in the way like any other.
  repo.write("added", "mine\n");
  const result = await goTo(worker, { kind: "branch", name: "topic", objectId: topic });
  expect(read(repo, "added")).toBe("mine\n");
  expect(result).toMatchObject({ ok: expect.any(Boolean) });
});

/** `lib` is a submodule, at another commit on the branch `next`. */
function withSubmodule() {
  const library = initRepo();
  const old = library.commit("old");
  library.write("code", "new\n");
  library.git("add", ".");
  library.git("commit", "--quiet", "-m", "new");
  const recent = library.git("rev-parse", "HEAD");
  const { repo } = workspace();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "lib");
  const lib = openTestRepo(join(repo.path, "lib"));
  lib.git("checkout", "--quiet", old);
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "with lib");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-index", "--cacheinfo", `160000,${recent},lib`);
  repo.git("commit", "--quiet", "-m", "newer lib");
  const next = repo.git("rev-parse", "HEAD");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("branch", "next");
  repo.git("reset", "--quiet", "--hard", base);
  return { repo, lib, old, recent, base, next };
}

test("the files of a submodule stay as they are, whatever submodule.recurse says", async () => {
  const { repo, lib, old, base, next } = withSubmodule();
  for (const [key, value] of [
    ["submodule.recurse", "true"],
    ["fetch.recurseSubmodules", "true"],
    ["submodule.lib.update", "checkout"],
  ]) {
    repo.git("config", key, value);
  }
  lib.write("mine", "mine\n");
  const worker = await mount(repo);
  const isUntouched = () => {
    expect(lib.git("rev-parse", "HEAD")).toBe(old);
    expect(readFileSync(join(lib.path, "mine"), "utf8")).toBe("mine\n");
  };
  expect(await goTo(worker, { kind: "branch", name: "next", objectId: next })).toEqual(switched);
  isUntouched();
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: base })).toEqual(switched);
  expect(await update(worker, "main", base)).toEqual(updated);
  isUntouched();
});

test("inside of a submodule, a switch and an update are about the submodule", async () => {
  const { repo, lib, old, recent } = withSubmodule();
  const head = repo.git("rev-parse", "HEAD");
  lib.git("branch", "--quiet", "--force", "main", old);
  const worker = await mount(lib);
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: old })).toEqual(switched);
  expect(await update(worker, "main", old)).toEqual(updated);
  expect(lib.git("rev-parse", "HEAD", "main")).toBe(`${recent}\n${recent}`);
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
});

test.each<[string, (repo: TestRepo) => void]>([
  ["cherry-pick", (repo) => expect(() => repo.git("cherry-pick", "topic")).toThrow()],
  ["revert", (repo) => expect(() => repo.git("revert", "--no-edit", "HEAD~1")).toThrow()],
  ["merge without a conflict", (repo) => repo.git("merge", "--quiet", "--no-commit", "origin/theirs")],
])("a %s under way is not left by a switch, and stays as it was", async (_name, start) => {
  const { repo, first, topic } = workspace();
  for (const content of ["a\n", "b\n"]) {
    repo.write("file", content);
    repo.git("commit", "--quiet", "-am", content);
  }
  start(repo);
  const notes = () =>
    readdirSync(join(repo.path, ".git"))
      .filter((name) => /^(CHERRY|REVERT|MERGE|sequencer)/.test(name))
      .sort();
  const before = [everythingOf(repo), notes()];
  const worker = await mount(repo);
  for (const target of [
    { kind: "branch", name: "topic", objectId: topic },
    { kind: "commit", commit: first },
    { kind: "newBranch", name: "new", commit: first },
  ] satisfies SwitchTarget[]) {
    const result = await goTo(worker, target);
    expect([target.kind, result]).toMatchObject([target.kind, { ok: false, error: { code: "git_failed" } }]);
    expect(result).toMatchObject({ error: { detail: expect.stringMatching(/\S/) } });
    expect([everythingOf(repo), notes()]).toEqual(before);
  }
});

test("a bisect goes on after a switch, as with Git itself, and its branch is not updated before that", async () => {
  const { repo, first, topic } = workspace();
  for (const content of ["a\n", "b\n"]) {
    repo.write("file", content);
    repo.git("commit", "--quiet", "-am", content);
  }
  const ours = repo.git("rev-parse", "HEAD");
  repo.git("bisect", "start", "HEAD", first);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  expect(await update(worker, "main", ours)).toMatchObject(failure("ref_checked_out", "is not finished"));
  expect(everythingOf(repo)).toEqual(before);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(switched);
  expect(read(repo, ".git/BISECT_START").trim()).toBe("main");
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: ours })).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/main");
});

test("an update of the current branch does not go into a merge that is not finished", async () => {
  const { repo, other, first, theirs } = workspace();
  pushFrom(other, "main", { file: "later\n" });
  repo.git("merge", "--quiet", "--no-commit", "--no-ff", "origin/theirs");
  const worker = await mount(repo);
  for (const note of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    const before = everythingOf(repo);
    const result = await update(worker, "main", first);
    expect(result).toMatchObject(failure("git_failed", "is not finished in this worktree"));
    expect(result).toMatchObject({ error: { detail: expect.stringContaining("not concluded") } });
    expect(everythingOf(repo)).toEqual(before);
    expect(read(repo, `.git/${note}`).trim()).toBe(theirs);
    // The same as a cherry-pick with its conflicts resolved.
    if (note === "MERGE_HEAD") renameSync(join(repo.path, ".git", note), join(repo.path, ".git/CHERRY_PICK_HEAD"));
  }
});

test("another branch can be updated during a rebase, and the one of the rebase cannot", async () => {
  const { repo, other, topic } = workspace();
  repo.write("file", "ours\n");
  repo.git("commit", "--quiet", "-am", "ours");
  const next = pushFrom(other, "topic", { file: "later\n" });
  expect(() => repo.git("rebase", "topic")).toThrow();
  const { refs, ...others } = everythingOf(repo);
  const ours = repo.git("rev-parse", "main");
  const worker = await mount(repo);
  expect(await update(worker, "topic", topic)).toEqual(updated);
  expect(await update(worker, "main", ours)).toMatchObject(failure("ref_checked_out"));
  expect(everythingOf(repo)).toEqual({ ...others, refs: refs.replace(topic, next) });
});

test("a hook that refuses the change of a ref stops everything before a file changes", async () => {
  const { repo, bare, first, topic } = workspace();
  bare.git("update-ref", "refs/heads/main", topic);
  hook(
    repo,
    "reference-transaction",
    'grep -q "refs/heads/\\| HEAD$" && [ "$1" = prepared ] && echo no-way >&2 && exit 1; exit 0',
  );
  const before = everythingOf(repo);
  const worker = await mount(repo);
  const refused = { ok: false, error: { code: "git_failed", detail: expect.stringContaining("no-way") } };
  expect(await goTo(worker, { kind: "newBranch", name: "new", commit: topic })).toMatchObject(refused);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs" } as const;
  const commit = repo.git("rev-parse", "origin/theirs");
  expect(await goTo(worker, { ...target, commit })).toMatchObject(refused);
  expect(await update(worker, "main", first)).toMatchObject(refused);
  expect(everythingOf(repo)).toEqual(before);
});

test("a switch and an update that Git gives up halfway say that files have changed, and HEAD has not", async () => {
  const { repo, bare, first, topic } = workspace();
  bare.git("update-ref", "refs/heads/main", topic);
  repo.write(".git/info/attributes", "file filter=broken\n");
  repo.git("config", "filter.broken.clean", "cat");
  repo.git("config", "filter.broken.smudge", "false");
  repo.git("config", "filter.broken.required", "true");
  const { head, refs } = everythingOf(repo);
  const worker = await mount(repo);
  const halfway = failure("git_failed", "some files have changed while it ran, but HEAD has not");
  for (const act of [
    () => goTo(worker, { kind: "branch", name: "topic", objectId: topic }),
    () => goTo(worker, { kind: "newBranch", name: "new", commit: topic }),
    () => update(worker, "main", first),
  ]) {
    expect(await act()).toMatchObject(halfway);
    expect(repo.git("status", "--porcelain")).not.toBe("");
    expect(everythingOf(repo)).toMatchObject({ head, refs });
    repo.git("-c", "filter.broken.smudge=cat", "reset", "--quiet", "--hard");
    repo.git("clean", "--quiet", "--force");
  }
});

test("files that Git could not write make a success with a warning", async () => {
  const { repo, bare, first, topic } = workspace();
  bare.git("update-ref", "refs/heads/main", topic);
  const worker = await mount(repo);
  const warned = (detail: string) => ({
    ok: true,
    value: { warning: { message: expect.stringContaining("some files"), detail: expect.stringContaining(detail) } },
  });
  afterGit("switch", 'echo "error: unable to write file big" >&2');
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toMatchObject(warned("file big"));
  afterGit("switch", "echo \"warning: unable to unlink 'old': Permission denied\" >&2");
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: first })).toMatchObject(warned("'old'"));
  // `$3` is `-c` here.
  afterGit("-c", 'echo "error: unable to write file big" >&2');
  expect(await update(worker, "main", first)).toMatchObject(warned("file big"));
});

test("a partial clone gets the files that it lacks, and tells what it did without its remote", async () => {
  const { bare, topic, first } = workspace();
  bare.git("config", "uploadpack.allowFilter", "true");
  bare.git("config", "uploadpack.allowAnySHA1InWant", "true");
  for (const isGone of [false, true]) {
    const repo = cloneRepo(bare, "--filter=blob:none");
    if (isGone) repo.git("remote", "set-url", "origin", "/nowhere");
    const before = everythingOf(repo);
    const worker = await mount(repo);
    const target = { kind: "remoteBranch", remote: "origin", branch: "topic", commit: topic } as const;
    if (!isGone) {
      expect(await goTo(worker, target)).toEqual(switched);
      expect(read(repo, "file")).toBe("topic\n");
    } else {
      const result = await goTo(worker, target);
      if (result.ok) {
        // Old versions of Git go on without the files.
        expect(result).toMatchObject({ value: { warning: { message: expect.stringContaining("some files") } } });
        expect(repo.git("rev-parse", "HEAD")).toBe(topic);
      } else {
        const { status } = everythingOf(repo);
        expect(result.error.message.includes("some files have changed while it ran")).toBe(status !== before.status);
        expect(repo.git("rev-parse", "HEAD")).toBe(first);
      }
    }
  }
});

test("a new branch cannot be called HEAD, or be put next to a branch in its folder", async () => {
  const { repo, topic } = workspace();
  repo.git("config", "remote.two.url", "/nowhere");
  repo.git("config", "remote.two.fetch", "+refs/heads/*:refs/remotes/two/*");
  repo.git("update-ref", "refs/remotes/two/topic/x", topic);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  const remote = { kind: "remoteBranch", remote: "two", branch: "topic/x", commit: topic } as const;
  expect(await goTo(worker, remote)).toMatchObject(failure("ref_exists"));
  expect(await goTo(worker, { kind: "newBranch", name: "HEAD", commit: topic })).toMatchObject(failure("invalid_name"));
  expect(await goTo(worker, { kind: "newBranch", name: "topic/x", commit: topic })).toMatchObject(
    failure("ref_exists"),
  );
  expect(everythingOf(repo)).toEqual(before);
});

test("a tag of a tag leads to its commit, and a tag without a commit nowhere", async () => {
  const { repo, topic } = workspace();
  repo.git("tag", "-m", "one", "inner", topic);
  repo.git("tag", "-m", "two", "outer", "inner");
  repo.git("tag", "tree", `${topic}^{tree}`);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  const tag = (name: string) => ({ kind: "tag", name, objectId: repo.git("rev-parse", `refs/tags/${name}`) }) as const;
  expect(await goTo(worker, tag("tree"))).toMatchObject({ ok: false });
  expect(everythingOf(repo)).toEqual(before);
  expect(await goTo(worker, tag("outer"))).toEqual(switched);
  expect(headOf(repo)).toBe(topic);
});

test("a commit that is not here changes nothing", async () => {
  const { repo } = workspace();
  const before = everythingOf(repo);
  const worker = await mount(repo);
  const commit = "a".repeat(40);
  expect(await goTo(worker, { kind: "commit", commit })).toMatchObject(failure("git_failed"));
  expect(await goTo(worker, { kind: "newBranch", name: "new", commit })).toMatchObject(failure("git_failed"));
  expect(everythingOf(repo)).toEqual(before);
});

test("in a linked worktree of a bare repository, only that worktree changes", async () => {
  const { bare, first, topic } = workspace();
  const [here, there] = [newPath("here"), newPath("there")];
  bare.git("worktree", "add", "--quiet", "--detach", here, first);
  bare.git("worktree", "add", "--quiet", there, "topic");
  const repo = openTestRepo(here);
  const worker = await mount(repo);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual({
    ok: true,
    value: { kind: "elsewhere", path: there },
  });
  // The HEAD of the bare repository is there too, but nobody works in it.
  expect(await goTo(worker, { kind: "branch", name: "main", objectId: first })).toEqual(switched);
  expect(repo.git("branch", "--show-current")).toBe("main");
  repo.git("branch", "--quiet", "--set-upstream-to=topic");
  writeFileSync(join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock"), "");
  expect(await update(worker, "main", first, { remote: ".", branch: "topic" })).toMatchObject(failure("repo_locked"));
  expect(read(repo, "file")).toBe("one\n");
  rmSync(join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock"));
  expect(await update(worker, "main", first, { remote: ".", branch: "topic" })).toEqual(updated);
  expect(read(repo, "file")).toBe("topic\n");
  expect(openTestRepo(there).git("status", "--porcelain")).toBe("");
});

test("a branch whose worktree folder is gone is still not taken from it", async () => {
  const { repo, topic, first } = workspace();
  const path = newPath("gone");
  repo.git("worktree", "add", "--quiet", path, "topic");
  rmSync(path, { recursive: true });
  const worker = await mount(repo);
  const elsewhere = { ok: true, value: { kind: "elsewhere", path } };
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(elsewhere);
  expect(await update(worker, "topic", topic)).toEqual(elsewhere);
  expect(repo.git("rev-parse", "HEAD")).toBe(first);
});

test("histories that have nothing in common are split, and nothing changes", async () => {
  const { repo, bare, first, topic } = workspace();
  const tree = bare.git("rev-parse", `${topic}^{tree}`);
  const foreign = bare.git("commit-tree", "-m", "foreign", tree);
  for (const name of ["main", "topic"]) bare.git("update-ref", `refs/heads/${name}`, foreign);
  repo.git("config", "merge.ff", "only");
  repo.git("config", "fetch.output", "compact");
  const before = everythingOf(repo);
  const worker = await mount(repo);
  expect(await update(worker, "main", first)).toMatchObject({ value: { kind: "diverged", ahead: 1, behind: 1 } });
  expect(await update(worker, "topic", topic)).toMatchObject({ value: { kind: "diverged", ahead: 2, behind: 1 } });
  expect(everythingOf(repo)).toEqual(before);
});

test("a remote branch that went back leaves the branch where it is", async () => {
  const { repo, bare, other, first, topic } = workspace();
  const next = pushFrom(other, "main", { file: "later\n" });
  repo.git("pull", "--quiet");
  bare.git("update-ref", "refs/heads/main", first);
  const base = bare.git("rev-parse", "topic^");
  bare.git("update-ref", "refs/heads/topic", base);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  expect(await update(worker, "main", next)).toEqual(upToDate);
  expect(await update(worker, "topic", topic)).toEqual(upToDate);
  expect(everythingOf(repo)).toEqual(before);
});

test("a shallow clone is updated", async () => {
  const { bare, other } = workspace();
  pushFrom(other, "main", { file: "a\n" });
  const repo = cloneRepo(bare, "--depth=1", "--no-single-branch");
  repo.git("branch", "--quiet", "--track", "topic", "origin/topic");
  const [main, topic] = repo.git("rev-parse", "main", "topic").split("\n");
  const next = { main: pushFrom(other, "main", { file: "b\n" }), topic: pushFrom(other, "topic", { file: "c\n" }) };
  const worker = await mount(repo);
  expect(await update(worker, "main", main)).toEqual(updated);
  expect(await update(worker, "topic", topic)).toEqual(updated);
  expect(repo.git("rev-parse", "main", "topic")).toBe(`${next.main}\n${next.topic}`);
  expect(read(repo, "file")).toBe("b\n");
});

test("a branch and its upstream can have the name of a tag, on both sides", async () => {
  const { repo, bare, other, first, topic } = workspace();
  const next = pushFrom(other, "topic", { file: "later\n" });
  for (const each of [repo, bare]) {
    each.git("tag", "main", topic);
    each.git("tag", "topic", first);
  }
  bare.git("update-ref", "refs/heads/main", next);
  const worker = await mount(repo);
  expect(await update(worker, "main", first)).toEqual(updated);
  expect(await update(worker, "topic", topic)).toEqual(updated);
  expect(repo.git("rev-parse", "refs/heads/main", "refs/heads/topic")).toBe(`${next}\n${next}`);
  expect(repo.git("rev-parse", "refs/tags/main", "refs/tags/topic")).toBe(`${topic}\n${first}`);
});

test("branches with a slash or a leading dash are updated from an upstream of another such name", async () => {
  const { repo, bare, first, theirs } = workspace();
  bare.git("update-ref", "refs/heads/team/-x", theirs);
  repo.git("fetch", "--quiet");
  repo.git("update-ref", "refs/heads/-y/z", first);
  repo.git("config", "branch.-y/z.remote", "origin");
  repo.git("config", "branch.-y/z.merge", "refs/heads/team/-x");
  expect(await update(await mount(repo), "-y/z", first, { remote: "origin", branch: "team/-x" })).toEqual(updated);
  expect(repo.git("rev-parse", "refs/heads/-y/z")).toBe(theirs);
});

test("an update that fails shows no password of the remote", async () => {
  const { repo, first } = workspace();
  const before = everythingOf(repo);
  repo.git("remote", "set-url", "origin", "https://ada:s3cret@127.0.0.1:1/x.git");
  const result = await update(await mount(repo), "main", first);
  expect(result).toMatchObject({ ok: false });
  expect(JSON.stringify(result)).not.toContain("s3cret");
  expect({ ...everythingOf(repo), config: "" }).toEqual({ ...before, config: "" });
});

test("two requests at the same time run one after the other", async () => {
  const { repo, other, first, topic, theirs } = workspace();
  const worker = await mount(repo);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await Promise.all([goTo(worker, target), goTo(worker, target)])).toEqual([switched, switched]);
  const next = pushFrom(other, "main", { file: "later\n" });
  const both = [
    goTo(worker, { kind: "branch", name: "main", objectId: first }),
    update(worker, "main", first),
    goTo(worker, { kind: "branch", name: "topic", objectId: topic }),
  ];
  expect(await Promise.all(both)).toEqual([switched, updated, switched]);
  expect(headOf(repo)).toBe("ref: refs/heads/topic");
  expect(repo.git("rev-parse", "main")).toBe(next);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("over SSH, what is unknown after a lost connection depends on what was running", async () => {
  const { repo, other, first, theirs } = workspace();
  pushFrom(other, "main", { file: "later\n" });
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const loseAt = (word: string, isDone = false) =>
    fakeSsh(
      `case "$command" in *"${word}"*) ${isDone ? '/bin/sh -c "$command" >/dev/null 2>&1;' : ""} echo "client_loop: send disconnect: Broken pipe" >&2; exit 255;; esac`,
    );
  loseAt("'update-ref'");
  const worker = await mount(repo, "ssh:t1");
  const before = everythingOf(repo);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  // Nothing was changed yet.
  const early = await goTo(worker, target);
  expect(early).toMatchObject({ ok: false });
  expect(early).not.toMatchObject({ error: { unsettled: true } });
  loseAt("'merge'");
  expect(await update(worker, "main", first)).toMatchObject({ error: { unsettled: true } });
  expect(everythingOf(repo)).toEqual(before);
  loseAt("--set-upstream-to");
  expect(await goTo(worker, target)).toMatchObject({
    value: { kind: "switched", warning: { message: expect.stringContaining("not known whether theirs follows") } },
  });
  loseAt("'switch'", true);
  // The end of it was not seen, but HEAD tells.
  expect(await goTo(worker, { kind: "commit", commit: first })).toMatchObject({
    value: { kind: "switched", warning: { message: expect.stringContaining("Nobody saw how Git ended") } },
  });
  expect(headOf(repo)).toBe(first);
});

test("a workspace of a paired server that Orca lists is opened, and one of another host is not", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", path, "topic");
  fakeOrca({
    hosts: [{ id: "ssh:t1", name: "build-01" }],
    environments: [
      { id: "e1", name: "studio", orcadDeployment: { sshTargetId: "t1" } },
      { id: "e2", name: "other", orcadDeployment: { sshTargetId: "t2" } },
    ],
    worktrees: { e1: [] },
  });
  fakeSsh();
  const opened: unknown[] = [];
  const w0 = { id: "w0", path: repo.path, hostId: "runtime:e1" };
  const wrong = [
    { id: "here", path, hostId: "local" },
    { id: "other", path, hostId: "runtime:e2" },
    { id: "above", path: join(path, ".."), hostId: "ssh:t1" },
  ];
  const open = (worker: TestWorker) => worker.request("worktree.open", { workspaceId: "w0", path });
  expect(await open(await mountRows([w0, ...wrong], opened))).toEqual({ ok: true, value: { kind: "notListed" } });
  expect(opened).toEqual([]);
  const right = { id: "right", path, hostId: "runtime:e1" };
  expect(await open(await mountRows([w0, ...wrong, right], opened))).toEqual({ ok: true, value: { kind: "opened" } });
  expect(opened).toEqual([{ workspaceId: "right" }]);
});

test("a worktree inside of the main one that lost its Git file does not open the main one", async () => {
  const { repo } = workspace();
  const path = join(repo.path, ".worktrees", "linked");
  repo.git("worktree", "add", "--quiet", path, "topic");
  rmSync(join(path, ".git"));
  const opened: unknown[] = [];
  const worker = await mountRows([{ id: "w0", path: repo.path, hostId: "local" }], opened);
  expect(await worker.request("worktree.open", { workspaceId: "w0", path })).toEqual({
    ok: true,
    value: { kind: "gone" },
  });
  expect(opened).toEqual([]);
});

test.each<[string, (repo: TestRepo) => void]>([
  ["a file", (repo) => repo.write("libs", "a file\n")],
  ["a link", (repo) => symlinkSync("keep", join(repo.path, "libs"))],
])("a submodule is not lost to %s in its place or in that of its folder", async (_name, replace) => {
  for (const path of ["libs", "libs/inner"]) {
    const { repo, bare } = workspace();
    const lib = initRepo(join(repo.path, path));
    lib.commit("lib");
    repo.git("add", ".");
    repo.git("commit", "--quiet", "-m", "with lib");
    const base = repo.git("rev-parse", "HEAD");
    const aside = newPath("aside");
    renameSync(join(repo.path, "libs"), aside);
    repo.git("rm", "--quiet", "--cached", path);
    replace(repo);
    repo.git("add", "libs");
    repo.git("commit", "--quiet", "-m", "next");
    const next = repo.git("rev-parse", "HEAD");
    repo.git("push", "--quiet", "origin", "main");
    repo.git("branch", "next");
    rmSync(join(repo.path, "libs"));
    renameSync(aside, join(repo.path, "libs"));
    repo.git("reset", "--quiet", "--mixed", base);
    lib.write("mine", "mine\n");
    expect(bare.git("rev-parse", "main")).toBe(next);

    const before = everythingOf(repo);
    const worker = await mount(repo);
    const kept = { error: { code: "dirty_conflict", files: [path], areSubmodules: true } };
    expect(await goTo(worker, { kind: "branch", name: "next", objectId: next })).toMatchObject(kept);
    expect(await goTo(worker, { kind: "newBranch", name: "new", commit: next })).toMatchObject(kept);
    expect(await update(worker, "main", base)).toMatchObject(kept);
    expect(everythingOf(repo)).toEqual(before);
    expect(existsSync(join(lib.path, ".git"))).toBe(true);

    // As the panel advises.
    renameSync(join(repo.path, "libs"), aside);
    expect(await update(worker, "main", base)).toEqual(updated);
    expect(repo.git("status", "--porcelain")).toBe("");
  }
});

test("someone who commits or goes to another branch during the fetch of an update is not overrun", async () => {
  const { repo, bare, first, topic } = workspace();
  bare.git("update-ref", "refs/heads/main", topic);
  const worker = await mount(repo);
  afterGit("fetch", "$git switch --quiet -c agent");
  expect(await update(worker, "main", first)).toEqual(moved);
  expect(headOf(repo)).toBe("ref: refs/heads/agent");
  repo.git("switch", "--quiet", "main");
  afterGit("fetch", "$git commit --quiet --allow-empty -m agent");
  expect(await update(worker, "main", first)).toEqual(moved);
  expect(repo.git("log", "-1", "--format=%s", "main")).toBe("agent");
  expect(repo.git("rev-parse", "agent")).toBe(first);
  expect(read(repo, "file")).toBe("one\n");
});

test("a branch that someone switches to during the fetch of its update does not move under the files", async () => {
  const { repo, other, topic } = workspace();
  pushFrom(other, "topic", { file: "later\n" });
  const worker = await mount(repo);
  afterGit("fetch", "$git switch --quiet topic");
  expect(await update(worker, "topic", topic)).toEqual(moved);
  expect(repo.git("rev-parse", "HEAD")).toBe(topic);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("what someone else changes next to a lock is not told as a switch that stopped halfway", async () => {
  const { repo, topic } = workspace();
  beforeGit('[ "$3" = switch ] && { touch "$2/.git/index.lock"; echo x > "$2/generated"; }');
  const result = await goTo(await mount(repo), { kind: "branch", name: "topic", objectId: topic });
  expect(result).toMatchObject(failure("repo_locked"));
});

test("a switch that someone else undoes at the same time is not told as done", async () => {
  const { repo, topic } = workspace();
  afterGit("switch", "$git switch --quiet main");
  expect(await goTo(await mount(repo), { kind: "branch", name: "topic", objectId: topic })).toMatchObject({
    error: { message: expect.stringContaining("Something else has changed HEAD"), unsettled: true },
  });
});

test("another fetch right after that of an update does not change what the branch is updated to", async () => {
  const { repo, bare, other, first } = workspace();
  const next = pushFrom(other, "main", { file: "later\n" });
  // On top of `main`, so nothing would stop an update to it.
  bare.git("update-ref", "refs/heads/feature", pushFrom(other, "main", { file: "feature\n" }));
  bare.git("update-ref", "refs/heads/main", next);
  afterGit("fetch", "$git fetch --quiet origin feature");
  expect(await update(await mount(repo), "main", first)).toEqual(updated);
  expect(repo.git("rev-parse", "main")).toBe(next);
});

test("Git prints nothing while it changes files, and gets all of its settings, also over SSH", async () => {
  const { repo, bare, first, topic } = workspace();
  repo.git("branch", "--quiet", "a=b", first);
  repo.git("branch", "--quiet", "--set-upstream-to=origin/main", "a=b");
  repo.git("config", "pull.twohead", "ours");
  repo.git("config", "branch.a=b.mergeOptions", "-s ours");
  bare.git("update-ref", "refs/heads/main", topic);
  repo.write("keep", "mine\n");
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  // Whatever Git prints would end it when the worker is gone.
  const log = newPath("log");
  beforeGit(
    `case "$*" in *" --quiet --no-guess "*|*" merge "*) echo "$GIT_PROGRESS_DELAY" >> ${log}; ${realGit} "$@" >> ${log} 2>&1; exit;; esac`,
  );
  const worker = await mount(repo, "ssh:t1");
  expect(await goTo(worker, { kind: "branch", name: "a=b", objectId: first })).toEqual(switched);
  expect(await update(worker, "a=b", first, { remote: "origin", branch: "main" })).toEqual(updated);
  expect(repo.git("rev-parse", "HEAD")).toBe(topic);
  expect(readFileSync(log, "utf8")).toBe("1000000\n1000000\n");
});

test("a symbolic branch is not updated, and a switch to it goes to the branch that it stands for", async () => {
  const { repo, bare, first, topic } = workspace();
  repo.git("symbolic-ref", "refs/heads/master", "refs/heads/main");
  repo.git("config", "branch.master.remote", "origin");
  repo.git("config", "branch.master.merge", "refs/heads/main");
  bare.git("update-ref", "refs/heads/main", topic);
  const before = everythingOf(repo);
  const worker = await mount(repo);
  expect(await update(worker, "master", first, { remote: "origin", branch: "main" })).toMatchObject(
    failure("git_failed", "master only stands for main"),
  );
  expect(everythingOf(repo)).toEqual(before);
  expect(await goTo(worker, { kind: "branch", name: "topic", objectId: topic })).toEqual(switched);
  expect(await goTo(worker, { kind: "branch", name: "master", objectId: first })).toEqual(switched);
  expect(headOf(repo)).toBe("ref: refs/heads/main");
});

test("a branch that someone else makes at the last moment is not taken over", async () => {
  const { repo, first, theirs } = workspace();
  const worker = await mount(repo);
  // What Git also says about `Theirs` next to `theirs` on a disk that ignores upper and lower case.
  beforeGit(`[ "$3" = update-ref ] && ${realGit} -C "$2" branch theirs ${first} 2>/dev/null`);
  const target = { kind: "remoteBranch", remote: "origin", branch: "theirs", commit: theirs } as const;
  expect(await goTo(worker, target)).toMatchObject(failure("ref_exists"));
  expect(headOf(repo)).toBe("ref: refs/heads/main");
  expect(repo.git("rev-parse", "theirs")).toBe(first);
});

test("the current branch is not updated when another worktree has it too", async () => {
  const { repo, bare, first, topic } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--force", path, "main");
  bare.git("update-ref", "refs/heads/main", topic);
  expect(await update(await mount(repo), "main", first)).toEqual({ ok: true, value: { kind: "elsewhere", path } });
  expect(repo.git("rev-parse", "HEAD")).toBe(first);
});

test("a list of files in the way that Git cuts off has only whole names, and says that it was cut", async () => {
  const { repo } = workspace();
  const names = Array.from({ length: 400 }, (_, index) => `${index}`.padStart(200, "f"));
  repo.git("switch", "--quiet", "-c", "many");
  for (const name of names) repo.write(name, "theirs\n");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "-m", "many");
  const objectId = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  for (const name of names) repo.write(name, "mine\n");
  const result = await goTo(await mount(repo), { kind: "branch", name: "many", objectId });
  expect(result).toMatchObject({ error: { code: "dirty_conflict", filesTruncated: true } });
  const files = result.ok ? [] : result.error.files;
  expect(files?.length).toBeGreaterThan(5);
  expect(names).toEqual(expect.arrayContaining(files ?? []));
});

test("the fetch of an update ends before the answer is due, so that this says what is true", async () => {
  const { repo, first, topic } = workspace();
  beforeGit('[ "$3" = fetch ] && exec sleep 30');
  const target = await openRepo(localRunner, "local", repo.path);
  const answers = [];
  for (const [name, objectId] of [
    ["main", first],
    ["topic", topic],
  ]) {
    const upstream = { remote: "origin", branch: name };
    const limits = { deadline: performance.now() + 9_500 };
    answers.push(await updateBranch(target, { name, objectId, upstream }, limits).catch((cause: unknown) => cause));
  }
  for (const answer of answers) {
    expect(answer).toMatchObject({ error: { code: "timeout" } });
    // Nothing here can have changed yet.
    expect(answer).not.toMatchObject({ error: { unsettled: true } });
  }
}, 30_000);

test("a failed switch after which HEAD cannot be read is not reported as undone", async () => {
  const { repo, topic } = workspace();
  hook(repo, "post-checkout", "mv .git/HEAD .git/HEAD.away; exit 1");
  const result = await goTo(await mount(repo), { kind: "branch", name: "topic", objectId: topic });
  expect(result).toMatchObject({ error: { code: "git_failed", unsettled: true } });
});

test("the end of a switch after its answer is logged, without a password", async () => {
  const { repo, topic } = workspace();
  hook(
    repo,
    "post-checkout",
    "while [ -e .git/hang ]; do sleep 0.05; done; echo https://ada:s3cret@host/x >&2; exit 1",
  );
  repo.write(".git/hang", "");
  const worker = await mount(repo);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const answer = goTo(worker, { kind: "branch", name: "topic", objectId: topic });
  await vi.waitUntil(() => headOf(repo) === "ref: refs/heads/topic", { timeout: 5_000, interval: 10 });
  vi.advanceTimersByTime(110_000);
  expect(await answer).toMatchObject({ error: { code: "timeout", unsettled: true } });
  rmSync(join(repo.path, ".git/hang"));
  await vi.waitUntil(() => worker.logs.length > 1, { timeout: 5_000, interval: 10 });
  expect(worker.logs[1]).toMatch(/^head\.switch, late: .*"switched".*:\/\/\*\*\*@host/);
});
