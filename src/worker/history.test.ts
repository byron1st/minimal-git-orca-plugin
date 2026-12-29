import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, onTestFinished, test, vi } from "vitest";
import { fakeOrca, fakeSsh } from "../../test/fakePrograms";
import { initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import { MAX_CHANGED_FILES, type ConflictSide, type HistoryAction, type HistoryInput, type Result } from "../protocol";
import { localRunner } from "./exec/local";
import { findInTheWay } from "./git/inTheWay";
import * as main from "./main";

const here = { workspaceId: "w0" };

/** Where HEAD is now, as a panel sends it with a stash that the user has just confirmed. */
function placeOf(repo: TestRepo): { head: string; branch: string | null } {
  const name = repo.git("rev-parse", "--abbrev-ref", "HEAD");
  return { head: repo.git("rev-parse", "HEAD"), branch: name === "HEAD" ? null : name };
}

async function mount(repo: TestRepo, calls: unknown[] = [], refuseOpen = false): Promise<TestWorker> {
  const workspaces = [{ id: "w0", kind: "worktree", name: "w0", branch: null, path: repo.path, hostId: "local" }];
  return mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.list": { workspaces, truncated: false },
        "editor.open": (params: unknown) => {
          if (refuseOpen) throw new Error("no editor");
          calls.push(params);
          return { opened: true };
        },
      },
    }),
  });
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}\n${result.error.detail}`);
  return result.value;
}

function repoWith(files: Record<string, string> = { file: "one\n" }): TestRepo {
  const repo = initRepo();
  repo.git("config", "user.name", "Ada");
  repo.git("config", "user.email", "ada@example.com");
  for (const [name, content] of Object.entries(files)) repo.write(name, content);
  repo.git("add", ".");
  repo.commit("first");
  return repo;
}

function diverge(repo: TestRepo): { main: string; topic: string } {
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("other", "main\n");
  repo.git("add", "other");
  repo.commit("main");
  return { main: repo.git("rev-parse", "HEAD"), topic };
}

type Seen = Omit<HistoryInput, "workspaceId" | "branch"> & { branch?: string | null };

/** With the branch that is checked out, as a panel would send it that has just read the state. */
async function seen(worker: TestWorker, input: Seen): Promise<HistoryInput> {
  const { head } = valueOf(await worker.request("repo.state", here));
  return { ...here, branch: head.kind === "branch" ? head.name : null, ...input };
}
const review = async (worker: TestWorker, input: Seen) => worker.request("history.review", await seen(worker, input));
const run = async (worker: TestWorker, action: HistoryAction, input: Omit<Seen, "action">) =>
  worker.request(`history.${action}`, await seen(worker, { action, ...input }));

const readNow = async (worker: TestWorker) => valueOf(await worker.request("operation.read", here));
/** For the operation as it is now, unless `input` has an older token. */
const step = async (
  worker: TestWorker,
  verb: "continue" | "skip" | "abort",
  input: { token?: string; restage?: true; confirmMarkers?: true } = {},
) => worker.request(`operation.${verb}`, { ...here, token: (await readNow(worker)).token, ...input });
const resolve = async (worker: TestWorker, path: string, side?: ConflictSide, token?: string) =>
  worker.request("conflict.resolve", { ...here, token: token ?? (await readNow(worker)).token, path, side });

test("repo.state reports an operation and stashes, and the fingerprint follows them", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  repo.write("file", "dirty\n");
  repo.git("stash", "push", "--quiet", "-m", "keep");
  const worker = await mount(repo);
  const before = valueOf(await worker.request("repo.state", here));
  expect(before.operation).toBeNull();
  expect(before.stashCount).toBe(1);
  const tips = before.tips;
  try {
    repo.git("merge", "--quiet", "--no-edit", topic);
  } catch {
    // Conflict: Git stops and leaves MERGE_HEAD.
  }
  const merging = valueOf(await worker.request("repo.state", here));
  expect(merging.operation).toMatchObject({ kind: "merge", target: topic });
  expect(merging.tips).toBe(tips);
  expect(valueOf(await worker.request("repo.check", { ...here, fingerprint: before.fingerprint }))).toEqual({
    changed: true,
  });
  repo.git("merge", "--abort");
  repo.git("stash", "drop", "--quiet");
  const after = valueOf(await worker.request("repo.state", here));
  expect(after.stashCount).toBe(0);
  expect(after.fingerprint).not.toBe(before.fingerprint);
});

test("merge fast-forwards, --no-ff makes a merge commit, and an unrelated history is refused", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "merge", commit: topic, head }))).toMatchObject({
    kind: "ready",
    fastForward: true,
  });
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done", commit: topic });

  repo.git("reset", "--quiet", "--hard", head);
  expect(valueOf(await run(worker, "merge", { commit: topic, head, noFf: true }))).toMatchObject({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD^2")).toBe(topic);

  repo.git("switch", "--quiet", "--orphan", "alien");
  repo.write("alien", "x\n");
  repo.git("add", "alien");
  repo.commit("alien");
  const alien = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const alienHead = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "merge", commit: alien, head: alienHead }))).toMatchObject({
    kind: "unrelated",
  });
});

test("rebase, cherry-pick and revert apply the chosen commit, and merge commits need a parent", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toMatchObject({ kind: "done" });
  const picked = repo.git("rev-parse", "HEAD");
  expect(repo.git("log", "-1", "--format=%s")).toBe("topic");
  expect(valueOf(await run(worker, "revert", { commit: picked, head: picked }))).toMatchObject({ kind: "done" });

  repo.git("reset", "--quiet", "--hard", head);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toMatchObject({ kind: "done" });
  expect(repo.git("merge-base", "--is-ancestor", topic, "HEAD")).toBe("");

  repo.git("switch", "--quiet", "-c", "side", "main@{1}");
  repo.write("side", "s\n");
  repo.git("add", "side");
  repo.commit("side");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--no-ff", "--no-edit", "side");
  const merge = repo.git("rev-parse", "HEAD");
  const now = merge;
  expect(valueOf(await review(worker, { action: "pick", commit: merge, head: now }))).toMatchObject({
    kind: "needsParent",
  });
  repo.git("switch", "--quiet", "-c", "onto", head);
  const onto = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "pick", { commit: merge, head: onto, mainline: 1 }))).toMatchObject({
    kind: "done",
  });
});

test("rebase is refused on a detached HEAD, and rebase review names only the connected upstream", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "--detach", head);
  expect(valueOf(await review(worker, { action: "rebase", commit: topic, head }))).toEqual({ kind: "detachedRebase" });
  expect(valueOf(await review(worker, { action: "merge", commit: topic, head }))).toMatchObject({
    kind: "ready",
    detached: true,
  });

  repo.git("switch", "--quiet", "main");
  const preview = valueOf(await review(worker, { action: "rebase", commit: topic, head }));
  expect(preview).toMatchObject({ kind: "ready" });
  expect(preview).not.toHaveProperty("onRemote");

  const origin = repo.path + "-origin.git";
  repo.git("clone", "--quiet", "--bare", repo.path, origin);
  repo.git("remote", "add", "origin", origin);
  repo.git("push", "--quiet", "-u", "origin", "main");
  const connected = valueOf(await review(worker, { action: "rebase", commit: topic, head }));
  expect(connected).toMatchObject({ kind: "ready", onRemote: { name: "origin/main", count: 1 } });
});

test("dirty tracked files, ignored files, identity, config overrides and nothing-to-do leave the files as they are", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.write("file", "dirty\n");
  expect(valueOf(await review(worker, { action: "merge", commit: topic, head }))).toMatchObject({
    kind: "dirty",
    files: ["file"],
  });
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "dirty" });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);

  repo.git("checkout", "--quiet", "--", "file");
  repo.write(".gitignore", "secret.log\n");
  repo.git("add", ".gitignore");
  repo.commit("ignore");
  repo.write("secret.log", "keep\n");
  repo.git("switch", "--quiet", "topic");
  repo.write("secret.log", "theirs\n");
  repo.git("add", "-f", "secret.log");
  repo.git("commit", "--quiet", "-m", "adds ignored");
  const adds = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("secret.log", "keep\n");
  const now = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "merge", commit: adds, head: now }))).toMatchObject({
    kind: "ignored",
    files: ["secret.log"],
  });
  expect(repo.git("status", "--ignored", "--porcelain")).toContain("secret.log");

  repo.git("clean", "--quiet", "-fdx");
  repo.git("config", "merge.ff", "only");
  repo.git("config", "branch.main.mergeOptions", "--no-ff");
  repo.git("config", "rebase.autoStash", "true");
  repo.git("config", "merge.autoStash", "true");
  repo.git("config", "rebase.updateRefs", "true");
  repo.git("config", "rebase.rebaseMerges", "true");
  const diverged = repo.git("rev-parse", "topic");
  const ready = valueOf(await review(worker, { action: "merge", commit: diverged, head: now }));
  expect(ready).toMatchObject({ kind: "ready" });
  expect(valueOf(await run(worker, "merge", { commit: now, head: now }))).toEqual({ kind: "nothing" });

  repo.git("config", "--unset", "user.name");
  repo.git("config", "--unset", "user.email");
  expect(valueOf(await review(worker, { action: "merge", commit: diverged, head: now }))).toEqual({
    kind: "noIdentity",
  });
});

test("untracked files alone do not block a merge", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("scratch", "x\n");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done" });
});

test("a conflicted merge can be continued or aborted, leftover markers are reported, and empty results differ", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "stopped" });
  const read = valueOf(await worker.request("operation.read", here));
  expect(read.summary).toMatchObject({ kind: "merge", conflicts: 1 });
  expect(read.files[0]).toMatchObject({ path: "file", kind: "bothModified" });
  expect(read.ours.name).not.toMatch(/ours|theirs/i);
  expect(read.theirs.name).not.toMatch(/ours|theirs/i);

  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "unresolved" });
  repo.write("file", "<<<<<<< still\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toMatchObject({
    kind: "markers",
    files: ["file"],
  });
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);

  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toEqual({ kind: "stopped" });
  repo.git("checkout", "--quiet", "--theirs", "file");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });

  const picked = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "pick", { commit: topic, head: picked }))).toEqual({ kind: "stopped" });
  expect(valueOf(await worker.request("repo.state", here)).operation).toMatchObject({ kind: "cherryPick" });
  expect(valueOf(await step(worker, "skip"))).toEqual({ kind: "done" });

  const afterSkip = repo.git("rev-parse", "HEAD");
  repo.git("revert", "--no-edit", picked);
  const reverted = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "revert", { commit: picked, head: reverted }))).toEqual({ kind: "nothing" });
  expect(valueOf(await worker.request("repo.state", here)).operation).toBeNull();
  expect(afterSkip).toBe(picked);
});

test("a conflicted rebase or revert can be continued, skipped or aborted", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");

  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await worker.request("operation.read", here)).summary).toMatchObject({ kind: "rebase" });
  repo.git("checkout", "--quiet", "--theirs", "file");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toEqual({
    kind: "done",
  });
  expect(repo.git("log", "-1", "--format=%s")).toBe("main");

  repo.git("reset", "--quiet", "--hard", head);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "skip"))).toEqual({
    kind: "done",
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(topic);

  repo.git("reset", "--quiet", "--hard", head);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "abort"))).toEqual({
    kind: "done",
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(repo.git("status", "--porcelain")).toBe("");

  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const later = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "revert", { commit: head, head: later }))).toEqual({ kind: "stopped" });
  expect(valueOf(await worker.request("operation.read", here)).summary).toMatchObject({ kind: "revert" });
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD")).toBe(later);

  expect(valueOf(await run(worker, "revert", { commit: head, head: later }))).toEqual({ kind: "stopped" });
  repo.git("checkout", "--quiet", "--theirs", "file");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
});

test("a history action does not run when HEAD is no longer the one that was reviewed", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("commit", "--quiet", "--allow-empty", "-m", "moved");
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "moved" });
  expect(repo.git("log", "-1", "--format=%s")).toBe("moved");
});

test("sequencer leftover is read as cherry-pick, and switch or update during a merge is busy", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(valueOf(await worker.request("head.switch", { ...here, target: { kind: "commit", commit: topic } }))).toEqual({
    kind: "busy",
  });
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toEqual({ kind: "busy" });
  expect(valueOf(await worker.request("stash.save", { ...here, message: "", includeUntracked: false }))).toEqual({
    kind: "busy",
  });

  repo.git("merge", "--abort");
  const gitDir = repo.git("rev-parse", "--absolute-git-dir");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(`${gitDir}/sequencer`);
  writeFileSync(`${gitDir}/sequencer/todo`, `pick ${topic} topic\n`);
  expect(valueOf(await worker.request("repo.state", here)).operation).toMatchObject({ kind: "cherryPick" });
});

test("stash save, apply, pop, drop and branch keep the seen index and hash", async () => {
  const repo = repoWith();
  const worker = await mount(repo);
  expect(valueOf(await worker.request("stash.save", { ...here, message: "", includeUntracked: false }))).toEqual({
    kind: "nothing",
  });
  repo.write("file", "dirty\n");
  repo.write("scratch", "u\n");
  expect(
    valueOf(await worker.request("stash.save", { ...here, message: "wip", includeUntracked: false })),
  ).toMatchObject({ kind: "done" });
  expect(repo.git("status", "--porcelain")).toContain("scratch");
  const list = valueOf(await worker.request("stash.list", here));
  expect(list.entries).toHaveLength(1);
  expect(list.entries[0]?.files).toContain("file");
  const seen = { index: list.entries[0]!.index, hash: list.entries[0]!.hash };

  repo.write("file", "other\n");
  expect(
    valueOf(await worker.request("stash.apply", { ...placeOf(repo), ...here, ...seen, drop: false })),
  ).toMatchObject({
    kind: "overlap",
  });
  expect(repo.git("status", "--porcelain")).toContain("file");
  repo.git("checkout", "--quiet", "--", "file");

  expect(
    valueOf(
      await worker.request("stash.apply", { ...placeOf(repo), ...here, index: 0, hash: "0".repeat(40), drop: false }),
    ),
  ).toEqual({
    kind: "moved",
  });
  expect(
    valueOf(await worker.request("stash.apply", { ...placeOf(repo), ...here, ...seen, drop: true })),
  ).toMatchObject({
    kind: "done",
  });
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(0);

  repo.write("file", "again\n");
  valueOf(await worker.request("stash.save", { ...here, message: "again", includeUntracked: false }));
  const again = valueOf(await worker.request("stash.list", here)).entries[0]!;
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: again.index,
        hash: again.hash,
        name: "from-stash",
      }),
    ),
  ).toMatchObject({ kind: "done" });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("from-stash");
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(0);

  repo.write("file", "drop-me\n");
  valueOf(await worker.request("stash.save", { ...here, message: "drop", includeUntracked: false }));
  const drop = valueOf(await worker.request("stash.list", here)).entries[0]!;
  expect(valueOf(await worker.request("stash.drop", { ...here, index: drop.index, hash: drop.hash }))).toMatchObject({
    kind: "done",
  });
});

test("a conflicted stash apply stays as unresolved conflicts and keeps the stash", async () => {
  const repo = repoWith();
  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet", "-m", "s");
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const worker = await mount(repo);
  const entry = valueOf(await worker.request("stash.list", here)).entries[0]!;
  expect(
    valueOf(
      await worker.request("stash.apply", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        drop: true,
      }),
    ),
  ).toEqual({ kind: "stopped", kept: true });
  expect(valueOf(await worker.request("repo.state", here)).operation).toMatchObject({ kind: "conflicts" });
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(1);
  expect(valueOf(await step(worker, "continue"))).toEqual({
    kind: "nothing",
  });
});

test("conflict.open asks Orca to open the file, and a refused open returns the path", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const calls: unknown[] = [];
  const worker = await mount(repo, calls);
  const head = repo.git("rev-parse", "HEAD");
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(valueOf(await worker.request("conflict.open", { ...here, path: "file" }))).toEqual({ kind: "opened" });
  expect(calls).toEqual([{ workspaceId: "w0", path: "file" }]);
  expect(valueOf(await resolve(worker, "file", "ours"))).toMatchObject({
    kind: "stopped",
  });

  const refused = await mount(repo, [], true);
  expect(valueOf(await refused.request("conflict.open", { ...here, path: "file" }))).toMatchObject({
    kind: "refused",
    path: join(repo.path, "file"),
  });
});

test("stash drop stays allowed while a merge is in progress, and stash branch does not", async () => {
  const repo = repoWith();
  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet");
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  valueOf(await run(worker, "merge", { commit: topic, head }));
  const entry = valueOf(await worker.request("stash.list", here)).entries[0]!;
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        name: "x",
      }),
    ),
  ).toEqual({ kind: "busy" });
  expect(valueOf(await worker.request("stash.drop", { ...here, index: entry.index, hash: entry.hash }))).toMatchObject({
    kind: "done",
  });
});

test("rejects invalid history, operation, conflict and stash input", async () => {
  const worker = await mountWorker(main);
  const id = "a".repeat(40);
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["history.review", { action: "merge", commit: id, branch: null }],
    ["history.review", { action: "merge", commit: id, head: id }],
    ["history.review", { action: "squash", commit: id, head: id, branch: null }],
    ["history.merge", { action: "merge", commit: "HEAD", head: id, branch: null }],
    ["history.merge", { action: "merge", commit: id, head: id, branch: "" }],
    ["history.merge", { action: "merge", commit: id, head: id, branch: null, ref: "topic" }],
    ["history.merge", { action: "merge", commit: id, head: id, branch: null, noFf: "yes" }],
    ["history.pick", { action: "pick", commit: id, head: id, branch: null, mainline: 3 }],
    ["operation.continue", { token: "t", confirmMarkers: false }],
    ["operation.continue", { token: "t", restage: false }],
    ["operation.skip", { head: id }],
    ["conflict.resolve", { path: "file" }],
    ["conflict.resolve", { token: "t", path: "../file" }],
    ["conflict.resolve", { token: "t", path: "/tmp/file" }],
    ["conflict.resolve", { token: "t", path: "file", side: "both" }],
    ["conflict.open", { path: "a/../../b" }],
    ["stash.save", { message: "wip" }],
    ["stash.save", { message: 1, includeUntracked: false }],
    ["stash.apply", { index: 0, hash: id, head: id, branch: null }],
    ["stash.apply", { index: 0, hash: id, head: "HEAD", branch: null, drop: false }],
    ["stash.apply", { index: 0, hash: id, head: id, branch: "", drop: false }],
    ["stash.drop", { index: -1, hash: id }],
    ["stash.branch", { index: 0, hash: id, head: id, branch: null, name: "" }],
    ["stash.branch", { index: 0, hash: id, name: "from" }],
  ];
  for (const [name, input] of wrong) {
    const request = worker.request(name, { workspaceId: "w0", ...input } as never);
    await expect(request, JSON.stringify([name, input])).rejects.toMatchObject({ code: "invalid_params" });
  }
});

test("rebase review reports flatten and nothing-to-do, revert of a merge needs a parent, and unrelated merge fails", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "rebase", commit: head, head }))).toEqual({ kind: "nothing" });
  expect(valueOf(await run(worker, "rebase", { commit: head, head }))).toEqual({ kind: "nothing" });
  expect(valueOf(await run(worker, "rebase", { commit: topic, head: topic }))).toEqual({ kind: "moved" });

  repo.git("switch", "--quiet", "-c", "side", "main@{1}");
  repo.write("side", "s\n");
  repo.git("add", "side");
  repo.commit("side");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--no-ff", "--no-edit", "side");
  const merge = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "rebase", commit: topic, head: merge }))).toMatchObject({
    kind: "ready",
    flattensMerges: 1,
  });
  expect(valueOf(await review(worker, { action: "revert", commit: merge, head: merge }))).toMatchObject({
    kind: "needsParent",
  });
  expect(valueOf(await run(worker, "revert", { commit: merge, head: merge }))).toMatchObject({ kind: "needsParent" });

  repo.git("switch", "--quiet", "--orphan", "alien");
  repo.write("alien", "x\n");
  repo.git("add", "alien");
  repo.commit("alien");
  const alien = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const now = repo.git("rev-parse", "HEAD");
  expect(await run(worker, "merge", { commit: alien, head: now })).toMatchObject({
    ok: false,
    error: { code: "git_failed" },
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(now);
});

test("continue confirms leftover markers, skip is only for rebase pick and revert, and a moved HEAD is refused", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "skip"))).toEqual({ kind: "nothing" });
  repo.write("file", "resolved\n<<<<<<< leftover\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toMatchObject({ kind: "markers" });
  expect(valueOf(await step(worker, "continue", { confirmMarkers: true }))).toEqual({
    kind: "done",
  });
  expect(repo.git("log", "-1", "--format=%s")).toMatch(/Merge/);

  repo.git("reset", "--quiet", "--hard", head);
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "continue", { token: "other" }))).toEqual({ kind: "moved" });
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);

  expect(valueOf(await run(worker, "revert", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "skip"))).toEqual({ kind: "done" });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "nothing" });
});

test("conflict resolve can take theirs, mark a file resolved, keep or delete a deleted file, and report a moved path", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(valueOf(await resolve(worker, "missing"))).toEqual({ kind: "moved" });
  expect(valueOf(await resolve(worker, "file", "theirs"))).toMatchObject({
    kind: "stopped",
  });
  expect(repo.git("show", ":file")).toBe("topic");
  repo.git("merge", "--abort");

  valueOf(await run(worker, "merge", { commit: topic, head }));
  repo.write("file", "both\n");
  expect(valueOf(await resolve(worker, "file"))).toMatchObject({
    kind: "stopped",
  });
  expect(valueOf(await worker.request("operation.read", here)).files).toEqual([]);
  repo.git("merge", "--abort");

  repo.git("switch", "--quiet", "-c", "gone");
  repo.git("rm", "--quiet", "file");
  repo.git("commit", "--quiet", "-m", "delete");
  const gone = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "kept\n");
  repo.git("commit", "--quiet", "-am", "kept");
  const keptHead = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: gone, head: keptHead }))).toEqual({ kind: "stopped" });
  expect(valueOf(await worker.request("operation.read", here)).files[0]).toMatchObject({
    path: "file",
    kind: "deletedByThem",
  });
  expect(valueOf(await resolve(worker, "file", "keep"))).toMatchObject({
    kind: "stopped",
  });
  expect(repo.git("show", ":file")).toBe("kept");
  repo.git("merge", "--abort");

  expect(valueOf(await run(worker, "merge", { commit: gone, head: keptHead }))).toEqual({ kind: "stopped" });
  expect(valueOf(await resolve(worker, "file", "delete"))).toMatchObject({
    kind: "stopped",
  });
  expect(repo.git("ls-files", "file")).toBe("");
});

test("stash.list reports the message and branch the stash was saved with", async () => {
  const repo = repoWith();
  const worker = await mount(repo);
  repo.write("file", "dirty\n");
  valueOf(await worker.request("stash.save", { ...here, message: "all", includeUntracked: false }));
  const entry = valueOf(await worker.request("stash.list", here)).entries[0]!;
  // The message and the branch are in the list of stashes, not in the commit of a stash.
  expect(entry.message).toContain("all");
  expect(entry.branch).toBe("main");
  expect(entry.base).toEqual({ hash: repo.git("rev-parse", "HEAD"), subject: repo.git("log", "-1", "--format=%s") });

  repo.git("checkout", "--quiet", "--detach");
  repo.write("file", "detached\n");
  repo.git("stash", "push", "--quiet");
  const [detached, earlier] = valueOf(await worker.request("stash.list", here)).entries;
  expect(detached).toMatchObject({ index: 0, branch: null, message: expect.stringMatching(/^WIP on /) });
  expect(earlier).toEqual({ ...entry, index: 1 });
});

test("stash can include untracked files, apply without dropping, and refuse a moved or busy stash", async () => {
  const repo = repoWith();
  const worker = await mount(repo);
  repo.write("file", "dirty\n");
  repo.write("scratch", "u\n");
  expect(
    valueOf(await worker.request("stash.save", { ...here, message: "all", includeUntracked: true })),
  ).toMatchObject({ kind: "done" });
  expect(repo.git("status", "--porcelain")).toBe("");
  const list = valueOf(await worker.request("stash.list", here));
  expect(list.entries[0]?.files).toEqual(expect.arrayContaining(["file", "scratch"]));
  const seen = { index: list.entries[0]!.index, hash: list.entries[0]!.hash };
  expect(
    valueOf(await worker.request("stash.apply", { ...placeOf(repo), ...here, ...seen, drop: false })),
  ).toMatchObject({
    kind: "done",
  });
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(1);
  expect(repo.git("status", "--porcelain")).toContain("scratch");

  repo.git("stash", "push", "--quiet", "--include-untracked");
  const again = valueOf(await worker.request("stash.list", here)).entries[0]!;
  repo.git("stash", "drop", "--quiet");
  expect(valueOf(await worker.request("stash.drop", { ...here, index: again.index, hash: again.hash }))).toEqual({
    kind: "moved",
  });
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: again.index,
        hash: again.hash,
        name: "from",
      }),
    ),
  ).toEqual({ kind: "moved" });

  repo.write("file", "again\n");
  valueOf(await worker.request("stash.save", { ...here, message: "busy", includeUntracked: false }));
  const busy = valueOf(await worker.request("stash.list", here)).entries[0]!;
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const head = repo.git("rev-parse", "HEAD");
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(
    valueOf(
      await worker.request("stash.apply", {
        ...placeOf(repo),
        ...here,
        index: busy.index,
        hash: busy.hash,
        drop: false,
      }),
    ),
  ).toEqual({ kind: "busy" });
});

test("resolving the last stash conflict ends the unresolved state and keeps the stash", async () => {
  const repo = repoWith();
  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet", "-m", "s");
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const worker = await mount(repo);
  const entry = valueOf(await worker.request("stash.list", here)).entries[0]!;
  expect(
    valueOf(
      await worker.request("stash.apply", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        drop: true,
      }),
    ),
  ).toEqual({ kind: "stopped", kept: true });
  const before = valueOf(await worker.request("repo.state", here)).fingerprint;
  repo.write("file", "fixed\n");
  expect(valueOf(await resolve(worker, "file"))).toEqual({ kind: "done" });
  expect(valueOf(await worker.request("repo.state", here)).operation).toBeNull();
  expect(valueOf(await worker.request("repo.state", here)).fingerprint).not.toBe(before);
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(1);
});

test("am, bisect, apply-backend rebase and sequencer revert are read from this worktree", async () => {
  const repo = repoWith();
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  const first = repo.git("rev-parse", "HEAD~1");
  const worker = await mount(repo);
  repo.git("bisect", "start", "HEAD", first);
  expect(valueOf(await worker.request("repo.state", here)).operation).toEqual({ kind: "bisect" });
  expect(valueOf(await worker.request("head.switch", { ...here, target: { kind: "commit", commit: first } }))).toEqual({
    kind: "busy",
  });
  repo.git("bisect", "reset");

  const gitDir = repo.git("rev-parse", "--absolute-git-dir");
  mkdirSync(`${gitDir}/rebase-apply`);
  writeFileSync(`${gitDir}/rebase-apply/applying`, "");
  writeFileSync(`${gitDir}/rebase-apply/next`, "1\n");
  expect(valueOf(await worker.request("repo.state", here)).operation).toEqual({ kind: "am" });
  rmSync(`${gitDir}/rebase-apply`, { recursive: true, force: true });

  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const ours = repo.git("rev-parse", "HEAD");
  expect(() => repo.git("rebase", "--apply", topic)).toThrow();
  expect(valueOf(await worker.request("operation.read", here)).summary).toMatchObject({ kind: "rebase" });
  expect(valueOf(await worker.request("operation.read", here)).current).toMatchObject({ hash: ours });
  repo.git("rebase", "--abort");

  mkdirSync(`${gitDir}/sequencer`);
  writeFileSync(`${gitDir}/sequencer/todo`, `revert ${topic} topic\n`);
  // The first command of the list can be a commit that is made already, so none is named.
  expect(valueOf(await worker.request("repo.state", here)).operation).toMatchObject({ kind: "revert", commit: "" });
  expect(await readNow(worker)).not.toHaveProperty("current");
  expect(await step(worker, "skip")).toMatchObject({ ok: false, error: { code: "git_failed" } });
});

test("a linked worktree reports its own operation, and the fingerprint follows resolved conflict paths", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const linkedPath = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", linkedPath, "main");
  const linked = openTestRepo(linkedPath);
  try {
    linked.git("merge", "--quiet", "--no-edit", topic);
  } catch {
    // Conflict in the linked worktree only.
  }
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.list": {
          workspaces: [
            { id: "w0", kind: "worktree", name: "w0", branch: "main", path: repo.path, hostId: "local" },
            { id: "w1", kind: "worktree", name: "w1", branch: null, path: linkedPath, hostId: "local" },
          ],
          truncated: false,
        },
      },
    }),
  });
  expect(valueOf(await worker.request("repo.state", here)).operation).toBeNull();
  const there = valueOf(await worker.request("repo.state", { workspaceId: "w1" }));
  expect(there.operation).toMatchObject({ kind: "merge", target: topic, conflicts: 1 });
  const read = valueOf(await worker.request("operation.read", { workspaceId: "w1" }));
  expect(read.files[0]).toMatchObject({ path: "file", kind: "bothModified" });
  linked.git("checkout", "--quiet", "--ours", "file");
  linked.git("add", "file");
  const after = valueOf(await worker.request("repo.state", { workspaceId: "w1" }));
  expect(after.operation).toMatchObject({ kind: "merge", conflicts: 0 });
  expect(after.fingerprint).not.toBe(there.fingerprint);
});

test("an unborn HEAD, a missing commit and an empty stash list leave the repository as it is", async () => {
  const empty = initRepo();
  empty.git("config", "user.name", "Ada");
  empty.git("config", "user.email", "ada@example.com");
  const unborn = await mount(empty);
  const fake = "a".repeat(40);
  expect(valueOf(await review(unborn, { action: "merge", commit: fake, head: fake }))).toEqual({ kind: "moved" });
  expect(valueOf(await unborn.request("stash.list", here))).toEqual({ entries: [] });
  expect(valueOf(await unborn.request("operation.read", here)).summary).toBeNull();

  const repo = repoWith();
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await review(worker, { action: "merge", commit: fake, head }))).toEqual({ kind: "moved" });
  expect(valueOf(await run(worker, "merge", { commit: fake, head }))).toEqual({ kind: "moved" });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
});

test("a detached HEAD can merge, a cherry-pick can be aborted, and rebase reports ignored files", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "--detach", head);
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done" });
  expect(repo.git("merge-base", "--is-ancestor", topic, "HEAD")).toBe("");
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");

  repo.git("switch", "--quiet", "main");
  repo.git("reset", "--quiet", "--hard", head);
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const ours = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "topic");
  repo.write("file", "topic-again\n");
  repo.git("commit", "--quiet", "-am", "topic again");
  const theirs = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  expect(valueOf(await run(worker, "pick", { commit: theirs, head: ours }))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD")).toBe(ours);

  repo.write(".gitignore", "secret.log\n");
  repo.git("add", ".gitignore");
  repo.commit("ignore");
  repo.write("secret.log", "keep\n");
  repo.git("switch", "--quiet", "topic");
  repo.write("secret.log", "theirs\n");
  repo.git("add", "-f", "secret.log");
  repo.git("commit", "--quiet", "-m", "adds ignored");
  const adds = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("secret.log", "keep\n");
  const now = repo.git("rev-parse", "HEAD");
  for (const action of ["rebase", "pick"] as const) {
    expect(valueOf(await review(worker, { action, commit: adds, head: now }))).toMatchObject({
      kind: "ignored",
      files: ["secret.log"],
    });
  }
});

test("keep restores a file we deleted, and marking a deleted conflict resolved removes it", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.git("rm", "--quiet", "file");
  repo.git("commit", "--quiet", "-m", "delete");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect(valueOf(await worker.request("operation.read", here)).files[0]).toMatchObject({
    path: "file",
    kind: "deletedByUs",
  });
  expect(valueOf(await resolve(worker, "file", "keep"))).toMatchObject({
    kind: "stopped",
  });
  expect(repo.git("show", ":file")).toBe("topic");
  repo.git("merge", "--abort");

  repo.write("file", "main\n");
  repo.git("add", "file");
  repo.commit("restore");
  repo.write("file", "ours\n");
  repo.git("commit", "--quiet", "-am", "ours");
  const ours = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: topic, head: ours }))).toEqual({ kind: "stopped" });
  rmSync(`${repo.path}/file`);
  expect(valueOf(await resolve(worker, "file"))).toMatchObject({
    kind: "stopped",
  });
  expect(repo.git("ls-files", "file")).toBe("");
});

test("stash save ignores untracked files unless asked, and a dirty overlap does not start a stash branch", async () => {
  const repo = repoWith();
  const worker = await mount(repo);
  repo.write("scratch", "u\n");
  expect(valueOf(await worker.request("stash.save", { ...here, message: "", includeUntracked: false }))).toEqual({
    kind: "nothing",
  });
  expect(repo.git("status", "--porcelain")).toContain("scratch");

  repo.write("file", "stashed\n");
  valueOf(await worker.request("stash.save", { ...here, message: "s", includeUntracked: true }));
  repo.write("file", "dirty\n");
  const entry = valueOf(await worker.request("stash.list", here)).entries[0]!;
  // Refused before `git stash branch`, which would create and switch to the branch and only then refuse.
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        name: "from",
      }),
    ),
  ).toMatchObject({ kind: "overlap", files: ["file"] });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(repo.git("branch", "--list", "from")).toBe("");
  expect(valueOf(await worker.request("stash.list", here)).entries).toHaveLength(1);

  repo.git("checkout", "--quiet", "--", "file");
  repo.write("scratch", "again\n");
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        name: "from",
      }),
    ),
  ).toMatchObject({ kind: "overlap", files: ["scratch"] });
  expect(repo.git("branch", "--list", "from")).toBe("");

  rmSync(join(repo.path, "scratch"));
  repo.write("other", "o\n");
  repo.git("add", "other");
  repo.commit("other");
  repo.write("other", "dirty\n");
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: entry.index,
        hash: entry.hash,
        name: "from",
      }),
    ),
  ).toMatchObject({ kind: "overlap", files: ["other"] });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  repo.git("reset", "--quiet", "--hard", "HEAD~1");

  repo.write("file", "staged\n");
  repo.git("add", "file");
  repo.git("stash", "push", "--quiet");
  const staged = valueOf(await worker.request("stash.list", here)).entries[0]!;
  repo.write("new", "n\n");
  repo.git("add", "new");
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: staged.index,
        hash: staged.hash,
        name: "from",
      }),
    ),
  ).toMatchObject({ kind: "overlap", files: ["new"] });
  expect(repo.git("branch", "--list", "from")).toBe("");

  repo.git("reset", "--quiet");
  expect(
    valueOf(
      await worker.request("stash.branch", {
        ...placeOf(repo),
        ...here,
        index: staged.index,
        hash: staged.hash,
        name: "from",
      }),
    ),
  ).toMatchObject({ kind: "done" });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("from");
});

test("a revert that cannot be signed reports the failure", async () => {
  const repo = repoWith();
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("config", "commit.gpgsign", "true");
  repo.git("config", "gpg.program", "false");
  const worker = await mount(repo);
  // A failed revert that leaves no operation is nothing to do only when it was empty.
  expect(await run(worker, "revert", { commit: head, head })).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: expect.stringContaining("failed to write commit object") },
  });

  repo.git("reset", "--quiet", "--hard");
  writeFileSync(join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock"), "");
  expect(await run(worker, "revert", { commit: head, head })).toMatchObject({
    ok: false,
    error: { code: "repo_locked" },
  });
});

test("ignored files stop a cherry-pick of a merge commit", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "side");
  repo.write("secret.log", "side\n");
  repo.git("add", "secret.log");
  repo.commit("side");
  repo.git("switch", "--quiet", "main");
  repo.write("other", "main\n");
  repo.git("add", "other");
  repo.commit("main");
  repo.git("merge", "--quiet", "--no-ff", "--no-edit", "side");
  const merge = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "-c", "onto", "HEAD^1");
  repo.write(".gitignore", "secret.log\n");
  repo.git("add", ".gitignore");
  repo.commit("ignore");
  repo.write("secret.log", "keep\n");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  // The paths that a merge commit writes are seen from the chosen parent.
  expect(valueOf(await review(worker, { action: "pick", commit: merge, head, mainline: 1 }))).toMatchObject({
    kind: "ignored",
    files: ["secret.log"],
  });
  expect(valueOf(await review(worker, { action: "revert", commit: merge, head, mainline: 1 }))).toMatchObject({
    kind: "ignored",
    files: ["secret.log"],
  });
  // From the second parent, the merge only adds `other`.
  expect(valueOf(await review(worker, { action: "pick", commit: merge, head, mainline: 2 }))).toMatchObject({
    kind: "ready",
  });
});

test("ignored files stop a cherry-pick of a root commit", async () => {
  const repo = repoWith({ ".gitignore": "secret.log\n" });
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "--orphan", "alien");
  repo.write("secret.log", "alien\n");
  repo.git("add", "-f", "secret.log");
  const alien = repo.commit("alien");
  repo.git("switch", "--quiet", "main");
  repo.write("secret.log", "keep\n");
  const worker = await mount(repo);
  // The paths of a root commit are seen too.
  expect(valueOf(await review(worker, { action: "pick", commit: alien, head }))).toMatchObject({
    kind: "ignored",
    files: ["secret.log"],
  });
  expect(valueOf(await review(worker, { action: "revert", commit: alien, head }))).toMatchObject({
    kind: "ignored",
    files: ["secret.log"],
  });
});

test("stash.list keeps each stash's hash, time, message and branch together", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "feature/x");
  const base = repo.git("rev-parse", "--short", "HEAD");
  repo.write("file", "a\n");
  repo.gitWith({ date: 1_900_000_000 }, "stash", "push", "--quiet");
  const first = repo.git("rev-parse", "stash@{0}");
  repo.write("file", "b\n");
  repo.gitWith({ date: 1_900_000_060 }, "stash", "push", "--quiet", "-m", "note: later");
  const second = repo.git("rev-parse", "stash@{0}");
  repo.write("file", "c\n");
  const stored = repo.gitWith({ date: 1_900_000_120 }, "stash", "create");
  repo.git("stash", "store", "-m", "custom", stored);
  repo.git("checkout", "--quiet", "--", "file");
  repo.git("checkout", "--quiet", "--detach");
  repo.write("file", "d\n");
  repo.gitWith({ date: 1_900_000_180 }, "stash", "push", "--quiet", "-m", "loose");
  const detached = repo.git("rev-parse", "stash@{0}");

  const worker = await mount(repo);
  const { entries } = valueOf(await worker.request("stash.list", here));
  expect(entries.map(({ index, hash, at, message, branch }) => ({ index, hash, at, message, branch }))).toEqual([
    { index: 0, hash: detached, at: 1_900_000_180, message: "On (no branch): loose", branch: null },
    { index: 1, hash: stored, at: 1_900_000_120, message: "custom", branch: null },
    { index: 2, hash: second, at: 1_900_000_060, message: "On feature/x: note: later", branch: "feature/x" },
    { index: 3, hash: first, at: 1_900_000_000, message: `WIP on feature/x: ${base} first`, branch: "feature/x" },
  ]);
});

const branchFrom = (worker: TestWorker, repo: TestRepo, index = 0) =>
  worker.request("stash.branch", {
    ...placeOf(repo),
    ...here,
    index,
    hash: repo.git("rev-parse", `stash@{${index}}`),
    name: "from",
  });

test.each<[string, (repo: TestRepo) => void, (repo: TestRepo) => void, string]>([
  [
    "an untracked file where the stash adds one",
    (repo) => {
      repo.write("added", "s\n");
      repo.git("add", "added");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => repo.write("added", "mine\n"),
    "added",
  ],
  [
    "a staged file where the stash restores an untracked one",
    (repo) => {
      repo.write("loose", "s\n");
      repo.git("stash", "push", "--quiet", "--include-untracked");
    },
    (repo) => {
      repo.write("loose", "mine\n");
      repo.git("add", "loose");
    },
    "loose",
  ],
  [
    "a folder where the stash restores an untracked file",
    (repo) => {
      repo.write("loose", "s\n");
      repo.git("stash", "push", "--quiet", "--include-untracked");
    },
    (repo) => {
      mkdirSync(join(repo.path, "loose"));
      repo.write("loose/inside", "mine\n");
    },
    "loose/inside",
  ],
  [
    "a file where the stash restores an untracked folder",
    (repo) => {
      mkdirSync(join(repo.path, "folder"));
      repo.write("folder/inside", "s\n");
      repo.git("stash", "push", "--quiet", "--include-untracked");
    },
    (repo) => repo.write("folder", "mine\n"),
    "folder",
  ],
  [
    "an ignored file where the stash restores an untracked one",
    (repo) => {
      repo.write("loose", "s\n");
      repo.git("stash", "push", "--quiet", "--include-untracked");
    },
    (repo) => {
      const exclude = join(repo.git("rev-parse", "--absolute-git-dir"), "exclude");
      writeFileSync(exclude, "loose\n");
      repo.git("config", "core.excludesFile", exclude);
      repo.write("loose", "mine\n");
    },
    "loose",
  ],
  [
    "an announced file where one was deleted",
    (repo) => {
      repo.write("other", "o\n");
      repo.git("add", "other");
      repo.commit("other");
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => {
      repo.git("rm", "--quiet", "other");
      repo.write("other", "mine\n");
      repo.git("add", "--intent-to-add", "other");
    },
    "other",
  ],
  [
    "an announced file anywhere",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => {
      repo.write("announced", "mine\n");
      repo.git("add", "--intent-to-add", "announced");
    },
    "announced",
  ],
  [
    "a change of a file that only the index of the stash changes",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("add", "file");
      repo.write("file", "one\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => repo.write("file", "mine\n"),
    "file",
  ],
  [
    "a change of a file that the stash deletes",
    (repo) => {
      rmSync(join(repo.path, "file"));
      repo.git("stash", "push", "--quiet");
    },
    (repo) => repo.write("file", "mine\n"),
    "file",
  ],
])("a stash branch is refused before it starts by %s", async (_case, stash, change, inTheWay) => {
  const repo = repoWith();
  stash(repo);
  change(repo);
  const before = repo.git("status", "--porcelain", "--untracked-files=all");
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "overlap", files: [inTheWay] });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(repo.git("branch", "--list", "from")).toBe("");
  expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(before);
  expect(repo.git("stash", "list")).not.toBe("");
});

test.each<[string, (repo: TestRepo) => void, (repo: TestRepo) => void]>([
  [
    "a change of another file",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => repo.write("other", "mine\n"),
  ],
  [
    "a staged change of another file",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => {
      repo.write("other", "mine\n");
      repo.git("add", "other");
    },
  ],
  [
    "a file that was deleted from the worktree",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => rmSync(join(repo.path, "file")),
  ],
  [
    "an untracked file that the stash deletes too",
    (repo) => {
      rmSync(join(repo.path, "file"));
      repo.git("stash", "push", "--quiet");
    },
    (repo) => repo.git("rm", "--quiet", "--cached", "file"),
  ],
  [
    "an announced file when the stash has staged changes",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("add", "file");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => {
      repo.write("announced", "mine\n");
      repo.git("add", "--intent-to-add", "announced");
    },
  ],
])("a stash branch starts beside %s", async (_case, stash, change) => {
  const repo = repoWith({ file: "one\n", other: "two\n" });
  stash(repo);
  change(repo);
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("from");
  expect(repo.git("stash", "list")).toBe("");
});

test("a stash branch looks at the chosen stash and cuts a long list of files in the way", async () => {
  const names = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, index) => `f${index}`);
  const repo = repoWith(Object.fromEntries(names.map((name) => [name, "one\n"])));
  for (const name of names) repo.write(name, "s\n");
  repo.git("stash", "push", "--quiet");
  repo.write("f0", "newer\n");
  repo.git("stash", "push", "--quiet");
  for (const name of names) repo.write(name, "mine\n");
  const worker = await mount(repo);
  const result = valueOf(await branchFrom(worker, repo, 1));
  expect(result).toMatchObject({ kind: "overlap", filesTruncated: true });
  expect(result.kind === "overlap" && result.files).toHaveLength(MAX_CHANGED_FILES);
  expect(valueOf(await branchFrom(worker, repo, 0))).toEqual({ kind: "overlap", files: ["f0"] });
});

test("a stash branch that fails after the branch was made is not told as an overlap", async () => {
  const repo = repoWith();
  repo.write("file", "s\n");
  repo.git("stash", "push", "--quiet");
  // Git's own words for files in the way, said by a hook once the new branch is there.
  const hook = join(repo.git("rev-parse", "--absolute-git-dir"), "hooks", "post-checkout");
  // Without templates, as some installs of Git are, there is no folder for hooks.
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(
    hook,
    "#!/bin/sh\nprintf 'error: The following untracked working tree files would be overwritten by checkout:\\n\\tfile\\nAborting\\n' >&2\nexit 1\n",
    { mode: 0o755 },
  );
  const worker = await mount(repo);
  expect(await branchFrom(worker, repo)).toMatchObject({ ok: false, error: { code: "git_failed" } });
  expect(repo.git("branch", "--list", "from")).not.toBe("");
  expect(repo.git("stash", "list")).not.toBe("");
});

test("a stash branch stops at a conflict with a staged change and keeps the stash", async () => {
  const repo = repoWith();
  repo.write("file", "s\n");
  repo.git("stash", "push", "--quiet");
  repo.write("file", "mine\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "stopped", kept: true });
  expect(repo.git("stash", "list")).not.toBe("");
});

test("a renamed and changed file stops a stash branch before it starts", async () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");
  const repo = repoWith({ file: lines });
  repo.write("file", `${lines}stashed\n`);
  repo.git("stash", "push", "--quiet");
  repo.git("mv", "file", "renamed");
  repo.write("renamed", `${lines}mine\n`);
  const worker = await mount(repo);
  // A renamed file is compared with the stashed one, so nothing is switched.
  const result = await branchFrom(worker, repo);
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(repo.git("branch", "--list", "from")).toBe("");
  expect(result).toMatchObject({ ok: true, value: { kind: "overlap", files: ["renamed"] } });

  repo.git("checkout", "--quiet", "--", "renamed");
  repo.write("file", "mine\n");
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("from");
});

/** Everything that a refused stash action has to leave alone. */
function everythingIn(repo: TestRepo) {
  const files = readdirSync(repo.path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(repo.path, ".git")))
    .sort();
  return {
    files: Object.fromEntries(files.map((path) => [relative(repo.path, path), readFileSync(path, "utf8")])),
    status: repo.git("status", "--porcelain", "--untracked-files=all", "--ignored"),
    head: repo.git("rev-parse", "--abbrev-ref", "HEAD"),
    branches: repo.git("branch", "--list"),
    stashes: repo.git("stash", "list", "--format=%H"),
  };
}

function ignore(repo: TestRepo, pattern: string) {
  const exclude = join(repo.git("rev-parse", "--absolute-git-dir"), "exclude");
  writeFileSync(exclude, `${pattern}\n`);
  repo.git("config", "core.excludesFile", exclude);
}

const stashAll = (repo: TestRepo) => repo.git("stash", "push", "--quiet", "--include-untracked");

/** A stash with a change of `file` and the untracked file `loose`. */
function stashBoth(repo: TestRepo) {
  repo.write("file", "s\n");
  repo.write("loose", "s\n");
  stashAll(repo);
}

function stashAdded(repo: TestRepo) {
  repo.write("added", "s\n");
  repo.git("add", "added");
  repo.git("stash", "push", "--quiet");
}

const applyFrom = (worker: TestWorker, repo: TestRepo, drop: boolean) =>
  worker.request("stash.apply", {
    ...placeOf(repo),
    ...here,
    index: 0,
    hash: repo.git("rev-parse", "stash@{0}"),
    drop,
  });

// Git would change tracked files, untracked ones or an ignored one before it refuses, so none of these starts.
const APPLY_OVERLAPS: [string, (repo: TestRepo) => void, (repo: TestRepo) => void, string][] = [
  ["an untracked file in the way of a restored one", stashBoth, (repo) => repo.write("loose", "mine\n"), "loose"],
  [
    "an ignored file in the way of a restored one",
    stashBoth,
    (repo) => {
      ignore(repo, "loose");
      repo.write("loose", "mine\n");
    },
    "loose",
  ],
  [
    "a committed file in the way of a restored one",
    stashBoth,
    (repo) => {
      repo.write("loose", "mine\n");
      repo.git("add", "loose");
      repo.commit("loose");
    },
    "loose",
  ],
  [
    "a folder in the way of a restored file",
    stashBoth,
    (repo) => {
      mkdirSync(join(repo.path, "loose"));
      repo.write("loose/inside", "mine\n");
    },
    "loose/inside",
  ],
  [
    "a file in the way of a restored folder",
    (repo) => {
      repo.write("file", "s\n");
      mkdirSync(join(repo.path, "folder"));
      repo.write("folder/inside", "s\n");
      stashAll(repo);
    },
    (repo) => repo.write("folder", "mine\n"),
    "folder",
  ],
  ["a changed file, without restoring the untracked one", stashBoth, (repo) => repo.write("file", "mine\n"), "file"],
  ["an untracked file in the way of an added one", stashAdded, (repo) => repo.write("added", "mine\n"), "added"],
  [
    "an ignored file in the way of an added one",
    stashAdded,
    (repo) => {
      ignore(repo, "added");
      repo.write("added", "mine\n");
    },
    "added",
  ],
];

test.each(
  APPLY_OVERLAPS.flatMap((row) => [false, true].map((drop) => [drop ? "pop" : "apply", ...row, drop] as const)),
)("a stash %s changes nothing at %s", async (_action, _case, stash, change, inTheWay, drop) => {
  const repo = repoWith();
  stash(repo);
  change(repo);
  const before = everythingIn(repo);
  const worker = await mount(repo);
  const result = await applyFrom(worker, repo, drop);
  expect(everythingIn(repo)).toEqual(before);
  expect(result).toEqual({ ok: true, value: { kind: "overlap", files: [inTheWay] } });
});

test("a stash with an untracked file is applied beside other untracked, ignored and changed files", async () => {
  const repo = repoWith({ file: "one\n", other: "two\n" });
  stashBoth(repo);
  ignore(repo, "*.log");
  repo.write("loose.log", "mine\n");
  repo.write("loose2", "mine\n");
  repo.write("other", "mine\n");
  const worker = await mount(repo);
  expect(valueOf(await applyFrom(worker, repo, true))).toEqual({ kind: "done" });
  expect(everythingIn(repo)).toMatchObject({
    files: { file: "s\n", loose: "s\n", "loose.log": "mine\n", loose2: "mine\n", other: "mine\n" },
    stashes: "",
  });
});

// Git would overwrite ignored files without a word.
test.each<[string, (repo: TestRepo) => void, (repo: TestRepo) => void, string]>([
  [
    "a file that the stash adds",
    stashAdded,
    (repo) => {
      ignore(repo, "added");
      repo.write("added", "mine\n");
    },
    "added",
  ],
  [
    "a file of the commit that the branch starts at",
    (repo) => {
      repo.write("file", "s\n");
      repo.git("stash", "push", "--quiet");
    },
    (repo) => {
      repo.git("rm", "--quiet", "other");
      repo.commit("remove");
      ignore(repo, "other");
      repo.write("other", "mine\n");
    },
    "other",
  ],
])("a stash branch does not overwrite an ignored file with %s", async (_case, stash, change, inTheWay) => {
  const repo = repoWith({ file: "one\n", other: "two\n" });
  stash(repo);
  change(repo);
  const before = everythingIn(repo);
  const worker = await mount(repo);
  const result = await branchFrom(worker, repo);
  expect(everythingIn(repo)).toEqual(before);
  expect(result).toEqual({ ok: true, value: { kind: "overlap", files: [inTheWay] } });
});

// The branch is not made when one of these is in the way.
test.each<[string, (repo: TestRepo) => void, (repo: TestRepo) => void, string]>([
  ["an empty folder", stashBoth, (repo) => mkdirSync(join(repo.path, "loose")), "loose"],
  [
    "a change that git status is told not to look for",
    stashBoth,
    (repo) => {
      repo.git("update-index", "--skip-worktree", "file");
      repo.write("file", "mine\n");
    },
    "file",
  ],
])("a stash branch does not start halfway at %s", async (_case, stash, change, inTheWay) => {
  const repo = repoWith();
  stash(repo);
  change(repo);
  const before = everythingIn(repo);
  const worker = await mount(repo);
  const result = await branchFrom(worker, repo);
  expect(everythingIn(repo)).toEqual(before);
  expect(result).toEqual({ ok: true, value: { kind: "overlap", files: [inTheWay] } });
});

// Only macOS takes both names for the same file.
test.runIf(process.platform === "darwin").each<[string, (repo: TestRepo) => void, string, string]>([
  ["a restored file", stashBoth, "loose", "Loose"],
  ["an added file", stashAdded, "added", "Added"],
])(
  "a stash branch does not start halfway at a file with the name of %s in another case",
  async (_case, stash, name, other) => {
    const repo = repoWith();
    stash(repo);
    repo.write(other, "mine\n");
    const before = everythingIn(repo);
    const worker = await mount(repo);
    const result = await branchFrom(worker, repo);
    expect(everythingIn(repo)).toEqual(before);
    expect(result).toMatchObject({
      ok: true,
      value: { kind: "overlap", files: [expect.stringMatching(new RegExp(name, "i"))] },
    });
  },
);

test("an untracked file in the way of the commit that a stash branch starts at stops it", async () => {
  const repo = repoWith({ file: "one\n", other: "two\n" });
  repo.write("file", "s\n");
  repo.git("stash", "push", "--quiet");
  repo.git("rm", "--quiet", "other");
  repo.commit("remove");
  repo.write("other", "mine\n");
  const before = everythingIn(repo);
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "overlap", files: ["other"] });
  expect(everythingIn(repo)).toEqual(before);
});

test("a stash branch restores an untracked file that was committed later", async () => {
  const repo = repoWith();
  stashBoth(repo);
  repo.write("loose", "committed\n");
  repo.git("add", "loose");
  repo.commit("loose");
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "done" });
  expect(everythingIn(repo)).toMatchObject({ files: { file: "s\n", loose: "s\n" }, head: "from", stashes: "" });
});

test("a revert that a hook or an untracked file stops reports the failure, and an empty one is nothing to do", async () => {
  const repo = repoWith({ file: "one\n", gone: "g\n" });
  const worker = await mount(repo);
  const empty = repo.commit("empty");
  expect(valueOf(await run(worker, "revert", { commit: empty, head: empty }))).toEqual({ kind: "nothing" });
  expect(repo.git("rev-parse", "HEAD")).toBe(empty);

  repo.git("rm", "--quiet", "gone");
  const removed = repo.commit("remove");
  repo.write("gone", "mine\n");
  expect(await run(worker, "revert", { commit: removed, head: removed })).toMatchObject({
    ok: false,
    error: { code: "dirty_conflict", files: ["gone"] },
  });
  rmSync(join(repo.path, "gone"));

  const hook = join(repo.git("rev-parse", "--absolute-git-dir"), "hooks", "prepare-commit-msg");
  // Without templates, as some installs of Git are, there is no folder for hooks.
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\necho no-hook >&2\nexit 1\n", { mode: 0o755 });
  expect(await run(worker, "revert", { commit: removed, head: removed })).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: expect.stringContaining("no-hook") },
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(removed);
});

test("an empty revert of a merge commit is nothing to do", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  repo.git("merge", "--quiet", "--no-ff", "--no-edit", topic);
  const merge = repo.git("rev-parse", "HEAD");
  repo.git("revert", "--no-edit", "-m", "1", merge);
  const head = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "revert", { commit: merge, head, mainline: 1 }))).toEqual({ kind: "nothing" });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
});

test("ignored files stop a cherry-pick and a revert from the second parent of a merge commit", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "side");
  repo.write("side", "side\n");
  repo.git("add", "side");
  repo.commit("side");
  repo.git("switch", "--quiet", "main");
  repo.write("secret.log", "main\n");
  repo.git("add", "secret.log");
  repo.commit("main");
  repo.git("merge", "--quiet", "--no-ff", "--no-edit", "side");
  const merge = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "-c", "onto", "side");
  repo.write(".gitignore", "secret.log\n");
  repo.git("add", ".gitignore");
  const head = repo.commit("ignore");
  repo.write("secret.log", "keep\n");
  const worker = await mount(repo);
  for (const action of ["pick", "revert"] as const) {
    expect(valueOf(await review(worker, { action, commit: merge, head, mainline: 2 }))).toEqual({
      kind: "ignored",
      files: ["secret.log"],
    });
    expect(valueOf(await run(worker, action, { commit: merge, head, mainline: 2 }))).toEqual({
      kind: "ignored",
      files: ["secret.log"],
    });
    expect(valueOf(await review(worker, { action, commit: merge, head, mainline: 1 }))).toMatchObject({
      kind: "ready",
    });
  }
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(repo.path, "secret.log"), "utf8")).toBe("keep\n");
});

test("ignored files stop a revert of a commit that deleted them", async () => {
  const repo = repoWith({ "secret.log": "tracked\n" });
  repo.write(".gitignore", "secret.log\n");
  repo.git("add", ".gitignore");
  repo.git("rm", "--quiet", "secret.log");
  const head = repo.commit("remove");
  repo.write("secret.log", "keep\n");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "revert", { commit: head, head }))).toEqual({
    kind: "ignored",
    files: ["secret.log"],
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(repo.path, "secret.log"), "utf8")).toBe("keep\n");
});

/** `main` and `topic` both change `file`. Ends on `main`. */
function conflicting(files?: Record<string, string>): { repo: TestRepo; topic: string; head: string } {
  const repo = repoWith(files);
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  return { repo, topic, head: repo.git("rev-parse", "HEAD") };
}

const contentOf = (repo: TestRepo, file: string) => readFileSync(join(repo.path, file), "utf8");

function addHook(repo: TestRepo, name: string, script: string): void {
  const hooks = join(repo.git("rev-parse", "--absolute-git-dir"), "hooks");
  // A Git without its templates does not make it.
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

test("a file that Git refuses to stage stays on disk and in conflict", async () => {
  const { repo, topic, head } = conflicting();
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  repo.write("file", "mine\r\n");
  repo.git("config", "core.autocrlf", "input");
  repo.git("config", "core.safecrlf", "true");
  expect(await resolve(worker, "file")).toMatchObject({ ok: false, error: { code: "git_failed" } });
  expect(contentOf(repo, "file")).toBe("mine\r\n");
  expect((await readNow(worker)).files).toEqual([{ path: "file", kind: "bothModified" }]);
});

test("keep reports a lock and takes no other side, and a side that the conflict does not have is refused", async () => {
  const { repo, head } = conflicting();
  repo.git("switch", "--quiet", "-c", "gone", "HEAD~1");
  repo.git("rm", "--quiet", "file");
  const gone = repo.commit("delete");
  repo.git("switch", "--quiet", "main");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: gone, head }));
  repo.write("file", "edited\n");
  expect(await resolve(worker, "file", "theirs")).toMatchObject({ ok: false, error: { code: "git_failed" } });
  const lock = join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  expect(await resolve(worker, "file", "keep")).toMatchObject({ ok: false, error: { code: "repo_locked" } });
  rmSync(lock);
  expect((await readNow(worker)).files).toEqual([{ path: "file", kind: "deletedByThem" }]);
  expect(valueOf(await resolve(worker, "file", "keep"))).toEqual({ kind: "stopped" });
  expect(contentOf(repo, "file")).toBe("main\n");
});

test("ignored files stop a rebase with a commit on the way that writes them", async () => {
  const repo = repoWith({ file: "one\n", ".gitignore": ".env\n" });
  repo.git("branch", "topic");
  repo.write(".env", "committed\n");
  repo.git("add", "-f", ".env");
  repo.commit("adds");
  repo.git("rm", "--quiet", "--cached", ".env");
  const head = repo.commit("removes");
  repo.write(".env", "secret\n");
  repo.git("switch", "--quiet", "topic");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  const worker = await mount(repo);
  const expected = { kind: "ignored", files: [".env"] };
  expect(valueOf(await review(worker, { action: "rebase", commit: topic, head }))).toEqual(expected);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toEqual(expected);
  expect(contentOf(repo, ".env")).toBe("secret\n");
});

test.each<[string, Record<string, string>, Record<string, string>, string[]]>([
  ["a folder where a file arrives", { out: "t\n" }, { "out/a": "mine\n", "out/deep/b": "mine\n" }, ["a", "deep/b"]],
  ["a file where a folder arrives", { "out/x": "t\n" }, { out: "mine\n" }, [""]],
  ["the same file in an ignored folder", { "out/x": "t\n" }, { "out/x": "mine\n", "out/y": "mine\n" }, ["x"]],
])("ignored files stop a merge: %s", async (_case, arriving, ignored, inTheWay) => {
  const repo = repoWith();
  const writeAll = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(repo.path, name, ".."), { recursive: true });
      repo.write(name, content);
    }
  };
  repo.git("switch", "--quiet", "-c", "topic");
  writeAll(arriving);
  repo.git("add", ".");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  const head = repo.commit("main");
  ignore(repo, "out");
  writeAll(ignored);
  const before = everythingIn(repo);
  const worker = await mount(repo);
  const files = inTheWay.map((name) => join("out", name));
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "ignored", files });
  expect(everythingIn(repo)).toEqual(before);
});

test("ignored files beside the arriving ones do not stop a merge", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  mkdirSync(join(repo.path, "out"));
  repo.write("out/x", "t\n");
  repo.git("add", ".");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  const head = repo.commit("main");
  ignore(repo, "out");
  mkdirSync(join(repo.path, "out"), { recursive: true });
  repo.write("out/y", "mine\n");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done" });
  expect(contentOf(repo, "out/y")).toBe("mine\n");
});

// Only macOS takes both names for the same file.
test.runIf(process.platform === "darwin")("ignored files stop a merge that writes them in another case", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("Secret.log", "t\n");
  repo.git("add", ".");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  const head = repo.commit("main");
  ignore(repo, "secret.log");
  repo.write("secret.log", "mine\n");
  const worker = await mount(repo);
  const expected = { kind: "ignored", files: ["secret.log"] };
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual(expected);
  expect(contentOf(repo, "secret.log")).toBe("mine\n");
});

test("ignored files stop a merge that moves an added file along with a renamed folder", async () => {
  const repo = repoWith();
  mkdirSync(join(repo.path, "old"));
  for (const name of ["a", "b", "c"]) repo.write(`old/${name}`, `${name}\n`);
  repo.git("add", ".");
  repo.commit("folder");
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("old/secret", "t\n");
  repo.git("add", ".");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  repo.git("mv", "old", "new");
  const head = repo.commit("rename");
  ignore(repo, "secret");
  repo.write("new/secret", "mine\n");
  const worker = await mount(repo);
  for (const action of ["merge", "pick"] as const) {
    const expected = { kind: "ignored", files: ["new/secret"] };
    expect(valueOf(await run(worker, action, { commit: topic, head }))).toEqual(expected);
  }
  expect(contentOf(repo, "new/secret")).toBe("mine\n");
});

test("everything in the way is found, also tracked files and empty folders", async () => {
  const repo = repoWith({ file: "one\n", tracked: "t\n", removed: "r\n" });
  rmSync(join(repo.path, "removed"));
  ignore(repo, "*.log");
  mkdirSync(join(repo.path, "empty"));
  mkdirSync(join(repo.path, "loose/inner/deep"), { recursive: true });
  mkdirSync(join(repo.path, "loose/full"));
  repo.write("loose/other", "o\n");
  repo.write("loose/full/a", "a\n");
  repo.write("some.log", "l\n");
  const all = { runner: localRunner, cwd: repo.path, gitDir: "", commonDir: "", key: "" };
  const find = async (...paths: string[]) => (await findInTheWay(all, paths, "everything")).sort();
  expect(await find("nothing", "loose/nothing", "removed", "empty/new")).toEqual([]);
  expect(await find("tracked", "empty", "some.log/x")).toEqual(["empty", "some.log", "tracked"]);
  expect(await find("loose/inner", "loose/full", "loose/other/x")).toEqual([
    "loose/full/a",
    "loose/inner",
    "loose/other",
  ]);
  expect(await find("loose")).toEqual(["loose/full/a", "loose/other"]);
});

test("the path of a conflict is no pattern", async () => {
  const files = { "a[1].txt": "one\n", "a1.txt": "one\n", "*": "one\n" };
  const repo = repoWith({ file: "one\n", ...files });
  const change = (content: string) => {
    for (const name of Object.keys(files)) repo.write(name, content);
    repo.git("commit", "--quiet", "-am", content);
    return repo.git("rev-parse", "HEAD");
  };
  repo.git("switch", "--quiet", "-c", "topic");
  const topic = change("topic\n");
  repo.git("switch", "--quiet", "main");
  const head = change("main\n");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  repo.write("untracked", "u\n");
  valueOf(await resolve(worker, "a[1].txt", "theirs"));
  expect((await readNow(worker)).files.map(({ path }) => path)).toEqual(["*", "a1.txt"]);
  valueOf(await resolve(worker, "*"));
  expect((await readNow(worker)).files.map(({ path }) => path)).toEqual(["a1.txt"]);
  expect(repo.git("ls-files", "untracked")).toBe("");
});

test("a submodule stops only the action that would delete its folder", async () => {
  const library = initRepo();
  library.commit("library");
  const repo = repoWith({ file: "one\n", sub: "a file\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("other", "t\n");
  repo.git("add", "other");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  repo.git("rm", "--quiet", "sub");
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "sub");
  const head = repo.commit("submodule");
  repo.write("sub/mine", "mine\n");
  repo.git("config", "submodule.sub.ignore", "all");
  const worker = await mount(repo);
  expect(await run(worker, "revert", { commit: head, head })).toMatchObject({
    ok: false,
    error: { code: "dirty_conflict", files: ["sub"], areSubmodules: true },
  });
  // The tree of `topic` still has the file, but the commit did not touch it.
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done" });
  const merged = repo.git("rev-parse", "HEAD");
  repo.git("reset", "--quiet", "--hard", head);
  expect(merged).not.toBe(head);
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toMatchObject({ kind: "done" });
  expect(contentOf(repo, "sub/mine")).toBe("mine\n");
});

test("a second skip, continue or resolve of the same screen does nothing to the next commit", async () => {
  const { repo, topic } = conflicting();
  repo.write("file", "again\n");
  repo.git("commit", "--quiet", "-am", "again");
  const head = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head }))).toEqual({ kind: "stopped" });
  const { token, current } = await readNow(worker);
  expect(current).toMatchObject({ subject: "main" });
  expect(valueOf(await step(worker, "skip", { token }))).toEqual({ kind: "stopped" });
  expect((await readNow(worker)).current).toMatchObject({ subject: "again" });
  for (const verb of ["skip", "continue", "abort"] as const) {
    expect(valueOf(await step(worker, verb, { token }))).toEqual({ kind: "moved" });
  }
  expect(valueOf(await resolve(worker, "file", "ours", token))).toEqual({ kind: "moved" });
  expect((await readNow(worker)).files).toHaveLength(1);
});

test("the token of an operation stays the same while its files are resolved", async () => {
  const { repo, topic, head } = conflicting();
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  const { token } = await readNow(worker);
  valueOf(await resolve(worker, "file", "ours", token));
  expect((await readNow(worker)).token).toBe(token);
});

test("an action does not run on another branch at the same commit, or for a ref that has moved", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const head = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  const ref = "refs/heads/topic";
  expect(valueOf(await review(worker, { action: "merge", commit: topic, ref, head }))).toMatchObject({ kind: "ready" });
  repo.git("switch", "--quiet", "-c", "other");
  const moved = { kind: "moved" };
  expect(valueOf(await run(worker, "merge", { commit: topic, ref, head, branch: "main" }))).toEqual(moved);
  expect(valueOf(await run(worker, "merge", { commit: topic, ref, head, branch: null }))).toEqual(moved);
  repo.git("branch", "--force", "topic", head);
  expect(valueOf(await run(worker, "merge", { commit: topic, ref, head }))).toEqual(moved);
  expect(valueOf(await run(worker, "merge", { commit: topic, ref: "refs/heads/none", head }))).toEqual(moved);
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  const wrong = await run(worker, "merge", { commit: topic, ref: "refs/heads/a..b", head });
  expect(wrong).toMatchObject({ ok: false, error: { code: "invalid_name" } });
});

test("a merge of a ref has the message that Git gives it", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("tag", "-m", "note", "v1", topic);
  repo.git("update-ref", "refs/remotes/origin/topic", topic);
  repo.git("config", "merge.log", "true");
  const worker = await mount(repo);
  for (const [ref, name] of [
    ["refs/heads/topic", "topic"],
    ["refs/remotes/origin/topic", "origin/topic"],
  ]) {
    repo.git("merge", "--quiet", "--no-edit", name);
    const expected = repo.git("log", "-1", "--format=%B");
    repo.git("reset", "--quiet", "--hard", head);
    expect(valueOf(await run(worker, "merge", { commit: topic, ref, head }))).toMatchObject({ kind: "done" });
    expect(repo.git("log", "-1", "--format=%B")).toBe(expected);
    repo.git("reset", "--quiet", "--hard", head);
  }
  valueOf(await run(worker, "merge", { commit: topic, ref: "refs/tags/v1", head }));
  expect(repo.git("log", "-1", "--format=%s")).toBe("Merge tag 'v1'");
});

test("continue asks before it leaves out an edit of a resolved file, and then takes it", async () => {
  const { repo, topic, head } = conflicting({ file: "one\n", other: "o\n" });
  repo.git("config", "grep.patternType", "perl");
  repo.git("config", "color.ui", "always");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  valueOf(await resolve(worker, "file"));
  repo.write("file", "fixed\n");
  repo.write("other", "edited\n");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "unstaged", files: ["file"] });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(valueOf(await step(worker, "continue", { restage: true }))).toEqual({ kind: "done" });
  expect(repo.git("show", "HEAD:file")).toBe("fixed");
  expect(repo.git("show", "HEAD:other")).toBe("o");
  expect(contentOf(repo, "other")).toBe("edited\n");
});

test("markers are looked for in what is committed, and only in files that the operation changed", async () => {
  const { repo, topic, head } = conflicting({ file: "one\n", docs: "<<<<<<< an example\n" });
  repo.git("config", "grep.patternType", "fixed");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  valueOf(await resolve(worker, "file"));
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "markers", files: ["file"] });
  repo.write("file", "fixed\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
});

test("a hook or a signature that stops an operation is told with what Git said", async () => {
  const { repo, topic, head } = conflicting();
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  valueOf(await resolve(worker, "file", "ours"));
  addHook(repo, "commit-msg", "echo no-hook >&2; exit 1");
  expect(valueOf(await step(worker, "continue"))).toEqual({
    kind: "stopped",
    error: {
      code: "git_failed",
      message: "Git could not make the commit. The merge is still in progress, and your files stay resolved.",
      detail: "no-hook",
    },
  });
  rmSync(join(repo.git("rev-parse", "--absolute-git-dir"), "hooks", "commit-msg"));
  valueOf(await step(worker, "abort"));

  repo.write("new", "n\n");
  repo.git("add", "new");
  const added = repo.commit("new");
  repo.git("reset", "--quiet", "--hard", head);
  repo.git("config", "commit.gpgsign", "true");
  repo.git("config", "gpg.program", "false");
  expect(valueOf(await run(worker, "pick", { commit: added, head }))).toMatchObject({
    kind: "stopped",
    error: { message: "Git could not sign the commit. The cherry-pick is still in progress." },
  });
  const lock = join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  for (const verb of ["skip", "abort"] as const) {
    expect(valueOf(await step(worker, verb))).toMatchObject({
      kind: "stopped",
      error: { code: "repo_locked", detail: expect.stringContaining("index.lock") },
    });
  }
  rmSync(lock);
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
});

test("only a cherry-pick that changes nothing is empty", async () => {
  const { repo, topic, head } = conflicting();
  const worker = await mount(repo);
  valueOf(await run(worker, "pick", { commit: topic, head }));
  expect(await readNow(worker)).not.toHaveProperty("empty");
  valueOf(await resolve(worker, "file", "theirs"));
  expect(await readNow(worker)).not.toHaveProperty("empty");
  valueOf(await step(worker, "continue"));
  repo.commit("later");
  const now = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "pick", { commit: repo.git("rev-parse", "HEAD~1"), head: now }))).toEqual({
    kind: "stopped",
  });
  expect(await readNow(worker)).toMatchObject({ empty: "already", current: { subject: "topic" } });
  repo.write("file", "edited\n");
  expect(await readNow(worker)).not.toHaveProperty("empty");
});

test("the sides of a revert and of a stash have names that fit them", async () => {
  const { repo, head } = conflicting();
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const later = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  valueOf(await run(worker, "revert", { commit: head, head: later }));
  expect(await readNow(worker)).toMatchObject({
    ours: { name: "main" },
    theirs: { name: `before ${head.slice(0, 7)} main`, hash: null, subject: null },
    current: { hash: head, subject: "main" },
  });
  valueOf(await step(worker, "abort"));

  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet");
  repo.write("file", "other\n");
  repo.git("commit", "--quiet", "-am", "other");
  expect(() => repo.git("stash", "apply")).toThrow();
  expect(await readNow(worker)).toMatchObject({
    summary: { kind: "conflicts" },
    ours: { name: "Current files" },
    theirs: { name: "Incoming files" },
  });
});

test("a rebase is read whatever the user configured, in a merge of it, and before it starts", async () => {
  const { repo, topic, head } = conflicting();
  repo.git("config", "diff.external", "false");
  repo.git("config", "color.ui", "always");
  repo.git("config", "submodule.recurse", "true");
  const worker = await mount(repo);
  valueOf(await run(worker, "rebase", { commit: topic, head }));
  const [summary, current] = [
    { kind: "rebase", onto: topic, branch: "main", step: 1, total: 1, conflicts: 1 },
    { hash: head },
  ];
  expect(await readNow(worker)).toMatchObject({ summary, current, ours: { name: "topic" } });
  valueOf(await step(worker, "abort"));

  // A merge commit that a rebase makes again, and that has a conflict of its own.
  repo.git("switch", "--quiet", "-c", "side", "main~1");
  repo.write("file", "side\n");
  repo.git("commit", "--quiet", "-am", "side");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--strategy=ours", "--no-edit", "side");
  repo.git("branch", "onto", "main~2");
  repo.git("switch", "--quiet", "onto");
  const onto = repo.commit("onto");
  repo.git("switch", "--quiet", "main");
  expect(() => repo.git("rebase", "--rebase-merges", onto)).toThrow();
  expect(readdirSync(repo.git("rev-parse", "--absolute-git-dir"))).toContain("MERGE_HEAD");
  expect((await readNow(worker)).summary).toMatchObject({ kind: "rebase", onto });
  repo.git("rebase", "--abort");

  // The list of commits is still open in an editor.
  const [notes, copy] = [join(repo.git("rev-parse", "--absolute-git-dir"), "rebase-merge"), newPath("notes")];
  expect(() => repo.git("-c", `sequence.editor=cp -R '${notes}' '${copy}'; false`, "rebase", "-i", onto)).toThrow();
  cpSync(copy, notes, { recursive: true });
  expect((await readNow(worker)).summary).toMatchObject({ kind: "rebase", onto, step: 0 });
});

test("an action whose result cannot be read is not told as failed", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  const topic = repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  const head = repo.git("rev-parse", "HEAD");
  addHook(
    repo,
    "post-merge",
    'mv "$(git rev-parse --absolute-git-dir)/HEAD" "$(git rev-parse --absolute-git-dir)/GONE"',
  );
  const worker = await mount(repo);
  expect(await run(worker, "merge", { commit: topic, head })).toMatchObject({ ok: false, error: { unsettled: true } });
});

test("a revert that fails halfway says that files have changed", async () => {
  const { repo, head } = conflicting();
  repo.git("config", "commit.gpgsign", "true");
  repo.git("config", "gpg.program", "false");
  const worker = await mount(repo);
  expect(await run(worker, "revert", { commit: head, head })).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("some files have changed"), detail: expect.stringContaining("sign") },
  });
  expect(repo.git("status", "--porcelain")).toBe("M  file");
});

test("a problem on the way and commits that an abort leaves are told in a warning", async () => {
  const repo = repoWith();
  const { topic } = diverge(repo);
  const head = repo.git("rev-parse", "HEAD");
  addHook(repo, "post-merge", "echo 'error: no notes' >&2");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({
    kind: "done",
    warning: { code: "git_failed", detail: "error: no notes" },
  });

  const { repo: other, topic: picked } = conflicting();
  other.git("switch", "--quiet", "topic");
  other.write("file", "more\n");
  other.git("commit", "--quiet", "-am", "more");
  other.git("switch", "--quiet", "main");
  expect(() => other.git("cherry-pick", picked, "topic")).toThrow();
  other.write("file", "by hand\n");
  other.git("commit", "--quiet", "-am", "by hand");
  const made = other.git("rev-parse", "HEAD");
  const there = await mount(other);
  expect(await readNow(there)).not.toHaveProperty("empty");
  expect(valueOf(await step(there, "abort"))).toMatchObject({
    kind: "done",
    warning: { message: expect.stringContaining("HEAD has moved") },
  });
  expect(other.git("rev-parse", "HEAD")).toBe(made);
});

test("a rebase review counts what moves and what of it is on the remote", async () => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "target");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const add = (name: string) => {
    repo.write(name, `${name}\n`);
    repo.git("add", name);
    return repo.commit(name);
  };
  const applied = add("applied");
  const pushed = add("pushed");
  const origin = newPath("origin.git");
  repo.git("clone", "--quiet", "--bare", repo.path, origin);
  repo.git("remote", "add", "origin", origin);
  repo.git("fetch", "--quiet", "origin");
  repo.git("branch", "--quiet", "--set-upstream-to=origin/main");
  repo.git("switch", "--quiet", "-c", "side", base);
  add("side");
  repo.git("switch", "--quiet", "main");
  repo.git("merge", "--quiet", "--no-edit", "side");
  const local = add("local");
  repo.git("switch", "--quiet", "target");
  repo.git("cherry-pick", applied);
  const target = add("target");
  repo.git("switch", "--quiet", "main");

  const worker = await mount(repo);
  const ready = valueOf(await review(worker, { action: "rebase", commit: target, head: local }));
  expect(ready).toMatchObject({
    kind: "ready",
    commitCount: 3,
    flattensMerges: 1,
    onRemote: { name: "origin/main", count: 1 },
  });
  const commits = ready.kind === "ready" ? ready.commits : [];
  expect(commits.map(({ subject, onRemote }) => [subject, onRemote])).toEqual(
    expect.arrayContaining([
      ["local", undefined],
      ["side", undefined],
      ["pushed", true],
    ]),
  );
  // Below HEAD, but the merge commit would go away.
  expect(valueOf(await review(worker, { action: "rebase", commit: pushed, head: local }))).toMatchObject({
    kind: "ready",
  });
  const parent = repo.git("rev-parse", "HEAD~1");
  expect(valueOf(await review(worker, { action: "rebase", commit: parent, head: local }))).toEqual({ kind: "nothing" });

  repo.git("branch", "--quiet", "--set-upstream-to=side");
  const followsLocal = valueOf(await review(worker, { action: "rebase", commit: target, head: local }));
  expect(followsLocal).not.toHaveProperty("onRemote");
});

test("an unrelated merge shows what Git says", async () => {
  const repo = repoWith();
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "--orphan", "alien");
  const alien = repo.commit("alien");
  repo.git("switch", "--quiet", "main");
  const worker = await mount(repo);
  let said = "";
  try {
    repo.git("merge", alien);
  } catch (cause) {
    said = cause instanceof Error ? cause.message : "";
  }
  const reviewed = valueOf(await review(worker, { action: "merge", commit: alien, head }));
  if (reviewed.kind !== "unrelated") throw new Error(reviewed.kind);
  expect(said).toContain(reviewed.detail);
  expect(await run(worker, "merge", { commit: alien, head })).toMatchObject({
    ok: false,
    error: { detail: reviewed.detail },
  });
});

test("repo.state counts the untracked files", async () => {
  const repo = repoWith();
  repo.write("file", "two\n");
  repo.write("a", "a\n");
  mkdirSync(join(repo.path, "folder"));
  repo.write("folder/b", "b\n");
  const worker = await mount(repo);
  expect(valueOf(await worker.request("repo.state", here))).toMatchObject({ changedFiles: 3, untrackedFiles: 2 });
});

/** Runs `first` just before the next `git stash <verb>` of the worker, as something else could at that moment. */
function justBefore(verb: string, first: () => void): void {
  const run = localRunner.run.bind(localRunner);
  let isDone = false;
  const spy = vi.spyOn(localRunner, "run").mockImplementation((argv, options) => {
    if (!isDone && argv[0] === "stash" && argv[1] === verb) {
      isDone = true;
      first();
    }
    return run(argv, options);
  });
  onTestFinished(() => spy.mockRestore());
}

const stashes = (repo: TestRepo) => repo.git("stash", "list", "--format=%H").split("\n").filter(Boolean);

/** A repository with one stash of a change of `file`, and a commit that can be stored as another stash. */
function twoStashes(): { repo: TestRepo; chosen: string; other: string } {
  const repo = repoWith({ file: "one\n", second: "two\n" });
  repo.write("second", "s\n");
  const other = repo.git("stash", "create");
  repo.git("checkout", "--quiet", "--", "second");
  repo.write("file", "s\n");
  repo.git("stash", "push", "--quiet");
  return { repo, chosen: repo.git("rev-parse", "stash@{0}"), other };
}

test("stash.list takes a few commands for many stashes and stops at the response limit", async () => {
  const names = Array.from({ length: MAX_CHANGED_FILES }, (_, index) => `${"n".repeat(200)}${index}`);
  const repo = repoWith(Object.fromEntries(names.map((name) => [name, "one\n"])));
  for (const name of names) repo.write(name, "s\n");
  repo.write("loose", "u\n");
  stashAll(repo);
  const [base, index, third] = ["^1", "^2", "^3"].map((parent) => repo.git("rev-parse", `stash@{0}${parent}`));
  for (let n = 0; n < 12; n++) {
    const tree = ["stash@{0}^{tree}", "-p", base, "-p", index, "-p", third, "-m", `copy ${n}`];
    repo.git("stash", "store", "-m", `copy ${n}`, repo.git("commit-tree", ...tree));
  }
  const worker = await mount(repo);
  const spy = vi.spyOn(localRunner, "run");
  onTestFinished(() => spy.mockRestore());
  const list = valueOf(await worker.request("stash.list", here));
  expect(spy.mock.calls.filter(([argv]) => ["stash", "log", "ls-tree"].includes(argv[0] ?? ""))).toHaveLength(3);
  expect(list.truncated).toBe(true);
  expect(list.entries.length).toBeGreaterThan(0);
  expect(list.entries.length).toBeLessThan(13);
  expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(1024 * 1024);
  expect(list.entries[0]).toMatchObject({ message: "copy 11", fileCount: MAX_CHANGED_FILES + 1, filesTruncated: true });
});

test("stash.list names the tracked and the untracked files, also when there are only untracked ones", async () => {
  const repo = repoWith();
  repo.write("loose", "u\n");
  stashAll(repo);
  stashBoth(repo);
  const worker = await mount(repo);
  const { entries } = valueOf(await worker.request("stash.list", here));
  expect(entries.map(({ files, fileCount }) => [files, fileCount])).toEqual([
    [["file", "loose"], 2],
    [["loose"], 1],
  ]);
});

test.each(["pop", "branch"])("a stash %s drops the chosen stash when the numbers have shifted", async (action) => {
  const { repo, chosen, other } = twoStashes();
  const worker = await mount(repo);
  justBefore(action === "pop" ? "apply" : "branch", () => repo.git("stash", "store", "-m", "other", other));
  const result = action === "pop" ? await applyFrom(worker, repo, true) : await branchFrom(worker, repo);
  expect(valueOf(result)).toEqual({ kind: "done" });
  expect(stashes(repo)).toEqual([other]);
  expect(contentOf(repo, "file")).toBe("s\n");
  expect(contentOf(repo, "second")).toBe("two\n");
  expect(other).not.toBe(chosen);
});

test.each(["pop", "drop"])("a stash %s that removed another stash says how to get it back", async (action) => {
  const { repo, chosen, other } = twoStashes();
  const worker = await mount(repo);
  justBefore("drop", () => repo.git("stash", "store", "-m", "other", other));
  const result =
    action === "pop"
      ? await applyFrom(worker, repo, true)
      : await worker.request("stash.drop", { ...here, index: 0, hash: chosen });
  expect(valueOf(result)).toMatchObject({
    kind: "done",
    warning: { message: expect.stringContaining(`git stash store ${other}`) },
  });
  expect(stashes(repo)).toEqual([chosen]);
});

test("a stash pop that cannot drop the stash is done with a warning", async () => {
  const { repo, chosen } = twoStashes();
  const worker = await mount(repo);
  const lock = join(repo.git("rev-parse", "--absolute-git-dir"), "refs", "stash.lock");
  justBefore("drop", () => writeFileSync(lock, ""));
  expect(valueOf(await applyFrom(worker, repo, true))).toMatchObject({
    kind: "done",
    warning: { message: "The stash was applied, but it is still in the list." },
  });
  expect(contentOf(repo, "file")).toBe("s\n");
  expect(stashes(repo)).toEqual([chosen]);
});

test("a stash save that fails after it has saved says that the stash is there", async () => {
  const repo = repoWith();
  repo.write("file", "s\n");
  const lock = join(repo.git("rev-parse", "--absolute-git-dir"), "index.lock");
  // Once the stash is saved, Git can no longer take the change out of the files.
  addHook(repo, "reference-transaction", `[ "$1" = committed ] && : > '${lock}'\nexit 0`);
  const worker = await mount(repo);
  expect(
    valueOf(await worker.request("stash.save", { ...here, message: "wip", includeUntracked: false })),
  ).toMatchObject({ kind: "done", warning: { message: expect.stringContaining("The stash was saved") } });
  expect(stashes(repo)).toHaveLength(1);
  expect(contentOf(repo, "file")).toBe("s\n");
});

test("a stash save is done although another stash is dropped at the same time", async () => {
  const { repo } = twoStashes();
  repo.write("file", "again\n");
  const worker = await mount(repo);
  justBefore("push", () => repo.git("stash", "drop", "--quiet"));
  expect(valueOf(await worker.request("stash.save", { ...here, message: "", includeUntracked: false }))).toEqual({
    kind: "done",
  });
});

// What the check before cannot see is told after the command.
test("a stash apply that does only a part says so", async () => {
  const repo = repoWith();
  stashBoth(repo);
  const worker = await mount(repo);
  justBefore("apply", () => repo.write("loose", "mine\n"));
  expect(await applyFrom(worker, repo, true)).toMatchObject({
    ok: false,
    error: {
      code: "git_failed",
      message: expect.stringContaining("Only a part of the stash was applied. It is still in the list."),
      detail: expect.stringContaining("could not restore untracked files"),
    },
  });
  expect(everythingIn(repo)).toMatchObject({ files: { file: "s\n", loose: "mine\n" } });
  expect(stashes(repo)).toHaveLength(1);
});

test("a stash apply with a conflict that cannot restore the untracked files does not only say conflict", async () => {
  const repo = repoWith();
  stashBoth(repo);
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const worker = await mount(repo);
  justBefore("apply", () => repo.write("loose", "mine\n"));
  expect(await applyFrom(worker, repo, false)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Only a part of the stash was applied.") },
  });
  expect((await readNow(worker)).files).toEqual([{ path: "file", kind: "bothModified" }]);
});

test.each<[string, (repo: TestRepo) => void, string]>([
  [
    "a post-checkout hook fails",
    (repo) => addHook(repo, "post-checkout", "exit 1"),
    "The branch from was created and is checked out, but the stash was not applied. It is still in the list.",
  ],
  [
    "an untracked file appears on the way",
    (repo) => justBefore("branch", () => repo.write("loose", "mine\n")),
    "The branch from was created and is checked out, but the stash was not fully applied. It is still in the list. Look at git status in a terminal before you go on.",
  ],
])("a stash branch says what it has done when %s", async (_case, fail, message) => {
  const repo = repoWith();
  stashBoth(repo);
  const worker = await mount(repo);
  fail(repo);
  expect(await branchFrom(worker, repo)).toMatchObject({ ok: false, error: { code: "git_failed", message } });
  expect(repo.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("from");
  expect(stashes(repo)).toHaveLength(1);
});

test("a stash branch does not take an untracked file that the index no longer has for one that goes", async () => {
  const repo = repoWith();
  stashBoth(repo);
  repo.write("loose", "committed\n");
  repo.git("add", "loose");
  repo.commit("loose");
  repo.git("rm", "--quiet", "--cached", "loose");
  const before = everythingIn(repo);
  const worker = await mount(repo);
  expect(valueOf(await branchFrom(worker, repo))).toEqual({ kind: "overlap", files: ["loose"] });
  expect(everythingIn(repo)).toEqual(before);
});

test("a stash apply names a file that git add -N has only announced", async () => {
  const repo = repoWith();
  repo.write("file", "s\n");
  repo.git("stash", "push", "--quiet");
  repo.write("announced", "mine\n");
  repo.git("add", "--intent-to-add", "announced");
  const before = everythingIn(repo);
  const worker = await mount(repo);
  expect(valueOf(await applyFrom(worker, repo, true))).toEqual({ kind: "overlap", files: ["announced"] });
  expect(everythingIn(repo)).toEqual(before);
});

test("a stash apply does not overwrite an ignored file where a renamed folder takes an added one", async () => {
  const repo = repoWith();
  mkdirSync(join(repo.path, "old"));
  for (const name of ["a", "b"]) repo.write(`old/${name}`, `${name}\n`);
  repo.git("add", ".");
  repo.commit("folder");
  repo.write("old/secret", "s\n");
  repo.git("add", "old/secret");
  repo.git("stash", "push", "--quiet");
  repo.git("mv", "old", "new");
  repo.commit("rename");
  ignore(repo, "secret");
  repo.write("new/secret", "mine\n");
  const before = everythingIn(repo);
  const worker = await mount(repo);
  expect(valueOf(await applyFrom(worker, repo, true))).toEqual({ kind: "overlap", files: ["new/secret"] });
  expect(everythingIn(repo)).toEqual(before);
});

test.each(["apply", "branch"])("a skip-worktree file that is not there does not stop a stash %s", async (action) => {
  const repo = repoWith({ file: "one\n", outside: "o\n" });
  stashBoth(repo);
  // The switch of a stash branch takes this file back to what it was.
  repo.write("outside", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  repo.git("update-index", "--skip-worktree", "outside");
  rmSync(join(repo.path, "outside"));
  const worker = await mount(repo);
  const result = action === "apply" ? await applyFrom(worker, repo, true) : await branchFrom(worker, repo);
  expect(valueOf(result)).toEqual({ kind: "done" });
});

test("a stash apply does not restore untracked files when an assume-unchanged file is in the way", async () => {
  const repo = repoWith();
  stashBoth(repo);
  repo.git("update-index", "--assume-unchanged", "file");
  repo.write("file", "mine\n");
  const before = everythingIn(repo);
  const worker = await mount(repo);
  expect(valueOf(await applyFrom(worker, repo, true))).toEqual({ kind: "overlap", files: ["file"] });
  expect(everythingIn(repo)).toEqual(before);
});

test("a stash does not delete the folder of a submodule", async () => {
  const library = initRepo();
  library.commit("library");
  const repo = repoWith({ file: "one\n", sub: "a file\n" });
  repo.write("sub", "stashed\n");
  repo.git("stash", "push", "--quiet");
  repo.git("rm", "--quiet", "sub");
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "sub");
  repo.commit("submodule");
  repo.write("sub/mine", "mine\n");
  const worker = await mount(repo);
  const refused = { ok: false, error: { code: "dirty_conflict", files: ["sub"], areSubmodules: true } };
  expect(await applyFrom(worker, repo, true)).toMatchObject(refused);
  expect(await branchFrom(worker, repo)).toMatchObject(refused);
  expect(contentOf(repo, "sub/mine")).toBe("mine\n");
  expect(repo.git("branch", "--list", "from")).toBe("");
  expect(stashes(repo)).toHaveLength(1);
});

/** A conflict in which both sides moved the submodule `sub` to a commit of their own. */
function submoduleConflict(): { repo: TestRepo; topic: string; head: string; ours: string; theirs: string } {
  const library = repoWith({ lib: "l\n" });
  const repo = repoWith();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "sub");
  const start = repo.commit("submodule");
  const sub = openTestRepo(join(repo.path, "sub"));
  const ours = sub.commit("ours in the submodule");
  sub.git("switch", "--quiet", "--detach", "HEAD~1");
  const theirs = sub.commit("theirs in the submodule");
  repo.git("switch", "--quiet", "-c", "topic", start);
  repo.git("commit", "--quiet", "-am", "move to theirs");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  sub.git("checkout", "--quiet", ours);
  repo.git("commit", "--quiet", "-am", "move to ours");
  return { repo, topic, head: repo.git("rev-parse", "HEAD"), ours, theirs };
}

test("taking the incoming side of a submodule conflict never records the current side", async () => {
  const { repo, topic, head, ours, theirs } = submoduleConflict();
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "stopped" });
  expect((await readNow(worker)).files).toEqual([{ path: "sub", kind: "bothModified" }]);

  const answer = await resolve(worker, "sub", "theirs");

  // Either the chosen commit is recorded, or nothing is and the user hears of it.
  const staged = repo.git("ls-files", "--stage", "sub");
  if (answer.ok) expect(staged).toBe(`160000 ${theirs} 0\tsub`);
  else expect(staged).not.toContain(`${ours} 0`);
});

/** A submodule with an untracked file in it, as a build leaves one. Nothing tracked has changed. */
function dirtySubmodule(): { repo: TestRepo; topic: string; head: string } {
  const library = repoWith({ lib: "l\n" });
  const repo = repoWith();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "sub");
  repo.commit("submodule");
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  writeFileSync(join(repo.path, "sub", "build.log"), "output\n");
  return { repo, topic, head: repo.git("rev-parse", "HEAD") };
}

test("an untracked file inside a submodule does not block a merge that Git would run", async () => {
  const { repo, topic, head } = dirtySubmodule();
  const worker = await mount(repo);
  expect(valueOf(await review(worker, { action: "merge", commit: topic, head }))).toMatchObject({ kind: "ready" });
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toMatchObject({ kind: "done" });
  expect(contentOf(repo, "sub/build.log")).toBe("output\n");
});

/** As `mount`, with the repository on an SSH host. Every command goes through a shell of its own there. */
async function mountOverSsh(repo: TestRepo, calls: unknown[]): Promise<TestWorker> {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  const workspaces = [{ id: "w0", kind: "worktree", name: "w0", branch: null, path: repo.path, hostId: "ssh:t1" }];
  return mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.list": { workspaces, truncated: false },
        "editor.open": (params: unknown) => {
          calls.push(params);
          return { opened: true };
        },
      },
    }),
  });
}

test("over SSH a merge is resolved, restaged and continued, and a stash is saved, applied and dropped", async () => {
  // Names that a shell or a pathspec could read otherwise.
  const name = "it's $(x) \\ *.txt";
  const repo = repoWith({ [name]: "one\n", "한글.txt": "one\n" });
  repo.git("switch", "--quiet", "-c", "topic=x");
  repo.write(name, "topic\n");
  repo.write("한글.txt", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write(name, "main\n");
  repo.write("한글.txt", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const head = repo.git("rev-parse", "HEAD");
  const calls: unknown[] = [];
  const worker = await mountOverSsh(repo, calls);

  const merge = { commit: topic, head, ref: "refs/heads/topic=x" };
  expect(valueOf(await run(worker, "merge", merge))).toEqual({ kind: "stopped" });
  expect((await readNow(worker)).files.map(({ path }) => path).sort()).toEqual([name, "한글.txt"].sort());
  expect(valueOf(await worker.request("conflict.open", { ...here, path: "한글.txt" }))).toEqual({ kind: "opened" });
  expect(calls).toEqual([{ workspaceId: "w0", path: "한글.txt" }]);
  valueOf(await resolve(worker, name, "theirs"));
  valueOf(await resolve(worker, "한글.txt", "ours"));
  repo.write("한글.txt", "edited after\n");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "unstaged", files: ["한글.txt"] });
  expect(valueOf(await step(worker, "continue", { restage: true }))).toEqual({ kind: "done" });
  expect(repo.git("show", `HEAD:${name}`)).toBe("topic");
  expect(repo.git("show", "HEAD:한글.txt")).toBe("edited after");
  expect(repo.git("log", "-1", "--format=%s")).toBe("Merge branch 'topic=x'");

  repo.write(name, "work\n");
  repo.write("새 파일", "new\n");
  const save = { ...here, message: 'it\'s "work"', includeUntracked: true };
  expect(valueOf(await worker.request("stash.save", save))).toEqual({ kind: "done" });
  const [entry] = valueOf(await worker.request("stash.list", here)).entries;
  expect(entry).toMatchObject({ message: 'On main: it\'s "work"', branch: "main", files: [name, "새 파일"].sort() });
  const seenEntry = { ...here, index: entry.index, hash: entry.hash };
  expect(valueOf(await worker.request("stash.apply", { ...placeOf(repo), ...seenEntry, drop: true }))).toEqual({
    kind: "done",
  });
  expect(contentOf(repo, name)).toBe("work\n");
  expect(contentOf(repo, "새 파일")).toBe("new\n");
  expect(stashes(repo)).toEqual([]);
});

type Start = (worker: TestWorker, repo: TestRepo) => Promise<unknown>;

test.each<[string, string, Start, string[], string]>([
  [
    "history.merge",
    "post-merge",
    async (worker, repo) => {
      const head = repo.git("rev-parse", "HEAD");
      return run(worker, "merge", { commit: repo.git("rev-parse", "ahead"), head });
    },
    ["log", "-1", "--format=%s"],
    "ahead",
  ],
  [
    "stash.branch",
    "post-checkout",
    async (worker, repo) => {
      repo.write("file", "stashed\n");
      repo.git("stash", "push", "--quiet");
      const hash = repo.git("rev-parse", "stash@{0}");
      return worker.request("stash.branch", { ...placeOf(repo), ...here, index: 0, hash, name: "from-stash" });
    },
    ["symbolic-ref", "--short", "HEAD"],
    "from-stash",
  ],
])("%s that outlasts its request is unsettled, and Git still finishes it", async (request, hook, start, read, end) => {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "ahead");
  repo.commit("ahead");
  repo.git("switch", "--quiet", "main");
  const gate = newPath("gate");
  const reached = newPath("reached");
  writeFileSync(gate, "");
  addHook(repo, hook, `: > '${reached}'; while [ -e '${gate}' ]; do sleep 0.05; done`);
  onTestFinished(() => rmSync(gate, { force: true }));
  const worker = await mount(repo);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const answer = start(worker, repo);
  await vi.waitUntil(() => existsSync(reached), { timeout: 10_000, interval: 10 });
  vi.advanceTimersByTime(110_000);
  expect(await answer).toMatchObject({ ok: false, error: { code: "timeout", unsettled: true } });

  rmSync(gate);
  await vi.waitUntil(() => worker.logs.some((log) => log.startsWith(`${request}, late: `)), {
    timeout: 10_000,
    interval: 10,
  });
  expect(worker.logs.find((log) => log.startsWith(`${request}, late: `))).toContain('"done"');
  expect(repo.git(...read)).toBe(end);
});

test("a merge and a rebase run as they were confirmed, whatever the user configured", async () => {
  const repo = repoWith();
  const { main: before, topic } = diverge(repo);
  repo.git("branch", "kept", "HEAD");
  for (const [key, value] of [
    ["merge.ff", "only"],
    ["branch.main.mergeOptions", "--squash"],
    ["merge.autoStash", "true"],
    ["rebase.autoStash", "true"],
    ["rebase.updateRefs", "true"],
    ["rebase.rebaseMerges", "true"],
  ]) {
    repo.git("config", key, value);
  }
  const worker = await mount(repo);

  expect(valueOf(await run(worker, "merge", { commit: topic, head: before }))).toMatchObject({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD^1", "HEAD^2")).toBe(`${before}\n${topic}`);
  expect(repo.git("rev-parse", "topic")).toBe(topic);

  repo.git("reset", "--quiet", "--hard", before);
  expect(valueOf(await run(worker, "rebase", { commit: topic, head: before }))).toMatchObject({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD~1")).toBe(topic);
  expect(repo.git("log", "-1", "--format=%s")).toBe("main");
  // `updateRefs` would take this branch along.
  expect(repo.git("rev-parse", "kept")).toBe(before);
});

const messageOf = (repo: TestRepo, commit = "HEAD") => repo.git("log", "-1", "--format=%B", commit);
const TICKET = "#123 fix\n\n## Summary";

/** `main` and `topic` both change `file`, and the message of the commit on `topic` has lines that start with `#`. */
function conflictingWithHashes(): { repo: TestRepo; topic: string; head: string } {
  const { repo, head } = conflicting();
  repo.git("switch", "--quiet", "topic");
  repo.git("commit", "--quiet", "--amend", "-m", "topic", "-m", "#123 fix", "-m", "## Summary");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  return { repo, topic, head };
}

test.each(["pick", "rebase"] as const)("continue after a %s keeps the lines that start with #", async (action) => {
  const { repo, topic, head } = conflictingWithHashes();
  if (action === "rebase") repo.git("switch", "--quiet", "topic");
  const worker = await mount(repo);
  const target = action === "pick" ? { commit: topic, head } : { commit: head, head: topic };
  expect(valueOf(await run(worker, action, target))).toEqual({ kind: "stopped" });
  valueOf(await resolve(worker, "file", "theirs"));
  repo.write("file", "both\n");
  valueOf(await step(worker, "continue", { restage: true }));
  expect(messageOf(repo)).toBe(`topic\n\n${TICKET}`);
});

test("continue after a merge keeps the lines of the message of a tag, also when a hook has stopped it", async () => {
  const { repo, topic, head } = conflicting();
  repo.git("tag", "--annotate", "--cleanup=verbatim", "-m", "Release one", "-m", "#123 fix", "v1", topic);
  addHook(repo, "commit-msg", "exit 1");
  const worker = await mount(repo);
  const merge = { commit: topic, head, ref: "refs/tags/v1" };
  expect(valueOf(await run(worker, "merge", merge))).toEqual({ kind: "stopped" });
  valueOf(await resolve(worker, "file", "theirs"));
  expect(valueOf(await step(worker, "continue"))).toMatchObject({ kind: "stopped", error: { code: "git_failed" } });
  rmSync(join(repo.path, ".git", "hooks", "commit-msg"));
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe("Merge tag 'v1'\n\nRelease one\n\n#123 fix");
});

test("continue of a rebase from a terminal names the lines that Git leaves out", async () => {
  const { repo, head } = conflictingWithHashes();
  repo.git("switch", "--quiet", "topic");
  repo.write("file", "again\n");
  repo.git("commit", "--quiet", "-am", "again", "-m", "#7");
  expect(() => repo.git("rebase", head)).toThrow();
  const worker = await mount(repo);
  repo.write("file", "both\n");
  repo.git("add", "file");

  // The next commit conflicts, so the rebase is still in progress.
  const answer = valueOf(await step(worker, "continue"));
  expect(answer).toMatchObject({ kind: "stopped", warning: { detail: "#123 fix\n## Summary" } });
  expect(messageOf(repo)).toBe("topic");

  repo.write("file", "more\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toMatchObject({ kind: "done", warning: { detail: "#7" } });
});

test("a signed tag merges without the comments about its signature", async () => {
  const { repo, topic, head } = conflicting();
  const signature = "-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----\n";
  const object = `object ${topic}\ntype commit\ntag v1\ntagger Ada <ada@example.com> 1800000000 +0000\n\nRelease one\n${signature}`;
  repo.git("update-ref", "refs/tags/v1", repo.gitWith({ input: object }, "mktag"));
  repo.git("config", "gpg.program", "false");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head, ref: "refs/tags/v1" }));
  valueOf(await resolve(worker, "file", "theirs"));
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe("Merge tag 'v1'\n\nRelease one");
});

const notLookedAt = { ok: false, error: { code: "dirty_conflict", files: ["conf"] } };

/** `conf` is tracked, assume-unchanged, and has an edit that `git status` does not show. */
function hideEdit(repo: TestRepo): void {
  repo.git("update-index", "--assume-unchanged", "conf");
  repo.write("conf", "mine\n");
}

test("no stash, merge or rebase overwrites an edit in an assume-unchanged file", async () => {
  const repo = repoWith({ file: "one\n", conf: "c\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("conf", "topic\n");
  repo.git("commit", "--quiet", "-am", "conf");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const head = repo.git("rev-parse", "HEAD");
  repo.write("conf", "stashed\n");
  repo.git("stash", "push", "--quiet");
  hideEdit(repo);
  repo.write("file", "two\n");
  const worker = await mount(repo);

  const save = { ...here, message: "", includeUntracked: false };
  expect(await worker.request("stash.save", save)).toMatchObject(notLookedAt);
  expect(await applyFrom(worker, repo, true)).toMatchObject({ value: { kind: "overlap", files: ["conf"] } });
  repo.git("checkout", "--quiet", "--", "file");
  expect(await run(worker, "merge", { commit: topic, head })).toMatchObject(notLookedAt);
  expect(contentOf(repo, "conf")).toBe("mine\n");

  // An assume-unchanged file without an edit stops nothing.
  repo.write("conf", "c\n");
  repo.write("file", "two\n");
  expect(valueOf(await worker.request("stash.save", save))).toEqual({ kind: "done" });
});

test.each(["abort", "skip", "continue"] as const)(
  "%s of a rebase does not overwrite an edit in an assume-unchanged file",
  async (verb) => {
    const repo = repoWith({ file: "one\n", conf: "c\n" });
    repo.git("switch", "--quiet", "-c", "topic");
    repo.write("file", "topic\n");
    repo.git("commit", "--quiet", "-am", "topic");
    repo.write("conf", "topic\n");
    repo.git("commit", "--quiet", "-am", "conf");
    repo.git("switch", "--quiet", "main");
    repo.write("file", "main\n");
    repo.git("commit", "--quiet", "-am", "main");
    const onto = repo.git("rev-parse", "HEAD");
    repo.git("switch", "--quiet", "topic");
    const worker = await mount(repo);
    valueOf(await run(worker, "rebase", { commit: onto, head: repo.git("rev-parse", "HEAD") }));
    if (verb === "continue") valueOf(await resolve(worker, "file", "theirs"));
    hideEdit(repo);
    expect(await step(worker, verb)).toMatchObject(notLookedAt);
    expect(contentOf(repo, "conf")).toBe("mine\n");
  },
);

test("an abort does not overwrite an ignored file that was made while the merge was stopped", async () => {
  const { repo } = conflicting({ file: "one\n", conf: "c\n" });
  repo.git("switch", "--quiet", "topic");
  repo.git("rm", "--quiet", "conf");
  repo.git("commit", "--quiet", "-m", "remove");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head: repo.git("rev-parse", "HEAD") }));
  ignore(repo, "conf");
  repo.write("conf", "mine\n");
  expect(await step(worker, "abort")).toMatchObject(notLookedAt);
  expect(contentOf(repo, "conf")).toBe("mine\n");
  rmSync(join(repo.path, "conf"));
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
});

test("a tracked file in an ignored folder can be marked resolved and restaged", async () => {
  const repo = repoWith();
  mkdirSync(join(repo.path, "out"));
  repo.write("out/a", "one\n");
  repo.git("add", "out/a");
  repo.commit("out");
  const change = (content: string) => {
    repo.write("out/a", content);
    repo.git("commit", "--quiet", "-am", content);
    return repo.git("rev-parse", "HEAD");
  };
  repo.git("switch", "--quiet", "-c", "topic");
  const topic = change("topic\n");
  repo.git("switch", "--quiet", "main");
  const head = change("main\n");
  ignore(repo, "out/");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(valueOf(await resolve(worker, "out/a", "theirs"))).toEqual({ kind: "stopped" });
  repo.write("out/a", "both\n");
  expect(valueOf(await step(worker, "continue", { restage: true }))).toEqual({ kind: "done" });
  expect(repo.git("show", "HEAD:out/a")).toBe("both");
});

/** A submodule `sub` with another commit checked out than the one that is recorded, and a commit on `main`. */
function movedSubmodule(): { repo: TestRepo; topic: string; head: string } {
  const made = dirtySubmodule();
  made.repo.write("other", "main\n");
  made.repo.git("add", "other");
  made.repo.commit("main");
  openTestRepo(join(made.repo.path, "sub")).commit("not recorded");
  return { ...made, head: made.repo.git("rev-parse", "HEAD") };
}

test.each(["merge", "rebase", "pick", "revert"] as const)(
  "a submodule at another commit than the recorded one does not block a %s, unless that is staged",
  async (action) => {
    const { repo, topic, head } = movedSubmodule();
    const worker = await mount(repo);
    const input = { commit: action === "revert" ? head : topic, head };
    expect(valueOf(await review(worker, { action, ...input }))).toMatchObject({ kind: "ready" });
    repo.git("add", "sub");
    expect(valueOf(await review(worker, { action, ...input }))).toEqual({ kind: "dirty", files: ["sub"] });
  },
);

test("the chosen commit of a submodule conflict is what the merge records", async () => {
  const { repo, topic, head, theirs } = submoduleConflict();
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head }));
  expect(valueOf(await resolve(worker, "sub", "theirs"))).toEqual({ kind: "stopped" });
  // The other commit is still checked out in the submodule. That is no edit to stage again.
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD:sub")).toBe(theirs);
});

test("an abort keeps the changes inside of a submodule also with submodule.recurse", async () => {
  const { repo } = conflicting();
  const library = repoWith({ lib: "l\n" });
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.path, "sub");
  repo.commit("submodule");
  repo.git("switch", "--quiet", "topic");
  repo.git("merge", "--quiet", "--no-edit", "--strategy-option=theirs", "main");
  repo.git("reset", "--quiet", "HEAD~1", "--hard");
  repo.git("switch", "--quiet", "main");
  repo.git("config", "submodule.recurse", "true");
  repo.write("sub/lib", "work\n");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  expect(valueOf(await run(worker, "merge", { commit: repo.git("rev-parse", "topic"), head }))).toEqual({
    kind: "stopped",
  });
  expect(valueOf(await step(worker, "abort"))).toEqual({ kind: "done" });
  expect(contentOf(repo, "sub/lib")).toBe("work\n");
});

/**
 * `topic` has a commit with `first`, one that adds `u` and one that removes it again. Ends on `topic`, with an untracked
 * `u` of the user, so that a rebase onto `main` stops before the second commit without applying it.
 */
function untrackedInTheWay(first: string): { repo: TestRepo; onto: string; head: string } {
  const repo = repoWith();
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write(first, "topic\n");
  repo.git("add", first);
  repo.commit("first on topic");
  repo.write("u", "committed\n");
  repo.git("add", "u");
  repo.commit("second on topic");
  repo.git("rm", "--quiet", "u");
  repo.commit("third on topic");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const onto = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "topic");
  repo.write("u", "mine\n");
  return { repo, onto, head: repo.git("rev-parse", "HEAD") };
}

test("a commit that a rebase will run again is not offered to be skipped", async () => {
  const { repo, onto, head } = untrackedInTheWay("other");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "rebase", { commit: onto, head }))).toMatchObject({
    kind: "stopped",
    error: { message: "Files that are not committed are in the way. The rebase is still in progress.", files: ["u"] },
  });
  expect(await readNow(worker)).not.toHaveProperty("current");
  rmSync(join(repo.path, "u"));
  expect(await step(worker, "skip")).toMatchObject({ ok: false, error: { code: "git_failed" } });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(repo.git("log", "--format=%s", `${onto}..topic`)).toBe("third on topic\nsecond on topic\nfirst on topic");
});

test("a skip that dropped its commit and then stopped is told as trouble with the next one", async () => {
  const { repo, onto, head } = untrackedInTheWay("file");
  const worker = await mount(repo);
  valueOf(await run(worker, "rebase", { commit: onto, head }));
  const answer = valueOf(await step(worker, "skip"));
  expect(answer).toMatchObject({
    kind: "stopped",
    error: { message: "Files that are not committed are in the way. The rebase is still in progress.", files: ["u"] },
  });
  expect(await readNow(worker)).not.toHaveProperty("current");
});

test("at an edit stop of a rebase there is no commit to skip", async () => {
  const repo = repoWith();
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  repo.git("-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "--quiet", "--interactive", "HEAD~1");
  const worker = await mount(repo);
  expect(await readNow(worker)).not.toHaveProperty("current");
  expect(await step(worker, "skip")).toMatchObject({ ok: false, error: { code: "git_failed" } });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
});

test.each(["pick", "revert"] as const)("a %s resolved to what the branch has is told as resolved", async (action) => {
  const { repo, topic, head } = conflicting();
  // A revert of the commit before conflicts with the one after it.
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  const later = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  valueOf(await run(worker, action, { commit: action === "pick" ? topic : head, head: later }));
  valueOf(await resolve(worker, "file", "ours"));
  expect(await readNow(worker)).toMatchObject({ empty: "resolved", current: {} });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "stopped" });
  expect(valueOf(await step(worker, "skip"))).toEqual({ kind: "done" });
  expect(repo.git("rev-parse", "HEAD")).toBe(later);
});

test.each(["apply", "branch"])("a stash %s does not run when HEAD or the branch has changed", async (action) => {
  const repo = repoWith();
  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet");
  const hash = repo.git("rev-parse", "stash@{0}");
  const seen = { ...here, ...placeOf(repo), index: 0, hash };
  const worker = await mount(repo);
  const request = () =>
    action === "apply"
      ? worker.request("stash.apply", { ...seen, drop: true })
      : worker.request("stash.branch", { ...seen, name: "from" });

  repo.git("switch", "--quiet", "-c", "other");
  expect(valueOf(await request())).toEqual({ kind: "moved", head: true });
  repo.git("switch", "--quiet", "main");
  repo.commit("moved");
  expect(valueOf(await request())).toEqual({ kind: "moved", head: true });
  expect(contentOf(repo, "file")).toBe("one\n");
  expect(stashes(repo)).toEqual([hash]);
});

test("a rebase is reviewed also when its changes cannot be compared", async () => {
  const repo = repoWith();
  const { main: head, topic } = diverge(repo);
  const worker = await mount(repo);
  const run = localRunner.run.bind(localRunner);
  const spy = vi
    .spyOn(localRunner, "run")
    .mockImplementation(async (argv, options) =>
      argv.includes("--cherry-pick")
        ? { exitCode: 128, stdout: "", stderr: "fatal: missing blob" }
        : run(argv, options),
    );
  onTestFinished(() => spy.mockRestore());
  expect(valueOf(await review(worker, { action: "rebase", commit: topic, head }))).toMatchObject({ commitCount: 1 });
});

test("a continue that ends with conflicts of set aside changes says so", async () => {
  const { repo, head } = conflicting({ file: "one\n", other: "o\n" });
  repo.git("switch", "--quiet", "main");
  repo.write("other", "main\n");
  repo.git("commit", "--quiet", "-am", "other");
  const onto = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "topic");
  repo.write("other", "dirty\n");
  expect(head).not.toBe(onto);
  expect(() => repo.git("rebase", "--autostash", onto)).toThrow();
  const worker = await mount(repo);
  valueOf(await resolve(worker, "file", "theirs"));
  const answer = valueOf(await step(worker, "continue"));
  expect(answer).toMatchObject({ kind: "done", warning: { code: "git_failed" } });
  expect(repo.git("stash", "list")).not.toBe("");
});

test("an assume-unchanged link that nobody has changed does not stop a stash", async () => {
  const repo = repoWith();
  symlinkSync("file", join(repo.path, "link"));
  repo.git("add", "link");
  repo.commit("add a link");
  repo.git("update-index", "--assume-unchanged", "link");
  repo.write("file", "edited\n");
  const worker = await mount(repo);

  const result = await worker.request("stash.save", { ...here, message: "", includeUntracked: false });

  expect(result).toMatchObject({ ok: true, value: { kind: "done" } });
  expect(repo.git("stash", "list")).not.toBe("");
});

test("an edited assume-unchanged link stops a stash", async () => {
  const repo = repoWith();
  symlinkSync("file", join(repo.path, "link"));
  repo.git("add", "link");
  repo.commit("add a link");
  repo.git("update-index", "--assume-unchanged", "link");
  rmSync(join(repo.path, "link"));
  symlinkSync("elsewhere", join(repo.path, "link"));
  repo.write("file", "edited\n");
  const worker = await mount(repo);

  const result = await worker.request("stash.save", { ...here, message: "", includeUntracked: false });

  expect(result).toMatchObject({ ok: false, error: { code: "dirty_conflict", files: ["link"] } });
  expect(readlinkSync(join(repo.path, "link"))).toBe("elsewhere");
});

test("continue commits no comments of Git when Git picks the comment character", async () => {
  const { repo, topic, head } = conflictingWithHashes();
  repo.git("config", "core.commentChar", "auto");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toEqual({ kind: "stopped" });
  valueOf(await resolve(worker, "file", "theirs"));
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe(`topic\n\n${TICKET}`);
});

test("continue keeps a line that a hook adds to the end of a message", async () => {
  const { repo, topic, head } = conflicting();
  addHook(repo, "commit-msg", 'printf "\\nSigned-off-by: Ada\\n" >> "$1"');
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "pick", { commit: topic, head }))).toEqual({ kind: "stopped" });
  valueOf(await resolve(worker, "file", "theirs"));
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toContain("Signed-off-by: Ada");
  expect(messageOf(repo)).not.toContain("#");
});

/** Starts `git rebase -i` in a terminal, with `commands` in the place of the first word of each line. */
function rebaseInteractively(repo: TestRepo, onto: string, commands: string[]): void {
  const edit = commands.map((command, at) => `-e '${at + 1}s/^pick/${command}/'`).join(" ");
  try {
    repo.git("-c", `sequence.editor=sed -i.bak ${edit}`, "-c", "core.editor=true", "rebase", "-i", onto);
  } catch {
    // Git fails when it stops at a conflict.
  }
}

test("continue of an interactive rebase leaves the comments out of a squash", async () => {
  const repo = repoWith();
  const onto = repo.git("rev-parse", "HEAD");
  for (const name of ["one", "two", "three"]) {
    repo.write(name, name);
    repo.git("add", name);
    repo.commit(name);
  }
  rebaseInteractively(repo, onto, ["edit", "pick", "squash"]);
  const worker = await mount(repo);
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe("two\n\nthree");
});

test("a fixup that conflicts can be skipped, also after its file is resolved", async () => {
  const repo = repoWith({ file: "one\n" });
  const onto = repo.git("rev-parse", "HEAD");
  for (const text of ["two", "three", "four"]) {
    repo.write("file", `${text}\n`);
    repo.git("commit", "--quiet", "-am", text);
  }
  const last = repo.git("rev-parse", "HEAD");
  // Without "three", "four" does not apply.
  rebaseInteractively(repo, onto, ["pick", "drop", "fixup"]);
  const worker = await mount(repo);
  valueOf(await resolve(worker, "file"));
  const read = valueOf(await worker.request("operation.read", here));
  expect(read.current).toMatchObject({ hash: last });
  expect(valueOf(await step(worker, "skip"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe("two");
});

test("a stash can be applied before the first commit of a branch", async () => {
  const repo = repoWith();
  repo.write("added", "a\n");
  repo.git("add", "added");
  repo.git("stash", "push", "--quiet");
  const hash = repo.git("rev-parse", "stash@{0}");
  repo.git("switch", "--quiet", "--orphan", "fresh");
  const worker = await mount(repo);
  const place = { head: "", branch: "fresh" };
  const answer = await worker.request("stash.apply", { ...here, index: 0, hash, ...place, drop: false });
  expect(answer.ok && answer.value.kind).not.toBe("moved");
});

test("a binary file in a conflict is marked as one, whatever side is on disk", async () => {
  const repo = repoWith({ "a[1].bin": "\0base", text: "base\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("a[1].bin", "\0topic");
  repo.write("text", "topic\n");
  repo.git("commit", "--quiet", "-am", "topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.write("a[1].bin", "\0main");
  repo.write("text", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head: repo.git("rev-parse", "HEAD") }));
  const files = [
    { path: "a[1].bin", kind: "bothModified", binary: true },
    { path: "text", kind: "bothModified" },
  ];
  expect((await readNow(worker)).files).toEqual(files);
  repo.write("a[1].bin", "\0topic");
  expect((await readNow(worker)).files).toEqual(files);
});

test("a rebase of a detached HEAD names no branch", async () => {
  const { repo, topic } = conflicting();
  repo.git("checkout", "--quiet", "--detach");
  expect(() => repo.git("rebase", topic)).toThrow();
  const worker = await mount(repo);
  expect((await readNow(worker)).summary).toMatchObject({ kind: "rebase", branch: null });
});

test("the files that were resolved are read from Git, and only those of this commit of a rebase", async () => {
  const repo = repoWith({ one: "1\n", two: "2\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  for (const name of ["one", "two"]) {
    repo.write(name, "topic\n");
    repo.git("commit", "--quiet", "-am", name);
  }
  repo.git("switch", "--quiet", "main");
  for (const name of ["one", "two"]) repo.write(name, "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  const onto = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "topic");
  expect(() => repo.git("rebase", onto)).toThrow();
  const worker = await mount(repo);
  expect((await readNow(worker)).resolved).toEqual([]);
  // In a terminal.
  repo.write("one", "both\n");
  repo.git("add", "one");
  expect(await readNow(worker)).toMatchObject({ files: [], resolved: ["one"] });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "stopped" });
  expect(await readNow(worker)).toMatchObject({ files: [{ path: "two" }], resolved: [] });
  valueOf(await resolve(worker, "two", "theirs"));
  expect((await readNow(worker)).resolved).toEqual(["two"]);
});

test("a text that only a diff takes for a binary file is not marked as one", async () => {
  const files = { "a[1].lock": "base\n", "b.lock": "\0base", "c.lock": "base\n", "d.lock": "base\n" };
  const repo = repoWith({ ...files, ".gitattributes": "*.lock -diff\nc.lock binary\nd.lock merge=binary\n" });
  const change = (side: string) => {
    for (const [name, content] of Object.entries(files)) repo.write(name, content.replace("base", side));
    repo.git("commit", "--quiet", "-am", side);
  };
  repo.git("switch", "--quiet", "-c", "topic");
  change("topic");
  const topic = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  change("main");
  const worker = await mount(repo);
  valueOf(await run(worker, "merge", { commit: topic, head: repo.git("rev-parse", "HEAD") }));
  expect(contentOf(repo, "a[1].lock")).toContain("<<<<<<<");
  expect((await readNow(worker)).files).toEqual([
    { path: "a[1].lock", kind: "bothModified" },
    { path: "b.lock", kind: "bothModified", binary: true },
    { path: "c.lock", kind: "bothModified", binary: true },
    { path: "d.lock", kind: "bothModified", binary: true },
  ]);
});

test.each(["merge", "pick", "revert"] as const)(
  "continue of a %s leaves the list of conflicts out when Git picks the comment character",
  async (action) => {
    const { repo, topic, head } = conflicting();
    repo.git("config", "core.commentChar", "auto");
    const worker = await mount(repo);
    // A revert of the first change on `main`, which a second one is on top of.
    if (action === "revert") {
      repo.write("file", "later\n");
      repo.git("commit", "--quiet", "-am", "later");
    }
    const target =
      action === "revert" ? { commit: head, head: repo.git("rev-parse", "HEAD") } : { commit: topic, head };
    expect(valueOf(await run(worker, action, target))).toEqual({ kind: "stopped" });
    repo.write("file", "both\n");
    repo.git("add", "file");
    expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
    expect(repo.git("show", "HEAD:file")).toBe("both");
    expect(messageOf(repo)).not.toContain("Conflicts");
  },
);

/** Starts the action in a terminal, where it stops at a conflict. */
const stopInTerminal = (repo: TestRepo, ...argv: string[]) => expect(() => repo.git(...argv)).toThrow();

test("continue of a cherry-pick from a terminal keeps lines of the user, and tells of the list that stays with them", async () => {
  const { repo, topic } = conflictingWithHashes();
  repo.git("config", "core.commentChar", "auto");
  stopInTerminal(repo, "cherry-pick", topic);
  const worker = await mount(repo);
  valueOf(await resolve(worker, "file", "theirs"));
  const warning = expect.objectContaining({ message: expect.stringContaining("list of the conflicts") as unknown });
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done", warning: warning as unknown });
  expect(messageOf(repo)).toBe(`topic\n\n${TICKET}\n\n# Conflicts:\n#\tfile`);
});

test("continue of a rebase from a terminal keeps lines of the user when Git picks the comment character", async () => {
  const { repo, head } = conflictingWithHashes();
  repo.git("config", "core.commentChar", "auto");
  repo.git("switch", "--quiet", "topic");
  stopInTerminal(repo, "rebase", head);
  const worker = await mount(repo);
  valueOf(await resolve(worker, "file", "theirs"));
  const value = valueOf(await step(worker, "continue"));
  expect(repo.git("rev-parse", "HEAD^")).toBe(head);
  expect(messageOf(repo).startsWith(`topic\n\n${TICKET}`)).toBe(true);
  // Newer versions of Git put their list into the message of a rebase too.
  const isListed = messageOf(repo).includes("Conflicts:");
  const warning = expect.objectContaining({ message: expect.stringContaining("list of the conflicts") as unknown });
  expect(value).toEqual({ kind: "done", ...(isListed && { warning: warning as unknown }) });
});

test("a second conflict of a cherry-pick from a terminal leaves no list with another comment character", async () => {
  const { repo, topic } = conflictingWithHashes();
  repo.git("switch", "--quiet", "topic");
  repo.write("file", "more\n");
  repo.git("commit", "--quiet", "-am", "more");
  const more = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "main");
  repo.git("config", "core.commentChar", "auto");
  stopInTerminal(repo, "cherry-pick", topic, more);
  const worker = await mount(repo);
  repo.write("file", "ours\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toMatchObject({ kind: "stopped" });
  expect(messageOf(repo)).toContain(TICKET);
  repo.write("file", "last\n");
  repo.git("add", "file");
  expect(valueOf(await step(worker, "continue"))).toEqual({ kind: "done" });
  expect(messageOf(repo)).toBe("more");
});

test.each(["merge", "pick", "rebase"] as const)(
  "a %s that a hook stopped keeps the lines with auto",
  async (action) => {
    const repo = repoWith();
    repo.git("switch", "--quiet", "-c", "topic");
    repo.write("added", "topic\n");
    repo.git("add", "added");
    repo.git("commit", "--quiet", "-m", "topic", "-m", TICKET);
    const topic = repo.git("rev-parse", "HEAD");
    repo.git("tag", "-a", "--cleanup=verbatim", "-m", "release", "-m", TICKET, "v1");
    repo.git("switch", "--quiet", "main");
    repo.write("other", "main\n");
    repo.git("add", "other");
    repo.git("commit", "--quiet", "-m", "main");
    const head = repo.git("rev-parse", "HEAD");
    if (action === "rebase") repo.git("switch", "--quiet", "topic");
    repo.git("config", "core.commentChar", "auto");
    const hook = join(repo.path, ".git/hooks/commit-msg");
    addHook(repo, "commit-msg", "exit 1");
    const worker = await mount(repo);
    const target = {
      merge: { commit: topic, head, ref: "refs/tags/v1" },
      pick: { commit: topic, head },
      rebase: { commit: head, head: topic },
    }[action];
    const started = valueOf(await run(worker, action, target));
    rmSync(hook);
    if (started.kind === "stopped") valueOf(await step(worker, "continue"));
    expect(repo.git("status", "--porcelain")).toBe("");
    expect((await readNow(worker)).summary).toBeNull();
    expect(messageOf(repo)).toContain(TICKET);
  },
);

test("a revert has the title of the commit whatever the user configured", async () => {
  const repo = repoWith();
  repo.write("file", "two\n");
  repo.git("commit", "--quiet", "-am", "second");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("config", "revert.reference", "true");
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "revert", { commit: head, head }))).toMatchObject({ kind: "done" });
  expect(repo.git("log", "-1", "--format=%s")).toBe('Revert "second"');
});

test("a review of a merge of three branches counts the parents that cannot be chosen", async () => {
  const repo = repoWith();
  for (const name of ["a", "b"]) {
    repo.git("switch", "--quiet", "-c", name, "main");
    repo.write(name, name);
    repo.git("add", name);
    repo.commit(name);
  }
  repo.git("switch", "--quiet", "main");
  repo.write("c", "c");
  repo.git("add", "c");
  repo.commit("c");
  repo.git("merge", "--quiet", "--no-edit", "a", "b");
  const head = repo.git("rev-parse", "HEAD");
  const worker = await mount(repo);
  const [first, second] = [{ hash: repo.git("rev-parse", "HEAD^1") }, { hash: repo.git("rev-parse", "a") }];
  expect(valueOf(await review(worker, { action: "revert", commit: head, head }))).toMatchObject({
    kind: "needsParent",
    parents: [first, second],
    more: 1,
  });
});

test.each([
  ["scissors", false],
  ["whitespace", true],
])("the list of conflicts with commit.cleanup=%s and any comment character", async (cleanup, isLeft) => {
  const { repo, topic, head } = conflicting();
  repo.git("config", "core.commentChar", "auto");
  repo.git("config", "commit.cleanup", cleanup);
  const worker = await mount(repo);
  expect(valueOf(await run(worker, "merge", { commit: topic, head }))).toEqual({ kind: "stopped" });
  valueOf(await resolve(worker, "file", "theirs"));
  const value = valueOf(await step(worker, "continue"));
  expect(value.kind).toBe("done");
  expect(messageOf(repo).includes("Conflicts:")).toBe(isLeft);
  expect(messageOf(repo).includes("Do not modify")).toBe(false);
  expect("warning" in value).toBe(isLeft);
});
