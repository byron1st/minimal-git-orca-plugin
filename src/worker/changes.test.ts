import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mountWorker, type TestWorker } from "orca/testing";
import { expect, onTestFinished, test, vi } from "vitest";
import { fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import { here, mount, mountOverSsh, repoWith, valueOf } from "../../test/repoWorker";
import type { ChangePick, ChangeSection, Discarded, DiscardReview } from "../protocol";
import * as main from "./main";

/** Names that a shell or a pathspec would read otherwise. `[id].tsx` also matches `i.tsx`. */
const ODD = ["*", "[id].tsx", "new\nline", "한글.txt", "-f", ":(top)x", "it's $(x)"];

const only = (section: ChangeSection, ...paths: string[]): ChangePick => ({
  files: paths.map((path) => ({ section, path })),
  all: [],
});
const all = (...sections: ChangeSection[]): ChangePick => ({ files: [], all: sections });

const read = async (worker: TestWorker) => valueOf(await worker.request("changes.read", here));
/** Each section as `kind path`, sorted. */
async function listOf(worker: TestWorker) {
  const { sections } = await read(worker);
  const names = (section: ChangeSection) => sections[section].files.map(({ kind, path }) => `${kind} ${path}`).sort();
  return { staged: names("staged"), unstaged: names("unstaged"), untracked: names("untracked") };
}
const stage = (worker: TestWorker, pick: ChangePick) => worker.request("changes.stage", { ...here, pick });
const unstage = (worker: TestWorker, pick: ChangePick) => worker.request("changes.unstage", { ...here, pick });
const commit = async (worker: TestWorker, message = "message", token?: string, branch: string | null = "main") =>
  worker.request("changes.commit", { ...here, message, branch, token: token ?? (await read(worker)).token });
const review = async (worker: TestWorker, pick: ChangePick) =>
  valueOf(await worker.request("changes.review", { ...here, pick }));
function ready(reviewed: DiscardReview) {
  if (reviewed.kind !== "ready") throw new Error(reviewed.kind);
  return reviewed;
}
const discard = async (worker: TestWorker, pick: ChangePick, token?: string) =>
  worker.request("changes.discard", { ...here, pick, token: token ?? ready(await review(worker, pick)).token });

const status = (repo: TestRepo) => repo.git("status", "--porcelain", "-uall", "--no-renames", "-z").split("\0").sort();
const pathIn = (repo: TestRepo, file: string) => join(repo.path, file);
const contentOf = (repo: TestRepo, file: string) => readFileSync(pathIn(repo, file), "utf8");
const remove = (repo: TestRepo, file: string) => rmSync(pathIn(repo, file), { recursive: true });
function put(repo: TestRepo, file: string, content = `${file}\n`): void {
  mkdirSync(dirname(pathIn(repo, file)), { recursive: true });
  writeFileSync(pathIn(repo, file), content);
}
function hook(repo: TestRepo, name: string, script: string): void {
  mkdirSync(pathIn(repo, ".git/hooks"), { recursive: true });
  writeFileSync(pathIn(repo, `.git/hooks/${name}`), `#!/bin/sh\n${script}\n`);
  chmodSync(pathIn(repo, `.git/hooks/${name}`), 0o755);
}
/** A `git` that does this before each command of the worker that has `word` in it. Tests call Git after it too. */
function beforeGit(word: string, script: string): void {
  const git = process.env.PATH?.split(":")
    .map((folder) => join(folder, "git"))
    .find((path) => existsSync(path));
  fakeProgram("git", `git=${git}\ncase " $* " in *" ${word} "*) ${script} ;; esac\nexec "$git" "$@"`);
}
function addSubmodule(repo: TestRepo): TestRepo {
  const source = initRepo();
  source.write("inside", "one\n");
  source.git("add", ".");
  source.commit("inside");
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source.path, "sub");
  repo.commit("submodule");
  return openTestRepo(pathIn(repo, "sub"));
}

test("changes.read names each file, also in new folders, and counts one in two sections once", async () => {
  const repo = repoWith({
    both: "1\n",
    edited: "1\n",
    gone: "1\n",
    old: "same\n",
    dropped: "1\n",
    ".gitignore": "ig\n",
  });
  repo.write("both", "2\n");
  repo.git("mv", "old", "new name");
  repo.git("rm", "--quiet", "dropped");
  repo.git("add", "both");
  repo.write("both", "3\n");
  repo.write("edited", "2\n");
  remove(repo, "gone");
  put(repo, "folder/a");
  put(repo, "folder/deep/b");
  put(repo, "ig");
  put(repo, "intended");
  repo.git("add", "--intent-to-add", "intended");
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({
    staged: ["deleted dropped", "modified both", "renamed new name"],
    unstaged: ["deleted gone", "modified both", "modified edited"],
    untracked: ["added folder/a", "added folder/deep/b", "added intended"],
  });
  const { total, sections, operation } = await read(worker);
  expect(sections.staged.files.find(({ kind }) => kind === "renamed")).toMatchObject({ from: "old" });
  expect(sections.untracked).toMatchObject({ count: 3, movable: 3 });
  expect(total).toBe(8);
  expect(operation).toBeNull();
  const state = valueOf(await worker.request("repo.state", here));
  // The rename counts as two there.
  expect(state).toMatchObject({ changedFiles: 9, untrackedFiles: 2 });
});

test("another repository and a submodule with changes inside cannot be staged", async () => {
  const repo = repoWith({ file: "1\n", place: "1\n" });
  const sub = addSubmodule(repo);
  sub.write("inside", "two\n");
  put(repo, "other/file");
  openTestRepo(pathIn(repo, "other")).git("init", "--quiet");
  const nested = openTestRepo(pathIn(repo, "other"));
  nested.git("add", ".");
  nested.commit("nested");
  remove(repo, "place");
  repo.git("clone", "--quiet", nested.path, pathIn(repo, "place"));
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({
    staged: [],
    unstaged: ["repository place", "submoduleInside sub"],
    untracked: ["repository other"],
  });
  expect((await read(worker)).sections.unstaged).toMatchObject({ count: 2, movable: 0 });
  const pick = { files: [{ section: "unstaged" as const, path: "place" }], all: ["unstaged", "untracked"] as const };
  const before = status(repo);
  expect(valueOf(await stage(worker, { ...pick, all: [...pick.all] }))).toEqual({ kind: "moved" });
  expect(await review(worker, { ...pick, all: [...pick.all] })).toEqual({ kind: "moved" });
  expect(status(repo)).toEqual(before);
  expect(existsSync(pathIn(repo, "place/.git"))).toBe(true);

  sub.git("commit", "--quiet", "-am", "two");
  expect((await listOf(worker)).unstaged).toContain("submodule sub");
  expect(await review(worker, all("unstaged"))).toEqual({ kind: "moved" });
  expect(valueOf(await stage(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["submodule sub"]);
});

test("the fingerprint follows what is staged, also when the counts stay the same", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  const worker = await mount(repo);
  const { fingerprint } = valueOf(await worker.request("repo.state", here));
  const check = async () => valueOf(await worker.request("repo.check", { ...here, fingerprint }));
  expect(await check()).toEqual({ changed: false });
  repo.git("add", "file");
  expect(await check()).toEqual({ changed: true });
  repo.git("reset", "--quiet");
  expect(await check()).toEqual({ changed: false });
});

test.each([
  ["local", mount],
  ["over SSH", mountOverSsh],
] as const)("%s, files with odd names are staged, unstaged, discarded and committed one by one", async (_, open) => {
  const repo = repoWith({ "i.tsx": "1\n", ...Object.fromEntries(ODD.map((name) => [name, "1\n"])) });
  for (const name of ["i.tsx", ...ODD]) repo.write(name, "2\n");
  for (const name of ODD) put(repo, `new/${name}`);
  const worker = await open(repo);
  for (const name of ODD) {
    expect(valueOf(await stage(worker, only("unstaged", name)))).toEqual({ kind: "done" });
    expect((await listOf(worker)).staged).toEqual([`modified ${name}`]);
    expect(valueOf(await unstage(worker, only("staged", name)))).toEqual({ kind: "done" });
    expect((await listOf(worker)).staged).toEqual([]);
  }
  expect(valueOf(await discard(worker, only("unstaged", "[id].tsx", "*")))).toEqual({ kind: "done" });
  expect(valueOf(await discard(worker, only("untracked", "new/*", "new/[id].tsx")))).toEqual({ kind: "done" });
  expect(contentOf(repo, "[id].tsx")).toBe("1\n");
  expect(contentOf(repo, "i.tsx")).toBe("2\n");
  expect(status(repo)).toHaveLength(1 + (1 + ODD.length - 2) + (ODD.length - 2));
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 6 + 5 });
  expect(status(repo)).toEqual([""]);
});

test("more than 500 files are cut off in the list, and a whole section takes them all", async () => {
  const repo = repoWith();
  for (let at = 0; at < 620; at++) put(repo, `many/${at}`);
  const worker = await mount(repo);
  const { sections, total } = await read(worker);
  expect(sections.untracked.files).toHaveLength(500);
  expect([sections.untracked.count, total]).toEqual([620, 620]);
  expect(valueOf(await stage(worker, all("untracked")))).toEqual({ kind: "done" });
  expect((await read(worker)).sections.staged.count).toBe(620);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(ready(await review(worker, all("untracked")))).toMatchObject({ count: 620, untrackedCount: 620 });
  expect(valueOf(await discard(worker, all("untracked")))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual([""]);
});

test("staging a file that is gone answers moved, and unstaging a rename takes back both paths", async () => {
  const repo = repoWith({ old: "same\n" });
  repo.git("mv", "old", "new");
  const worker = await mount(repo);
  expect(valueOf(await stage(worker, only("untracked", "nothing")))).toEqual({ kind: "moved" });
  expect(valueOf(await unstage(worker, only("staged", "nothing")))).toEqual({ kind: "moved" });
  expect(valueOf(await unstage(worker, only("staged", "new")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["deleted old"], untracked: ["added new"] });
});

test("what only the index still has stays staged", async () => {
  const repo = repoWith({ edited: "1\n", gone: "1\n" });
  put(repo, "lost", "only copy\n");
  put(repo, "there");
  repo.write("edited", "only copy\n");
  repo.git("add", ".");
  for (const file of ["edited", "gone", "lost"]) remove(repo, file);
  const worker = await mount(repo);
  const before = status(repo);
  // Staging the deletion of an older file leaves its last commit. Of a new one, nothing would be left.
  expect(valueOf(await stage(worker, only("unstaged", "lost")))).toEqual({
    kind: "done",
    kept: { files: ["lost"], count: 1 },
  });
  expect(status(repo)).toEqual(before);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({
    kind: "done",
    kept: { files: ["edited", "lost"], count: 2 },
  });
  expect((await listOf(worker)).staged).toEqual(["added lost", "modified edited"]);
  expect(valueOf(await discard(worker, only("unstaged", "edited", "lost")))).toEqual({ kind: "done" });
  expect(["edited", "lost"].map((file) => contentOf(repo, file))).toEqual(["only copy\n", "only copy\n"]);
  remove(repo, "edited");
  expect(valueOf(await stage(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["added lost", "deleted edited", "deleted gone"]);
});

/** Every way in which a file can differ from the last commit, with what is staged once it was picked. */
test.each<[string, (repo: TestRepo) => void, string[]]>([
  ["an edit", (repo) => repo.write("file", "2\n"), ["modified file"]],
  ["a deletion", (repo) => remove(repo, "file"), ["deleted file"]],
  ["a new file", (repo) => put(repo, "new/file"), ["added new/file"]],
  ["another mode", (repo) => chmodSync(pathIn(repo, "file"), 0o755), ["modified file"]],
  ["a new link", (repo) => symlinkSync("d", pathIn(repo, "link")), ["added link"]],
  [
    "a link in the place of a file",
    (repo) => {
      remove(repo, "file");
      symlinkSync("d/f", pathIn(repo, "file"));
    },
    ["modified file"],
  ],
  [
    "a file added with intent, and an empty one",
    (repo) => {
      put(repo, "intended");
      put(repo, "empty", "");
      repo.git("add", "--intent-to-add", "intended", "empty");
    },
    ["added empty", "added intended"],
  ],
  [
    "a link in the place of a folder",
    (repo) => {
      const outside = newPath("outside");
      renameSync(pathIn(repo, "d"), outside);
      symlinkSync(outside, pathIn(repo, "d"));
    },
    ["added d", "deleted d/f", "deleted d/g"],
  ],
  [
    "a folder in the place of a file",
    (repo) => {
      remove(repo, "file");
      put(repo, "file/deep/new");
    },
    ["added file/deep/new", "deleted file"],
  ],
  [
    "a file outside of a sparse checkout",
    (repo) => {
      repo.git("sparse-checkout", "set", "--no-cone", "/file");
      put(repo, "d/new");
    },
    ["added d/new"],
  ],
  [
    "a file with a clean filter",
    (repo) => {
      repo.git("config", "filter.upper.clean", "tr a-z A-Z");
      repo.write(".git/info/attributes", "file filter=upper\n");
      repo.write("file", "shout\n");
      // Git takes a file with a filter for edited when it is as new as the index. `git add` has that too.
      utimesSync(pathIn(repo, "file"), 1, 1);
    },
    ["modified file"],
  ],
])("stages %s, by itself and with the whole section, and takes it back", async (_, change, staged) => {
  const repo = repoWith();
  put(repo, "d/f");
  put(repo, "d/g");
  repo.write("file", "1\n");
  repo.git("add", ".");
  repo.commit("folder");
  change(repo);
  const worker = await mount(repo);
  const before = await listOf(worker);
  const { sections } = await read(worker);
  const files = (["unstaged", "untracked"] as const).flatMap((section) =>
    sections[section].files.map(({ path }) => ({ section, path })),
  );
  for (const pick of [{ files, all: [] }, all("unstaged", "untracked")]) {
    expect(valueOf(await stage(worker, pick))).toEqual({ kind: "done" });
    expect(await listOf(worker)).toEqual({ staged, unstaged: [], untracked: [] });
    expect(() => repo.git("fsck", "--no-dangling")).not.toThrow();
    if (staged.join() === "modified file" && contentOf(repo, "file") === "shout\n") {
      expect(repo.git("show", ":file")).toBe("SHOUT");
    }
    expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
    const after = await listOf(worker);
    expect(after.staged).toEqual([]);
    expect([...after.unstaged, ...after.untracked]).toEqual([...before.unstaged, ...before.untracked]);
  }
});

test("staging takes all files or none of them", async () => {
  const repo = repoWith({ a: "1\n" });
  repo.git("config", "core.autocrlf", "true");
  repo.git("config", "core.safecrlf", "true");
  repo.write("a", "1\r\n2\r\n");
  put(repo, "mixed", "1\n2\r\n");
  const worker = await mount(repo);
  const before = status(repo);
  expect(await stage(worker, all("unstaged", "untracked"))).toMatchObject({
    ok: false,
    error: { code: "git_failed", detail: /mixed/ },
  });
  expect(status(repo)).toEqual(before);
  expect(valueOf(await stage(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["modified a"]);
});

test("10,000 files are staged, taken back and deleted", async () => {
  const repo = repoWith();
  for (let at = 0; at < 10_000; at++) put(repo, `many/folder ${at % 50}/a file with a long name ${at}`, `${at}`);
  const worker = await mount(repo);
  expect(valueOf(await stage(worker, all("untracked")))).toEqual({ kind: "done" });
  expect((await read(worker)).sections.staged.count).toBe(10_000);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(valueOf(await discard(worker, all("untracked")))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual([""]);
}, 60_000);

test("a file added with intent that is gone is taken out of the index by staging, and never discarded", async () => {
  const repo = repoWith();
  put(repo, "gone");
  put(repo, "empty", "");
  repo.git("add", "--intent-to-add", "gone");
  repo.git("add", "empty");
  repo.commit("empty");
  // That one is an empty file of the last commit, and can come back.
  remove(repo, "empty");
  remove(repo, "gone");
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["deleted empty"], untracked: ["deleted gone"] });
  expect(await review(worker, all("untracked"))).toEqual({ kind: "moved" });
  expect(ready(await review(worker, all("unstaged", "untracked")))).toMatchObject({ count: 1, untrackedCount: 0 });
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(["empty", "gone"].map((file) => existsSync(pathIn(repo, file)))).toEqual([true, false]);
  expect(valueOf(await stage(worker, all("untracked")))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual([""]);
});

test("a file that cannot be picked is not named as one to select too", async () => {
  const repo = repoWith({ a: "1\n" });
  remove(repo, "a");
  repo.git("init", "--quiet", pathIn(repo, "a/nested"));
  put(repo, "a/nested/file");
  put(repo, "a/new");
  const worker = await mount(repo);
  expect((await listOf(worker)).untracked).toEqual(["added a/new", "repository a/nested"]);
  expect(await stage(worker, only("unstaged", "a"))).toMatchObject({
    ok: false,
    error: { code: "dirty_conflict", files: ["a/new"] },
  });
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({
    staged: ["added a/new", "deleted a"],
    unstaged: [],
    untracked: ["repository a/nested"],
  });
});

test("a file and the folder in its place are staged and unstaged only together, and never an ignored file", async () => {
  const repo = repoWith({ a: "1\n", ".gitignore": "ig\n" });
  remove(repo, "a");
  put(repo, "a/ig");
  const worker = await mount(repo);
  expect(valueOf(await stage(worker, only("unstaged", "a")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({ staged: ["deleted a"], unstaged: [], untracked: [] });
  repo.git("reset", "--quiet");

  put(repo, "a/b");
  const refused = { ok: false, error: { code: "dirty_conflict", files: ["a/b"] } };
  expect(await stage(worker, only("unstaged", "a"))).toMatchObject(refused);
  expect(await stage(worker, only("untracked", "a/b"))).toMatchObject({ ok: false, error: { files: ["a"] } });
  expect((await listOf(worker)).staged).toEqual([]);
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["added a/b", "deleted a"]);
  expect(await unstage(worker, only("staged", "a"))).toMatchObject(refused);
  expect((await listOf(worker)).staged).toHaveLength(2);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual([]);
});

test("new files get the folder names of the index where the disk ignores the case", async () => {
  const repo = repoWith();
  for (const file of ["Components/Button.tsx", "lib/a"]) put(repo, file);
  repo.git("add", ".");
  repo.commit("folders");
  const files = ["components/Input.tsx", "components/new/Deep.tsx", "LIB/b", "lib/c", "other/d"];
  for (const file of files) put(repo, file);
  const worker = await mount(repo);
  const staged = async () => {
    expect(valueOf(await stage(worker, only("untracked", ...files)))).toEqual({ kind: "done" });
    return repo.git("diff", "--cached", "--name-only").trim().split("\n").sort();
  };
  expect(await staged()).toEqual([...files].sort());
  repo.git("reset", "--quiet");
  repo.git("config", "core.ignoreCase", "true");
  const spelled = ["Components/Input.tsx", "Components/new/Deep.tsx", "lib/b", "lib/c", "other/d"];
  // On such a disk, a file is there under both names.
  for (const file of spelled) put(repo, file);
  expect(await staged()).toEqual(spelled);
});

test("the files of a folder that an ignored link replaces are staged as deleted", async () => {
  const repo = repoWith({ other: "1\n" });
  for (const file of ["packages/core/a", "packages/core/-b"]) put(repo, file);
  repo.git("add", ".");
  repo.write(".gitignore", "core\n");
  repo.git("add", ".gitignore");
  repo.commit("packages");
  const target = newPath("target");
  mkdirSync(target);
  writeFileSync(join(target, "a"), "not ours\n");
  remove(repo, "packages/core");
  symlinkSync(target, pathIn(repo, "packages/core"));
  repo.write("other", "2\n");
  const worker = await mount(repo);
  expect(valueOf(await stage(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({
    staged: ["deleted packages/core/-b", "deleted packages/core/a", "modified other"],
    unstaged: [],
    untracked: [],
  });
});

test("staging takes an ignored file that is tracked, and one that was added with intent", async () => {
  const repo = repoWith({ file: "1\n" });
  put(repo, "ig");
  put(repo, "later");
  repo.git("add", "ig");
  repo.write(".gitignore", "ig\nlater\n");
  repo.git("add", ".gitignore");
  repo.commit("ignored");
  repo.write("ig", "2\n");
  repo.git("add", "--force", "--intent-to-add", "later");
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["modified ig"], untracked: ["added later"] });
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["added later", "modified ig"]);
});

test("a commit has what is staged and the message as written, on a branch without commits too", async () => {
  const repo = initRepo();
  put(repo, "a");
  put(repo, "b");
  repo.git("config", "user.name", "Ada");
  repo.git("config", "user.email", "ada@example.com");
  const worker = await mount(repo);
  valueOf(await stage(worker, only("untracked", "a", "b")));
  valueOf(await unstage(worker, only("staged", "b")));
  expect(valueOf(await commit(worker, "\n  Fix\n\n# not a comment\n한글  \n\n"))).toEqual({ kind: "done", files: 1 });
  expect(repo.git("log", "-1", "--format=%B")).toBe("Fix\n\n# not a comment\n한글");
  expect(repo.git("ls-tree", "-r", "--name-only", "HEAD")).toBe("a");
  repo.git("mv", "a", "c");
  repo.write("b", "edited, not staged\n");
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 1 });
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: [], untracked: ["added b"] });
  expect(valueOf(await commit(worker))).toEqual({ kind: "nothing" });
});

test("nothing is committed when what is staged, HEAD or the branch is not what the user saw", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  const { token } = await read(worker);
  const head = repo.git("rev-parse", "HEAD");
  repo.write("file", "3\n");
  repo.git("add", "file");
  expect(valueOf(await commit(worker, "x", token))).toEqual({ kind: "moved" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  repo.git("switch", "--quiet", "-c", "other");
  expect(valueOf(await commit(worker, "x", token, "other"))).toEqual({ kind: "moved" });
  repo.git("switch", "--quiet", "main");
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  // An edit that is not staged is not a part of the commit.
  repo.write("file", "4\n");
  expect(valueOf(await commit(worker, "x", token))).toEqual({ kind: "done", files: 1 });
  expect(repo.git("show", "HEAD:file")).toBe("2");
});

test("nothing is committed on another branch than the one on the screen, even with the newest list", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", ".");
  const worker = await mount(repo);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("switch", "--quiet", "-c", "other");
  expect(valueOf(await commit(worker))).toEqual({ kind: "moved", head: true });
  repo.git("switch", "--quiet", "--detach");
  expect(valueOf(await commit(worker, "x", undefined, "other"))).toEqual({ kind: "moved", head: true });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(valueOf(await commit(worker, "x", undefined, null))).toEqual({ kind: "done", files: 1 });
});

test("a hook stops a commit, changes one, and gets no setting of ours", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  hook(repo, "pre-commit", "echo 'lint: 2 problems'; env > ../hook-env 2>/dev/null; exit 3");
  expect(valueOf(await commit(worker))).toEqual({ kind: "refused", isHook: true, detail: "lint: 2 problems" });
  expect((await listOf(worker)).staged).toEqual(["modified file"]);
  const env = readFileSync(join(repo.path, "../hook-env"), "utf8");
  expect(env).toContain("GIT_INDEX_FILE");
  expect(env).not.toContain("LITERAL_PATHSPECS");

  hook(repo, "pre-commit", "git reset --quiet");
  // Git makes an empty commit then.
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 0, isChanged: true });
  repo.git("add", "file");
  hook(repo, "pre-commit", "echo more > more; git add more");
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 2, isChanged: true });
});

test("a commit without a name, or without a working signature, is not made", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  repo.git("config", "--unset", "user.email");
  expect(valueOf(await commit(worker))).toEqual({ kind: "noIdentity" });
  repo.git("config", "user.email", "ada@example.com");
  repo.git("config", "commit.gpgSign", "true");
  repo.git("config", "gpg.program", "false");
  const head = repo.git("rev-parse", "HEAD");
  const unsigned = valueOf(await commit(worker));
  expect(unsigned).toEqual({ kind: "refused", detail: expect.stringMatching(/failed to/) });
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect((await listOf(worker)).staged).toEqual(["modified file"]);
});

test("a failure of Git itself is not blamed on a hook", async () => {
  const repo = repoWith();
  repo.git("update-index", "--add", "--cacheinfo", `100644,${"1".repeat(40)},missing`);
  const worker = await mount(repo);
  expect(valueOf(await commit(worker))).toEqual({
    kind: "refused",
    detail: expect.stringContaining("Error building trees"),
  });
});

test("a hook that commits by itself and then fails is not told as no commit", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  const byHook = (...subjects: string[]) =>
    subjects.map((subject) => `git update-ref HEAD $(git commit-tree $(git write-tree) -p HEAD -m ${subject})`);
  hook(repo, "pre-commit", [...byHook("hook"), "exit 1"].join("\n"));
  expect(valueOf(await commit(worker))).toMatchObject({ kind: "done", files: 1, warning: { code: "git_failed" } });
  expect(repo.git("log", "-1", "--format=%s")).toBe("hook");
  // Two of them are not a commit that we can describe.
  repo.write("file", "3\n");
  repo.git("add", "file");
  hook(repo, "pre-commit", [...byHook("one", "two"), "exit 1"].join("\n"));
  expect(await commit(worker)).toMatchObject({ ok: false, error: { unsettled: true } });
});

test("what is staged while the name is looked up is not committed", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  put(repo, "secret");
  const worker = await mount(repo);
  const { token } = await read(worker);
  beforeGit("user.name", `"$git" -C '${repo.path}' add secret`);
  expect(valueOf(await commit(worker, "x", token))).toEqual({ kind: "moved" });
  expect(repo.git("ls-tree", "--name-only", "HEAD")).toBe("file");
});

test.each([
  ["local", mount],
  ["over SSH", mountOverSsh],
] as const)("%s, a hook reads files as the user does, and Git still speaks English", async (_, open) => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  vi.stubEnv("LC_ALL", undefined);
  vi.stubEnv("LANG", "C.UTF-8");
  vi.stubEnv("LANGUAGE", "ko");
  const worker = await open(repo);
  const seen = newPath("locale");
  hook(repo, "pre-commit", `locale > '${seen}'`);
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 1 });
  const locale = readFileSync(seen, "utf8");
  expect(locale).toMatch(/^LC_CTYPE="?C\.UTF-8"?$/m);
  expect(locale).toMatch(/^LC_MESSAGES="?C"?$/m);
  expect(locale).toMatch(/^LANGUAGE=$/m);
  expect(locale).toMatch(/^LC_ALL=$/m);
});

test("a commit that was made before Git failed is a success with a warning", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  const token = (await read(worker)).token;
  beforeGit("commit", `"$git" "$@"; echo 'fatal: late' >&2; exit 128`);
  expect(valueOf(await commit(worker, "made", token))).toMatchObject({
    kind: "done",
    files: 1,
    warning: { code: "git_failed" },
  });
  expect(repo.git("log", "-1", "--format=%s")).toBe("made");
});

test("a locked index stops staging, committing and discarding before anything is changed", async () => {
  const repo = repoWith({ file: "1\n", staged: "1\n" });
  repo.write("file", "2\n");
  repo.write("staged", "2\n");
  repo.git("add", "staged");
  put(repo, "new");
  const worker = await mount(repo);
  const { token } = ready(await review(worker, all("unstaged", "untracked")));
  put(repo, ".git/index.lock", "");
  const locked = { ok: false, error: { code: "repo_locked" } };
  expect(await stage(worker, all("untracked"))).toMatchObject(locked);
  expect(await unstage(worker, all("staged"))).toMatchObject(locked);
  expect(await commit(worker)).toMatchObject(locked);
  expect(await discard(worker, all("unstaged", "untracked"), token)).toMatchObject(locked);
  expect(contentOf(repo, "new")).toBe("new\n");
  expect(contentOf(repo, "file")).toBe("2\n");
  expect(existsSync(pathIn(repo, ".git/index.lock"))).toBe(true);
});

test("discard takes files back to the staged version or the last commit, and deletes new ones", async () => {
  const repo = repoWith({
    both: "1\n",
    edited: "1\n",
    gone: "1\n",
    ".gitignore": "ig\n",
    other: "1\n",
  });
  symlinkSync("edited", pathIn(repo, "link"));
  put(repo, "d/gone", "1\n");
  repo.git("add", ".");
  repo.commit("link");
  repo.write("both", "2\n");
  repo.git("add", "both");
  repo.write("both", "3\n");
  repo.write("edited", "2\n");
  repo.write("other", "2\n");
  remove(repo, "gone");
  remove(repo, "d");
  remove(repo, "link");
  symlinkSync("d", pathIn(repo, "link"));
  put(repo, "new/a");
  put(repo, "new/ig");
  put(repo, "intended");
  repo.git("add", "--intent-to-add", "intended");
  mkdirSync(pathIn(repo, "real"));
  put(repo, "real/ig", "kept\n");
  symlinkSync("real", pathIn(repo, "new link"));
  const worker = await mount(repo);
  const pick = {
    files: ["both", "edited", "gone", "d/gone", "link"].map((path) => ({ section: "unstaged" as const, path })),
    all: ["untracked" as const],
  };
  expect(ready(await review(worker, pick))).toMatchObject({ count: 8, stagedCount: 1, untrackedCount: 3 });
  expect(valueOf(await discard(worker, pick))).toEqual({ kind: "done" });
  expect(["both", "edited", "gone", "d/gone", "other"].map((file) => contentOf(repo, file))).toEqual([
    ...["2\n", "1\n", "1\n", "1\n", "2\n"],
  ]);
  expect(readlinkSync(pathIn(repo, "link"))).toBe("edited");
  expect(["new/a", "intended", "new link"].map((file) => existsSync(pathIn(repo, file)))).toEqual([
    false,
    false,
    false,
  ]);
  expect(["new/ig", "real/ig"].map((file) => existsSync(pathIn(repo, file)))).toEqual([true, true]);
  expect(await listOf(worker)).toEqual({ staged: ["modified both"], unstaged: ["modified other"], untracked: [] });
});

test.each<[string, ChangePick, (repo: TestRepo) => void]>([
  ["an edit", only("unstaged", "file"), (repo) => repo.write("file", "3\n")],
  ["a staged version", only("unstaged", "file"), (repo) => repo.git("add", "file")],
  [
    "another staged version",
    only("unstaged", "file"),
    (repo) => {
      repo.git(
        "update-index",
        "--cacheinfo",
        `100644,${repo.gitWith({ input: "x\n" }, "hash-object", "-w", "--stdin")},file`,
      );
    },
  ],
  ["a file that is gone", only("untracked", "new"), (repo) => remove(repo, "new")],
  ["a new text", only("untracked", "new"), (repo) => repo.write("new", "more\n")],
  ["another new file", all("untracked"), (repo) => put(repo, "newer")],
  [
    "a link to another place",
    only("untracked", "link"),
    (repo) => {
      remove(repo, "link");
      symlinkSync("elsewhere", pathIn(repo, "link"));
    },
  ],
  [
    "a link to another folder",
    only("untracked", "folder link"),
    (repo) => {
      remove(repo, "folder link");
      symlinkSync(".git/refs", pathIn(repo, "folder link"));
    },
  ],
  [
    "a file in the place of a link",
    only("untracked", "link"),
    (repo) => {
      remove(repo, "link");
      // Git hashes a link like a file with its target in it.
      repo.write("link", "file");
    },
  ],
])("discard changes nothing after %s since the review", async (_, pick, change) => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  put(repo, "new");
  symlinkSync("file", pathIn(repo, "link"));
  symlinkSync(".git", pathIn(repo, "folder link"));
  const worker = await mount(repo);
  const { token } = ready(await review(worker, pick));
  change(repo);
  const [before, text] = [status(repo), contentOf(repo, "file")];
  expect(valueOf(await discard(worker, pick, token))).toEqual({ kind: "moved" });
  expect(status(repo)).toEqual(before);
  expect(contentOf(repo, "file")).toBe(text);
  expect(lstatSync(pathIn(repo, "folder link")).isSymbolicLink()).toBe(true);
});

test("discard does not delete what is in the place of a deleted file", async () => {
  const repo = repoWith({ a: "1\n", ".gitignore": "ig\n" });
  put(repo, "d/f");
  repo.git("add", ".");
  repo.commit("folder");
  remove(repo, "a");
  put(repo, "a/ig", "ignored\n");
  const worker = await mount(repo);
  const refused = (...files: string[]) => ({ ok: false, error: { code: "dirty_conflict", files } });
  const pick = only("unstaged", "a");
  expect(await worker.request("changes.review", { ...here, pick })).toMatchObject(refused("a/ig"));
  expect(await discard(worker, pick, "any")).toMatchObject(refused("a/ig"));
  expect(contentOf(repo, "a/ig")).toBe("ignored\n");

  remove(repo, "a/ig");
  put(repo, "a/new");
  expect(await discard(worker, pick, "any")).toMatchObject(refused("a/new"));
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(contentOf(repo, "a")).toBe("1\n");

  // Git would write through the link.
  const outside = newPath("outside");
  renameSync(pathIn(repo, "d"), outside);
  rmSync(join(outside, "f"));
  symlinkSync(outside, pathIn(repo, "d"));
  expect(await discard(worker, only("unstaged", "d/f"), "any")).toMatchObject(refused("d"));
  expect(existsSync(join(outside, "f"))).toBe(false);
});

test.each<[string, (path: string) => void]>([
  ["without a commit", () => undefined],
  [
    "on a branch without a commit",
    (path) => {
      const nested = openTestRepo(path);
      nested.git("config", "user.name", "Ada");
      nested.git("config", "user.email", "ada@example.com");
      nested.write("old", "1\n");
      nested.git("add", "old");
      nested.git("commit", "--quiet", "-m", "old");
      nested.git("switch", "--quiet", "--orphan", "new");
    },
  ],
])("discard does not delete a repository %s in the place of a deleted file", async (_, prepare) => {
  const repo = repoWith({ api: "1\n", edited: "1\n" });
  remove(repo, "api");
  repo.git("init", "--quiet", pathIn(repo, "api"));
  prepare(pathIn(repo, "api"));
  put(repo, "api/src/work", "days\n");
  repo.write("edited", "2\n");
  put(repo, "new");
  const worker = await mount(repo);
  const refused = { ok: false, error: { code: "dirty_conflict", files: ["api"] } };
  for (const pick of [only("unstaged", "api"), all("unstaged"), all("unstaged", "untracked")]) {
    expect(await worker.request("changes.review", { ...here, pick })).toMatchObject(refused);
    expect(await discard(worker, pick, "any")).toMatchObject(refused);
  }
  expect(["api/src/work", "edited", "new"].map((file) => contentOf(repo, file))).toEqual(["days\n", "2\n", "new\n"]);
  expect(existsSync(pathIn(repo, "api/.git/HEAD"))).toBe(true);
});

test("discard looks at the place of deleted files last, and restores before it deletes", async () => {
  const repo = repoWith({ gone: "1\n", edited: "1\n" });
  remove(repo, "gone");
  repo.write("edited", "2\n");
  put(repo, "new");
  const worker = await mount(repo);
  const pick = all("unstaged", "untracked");
  const { token } = ready(await review(worker, pick));
  const [log, file] = [newPath("log"), pathIn(repo, "gone/work")];
  const path = process.env.PATH;
  beforeGit("hash-object", `mkdir -p '${dirname(file)}'; echo work > '${file}'`);
  expect(await discard(worker, pick, token)).toMatchObject({ ok: false, error: { files: ["gone/work"] } });
  expect([contentOf(repo, "gone/work"), contentOf(repo, "edited")]).toEqual(["work\n", "2\n"]);

  remove(repo, "gone");
  vi.stubEnv("PATH", path);
  for (const word of ["restore", "clean"]) beforeGit(word, `echo ${word} >> '${log}'`);
  expect(valueOf(await discard(worker, pick, token))).toEqual({ kind: "done" });
  expect(readFileSync(log, "utf8")).toBe("restore\nclean\n");
});

test.each([
  ["a new file has the place of a deleted one", "gone/new", "edited"],
  ["rules to ignore it come back", "new", ".gitignore"],
])("when %s, it is deleted first, and an edit in the meantime stays", async (_, added, kept) => {
  const repo = repoWith({ ".gitignore": "new\n", gone: "1\n", edited: "1\n" });
  repo.write(".gitignore", added === "new" ? "nothing\n" : "ig\n");
  repo.write("edited", "2\n");
  remove(repo, "gone");
  put(repo, added);
  const worker = await mount(repo);
  const pick = all("unstaged", "untracked");
  const { token } = ready(await review(worker, pick));
  const path = process.env.PATH;
  beforeGit("clean", `echo typed > '${pathIn(repo, kept)}'`);
  const stopped = valueOf(await discard(worker, pick, token));
  expect(stopped).toMatchObject({ kind: "partial", deleted: 1, restored: 0, missing: [] });
  expect(contentOf(repo, kept)).toBe("typed\n");
  expect(existsSync(pathIn(repo, added))).toBe(false);
  vi.stubEnv("PATH", path);
  expect(valueOf(await discard(worker, pick))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual([""]);
});

test.each([
  ["upper and lower case", "Readme.md", "README.md"],
  ["how an accent is written", "caf\u00e9", "cafe\u0301"],
])("discard does not delete a new file whose name differs from a tracked one only in %s", async (_, tracked, added) => {
  const repo = repoWith({ [tracked]: "1\n" });
  repo.git("config", "core.ignoreCase", "false");
  repo.git("config", "core.precomposeUnicode", "false");
  put(repo, added, "2\n");
  put(repo, "other");
  const worker = await mount(repo);
  const refused = { ok: false, error: { code: "dirty_conflict", files: [added, tracked] } };
  for (const pick of [only("untracked", added), all("unstaged", "untracked")]) {
    expect(await worker.request("changes.review", { ...here, pick })).toMatchObject(refused);
    expect(await discard(worker, pick, "any")).toMatchObject(refused);
  }
  expect([contentOf(repo, tracked), contentOf(repo, added)]).toEqual(["1\n", "2\n"]);
  expect(valueOf(await discard(worker, only("untracked", "other")))).toEqual({ kind: "done" });
});

test("a deleted file does not come back over what has its name in another case", async () => {
  const repo = repoWith({ foo: "1\n" });
  put(repo, "dir/x", "1\n");
  repo.git("add", ".");
  repo.commit("folder");
  repo.git("config", "core.ignoreCase", "false");
  remove(repo, "foo");
  remove(repo, "dir");
  put(repo, "Foo/work");
  put(repo, "Dir", "work\n");
  const worker = await mount(repo);
  for (const [path, inTheWay] of [
    ["foo", "Foo/work"],
    ["dir/x", "Dir"],
  ]) {
    expect(await discard(worker, only("unstaged", path), "any")).toMatchObject({
      ok: false,
      error: { code: "dirty_conflict", files: [inTheWay] },
    });
  }
});

test("without links on the disk, an edit of the file that stands for one is seen", async () => {
  const repo = repoWith();
  symlinkSync("file", pathIn(repo, "link"));
  repo.git("add", "link");
  repo.commit("link");
  repo.git("config", "core.symlinks", "false");
  remove(repo, "link");
  repo.write("link", "edit 1");
  const worker = await mount(repo);
  const pick = only("unstaged", "link");
  const { token } = ready(await review(worker, pick));
  repo.write("link", "edit 2");
  expect(valueOf(await discard(worker, pick, token))).toEqual({ kind: "moved" });
  expect(contentOf(repo, "link")).toBe("edit 2");
  expect(valueOf(await discard(worker, pick))).toEqual({ kind: "done" });
  expect(contentOf(repo, "link")).toBe("file");
});

test("a filter gets no setting of ours when files are restored", async () => {
  const repo = repoWith({ "[id].tsx": "1\n", "i.tsx": "1\n" });
  const env = newPath("env");
  repo.write(".git/info/attributes", "*.tsx filter=spy\n");
  repo.git("config", "filter.spy.smudge", `env > '${env}'; cat`);
  for (const file of ["[id].tsx", "i.tsx"]) repo.write(file, "2\n");
  const worker = await mount(repo);
  expect(valueOf(await discard(worker, only("unstaged", "[id].tsx")))).toEqual({ kind: "done" });
  expect([contentOf(repo, "[id].tsx"), contentOf(repo, "i.tsx")]).toEqual(["1\n", "2\n"]);
  expect(readFileSync(env, "utf8")).not.toContain("LITERAL_PATHSPECS");
});

test("a discard that stops halfway says which files are done, missing and left", async () => {
  const repo = repoWith({ a: "1\n", "b.bin": "1\n", ".gitattributes": "*.bin filter=broken\n" });
  repo.write("a", "2\n");
  repo.write("b.bin", "2\n");
  put(repo, "new");
  repo.git("config", "filter.broken.smudge", "false");
  repo.git("config", "filter.broken.clean", "cat");
  repo.git("config", "filter.broken.required", "true");
  const worker = await mount(repo);
  const partial = valueOf(await discard(worker, all("unstaged", "untracked"))) as Extract<
    Discarded,
    { kind: "partial" }
  >;
  // The new file is only deleted after that.
  expect(partial).toMatchObject({ kind: "partial", deleted: 0, error: { code: "git_failed" } });
  expect(partial.left).toContain("new");
  expect(contentOf(repo, "new")).toBe("new\n");
  expect(partial.missing).toContain("b.bin");
  expect(partial.restored + partial.missing.length + partial.left.length).toBe(3);
  repo.git("config", "filter.broken.smudge", "cat");
  expect(valueOf(await discard(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect(contentOf(repo, "b.bin")).toBe("1\n");
});

test("discard keeps a new file that changes while the others are restored", async () => {
  const repo = repoWith({ a: "1\n", ".gitattributes": "a filter=slow\n" });
  repo.write("a", "2\n");
  put(repo, "new", "reviewed\n");
  // The filter runs in the middle of `git restore`.
  repo.git("config", "filter.slow.smudge", `echo later > '${pathIn(repo, "new")}'; cat`);
  const worker = await mount(repo);
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toMatchObject({
    kind: "partial",
    restored: 1,
    deleted: 0,
    left: ["new"],
  });
  expect([contentOf(repo, "a"), contentOf(repo, "new")]).toEqual(["1\n", "later\n"]);
  // Nobody has changed anything: both halves are done.
  repo.git("config", "filter.slow.smudge", "cat");
  repo.write("a", "2\n");
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(existsSync(pathIn(repo, "new"))).toBe(false);
});

test("during a merge the files are listed, and nothing can be staged, discarded or committed", async () => {
  const repo = repoWith({ file: "1\n", other: "1\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  repo.write("file", "topic\n");
  repo.write("more", "topic\n");
  repo.git("add", ".");
  repo.commit("topic");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "main");
  repo.write("other", "2\n");
  expect(() => repo.git("merge", "--quiet", "topic")).toThrow();
  const worker = await mount(repo);
  const { operation, conflicts, token, total } = await read(worker);
  expect([conflicts, total]).toEqual([1, 3]);
  expect(operation).toMatchObject({ summary: { kind: "merge" }, files: [{ path: "file", kind: "bothModified" }] });
  expect(await listOf(worker)).toEqual({ staged: ["added more"], unstaged: ["modified other"], untracked: [] });
  const before = status(repo);
  const pick = all("unstaged");
  for (const [name, input] of [
    ["changes.stage", { pick }],
    ["changes.unstage", { pick: all("staged") }],
    ["changes.review", { pick }],
    ["changes.discard", { pick, token: "any" }],
    ["changes.commit", { token, branch: "main", message: "x" }],
  ] as const) {
    expect(await worker.request(name, { ...here, ...input }), name).toEqual({ ok: true, value: { kind: "busy" } });
  }
  expect(status(repo)).toEqual(before);
});

test("rejects invalid input for the changes", async () => {
  const worker = await mountWorker(main);
  const pick = only("unstaged", "file");
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["changes.stage", {}],
    ["changes.stage", { pick: only("staged", "file") }],
    ["changes.stage", { pick: { files: [], all: ["staged"] } }],
    ["changes.stage", { pick: only("unstaged", "../file") }],
    ["changes.stage", { pick: only("unstaged", "/etc/file") }],
    ["changes.unstage", { pick }],
    ["changes.unstage", { pick: { files: "file", all: [] } }],
    ["changes.review", { pick: all("staged") }],
    ["changes.discard", { pick }],
    ["changes.discard", { pick: only("staged", "file"), token: "t" }],
    ["changes.commit", { token: "t", branch: null, message: " \n" }],
    ["changes.commit", { token: "t", branch: null, message: "a\0b" }],
    ["changes.commit", { token: "t", message: "x" }],
    ["changes.commit", { branch: null, message: "x" }],
  ];
  for (const [name, input] of wrong) {
    await expect(worker.request(name, { ...here, ...input }), JSON.stringify([name, input])).rejects.toMatchObject({
      code: "invalid_params",
    });
  }
});

test("tracked files that became links, folders that became files, and modes go back, and nothing behind a link changes", async () => {
  const repo = repoWith({ file: "1\n", tool: "run\n" });
  put(repo, "d/f", "1\n");
  put(repo, "e/f", "1\n");
  repo.git("add", ".");
  repo.commit("folders");
  const outside = newPath("outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "f"), "kept\n");
  remove(repo, "file");
  symlinkSync(outside, pathIn(repo, "file"));
  chmodSync(pathIn(repo, "tool"), 0o755);
  remove(repo, "d");
  symlinkSync(outside, pathIn(repo, "d"));
  remove(repo, "e");
  repo.write("e", "a file now\n");
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({
    staged: [],
    unstaged: ["deleted d/f", "deleted e/f", "modified file", "modified tool"],
    untracked: ["added d", "added e"],
  });
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(["file", "d/f", "e/f"].map((file) => contentOf(repo, file))).toEqual(["1\n", "1\n", "1\n"]);
  expect(["file", "d"].map((file) => lstatSync(pathIn(repo, file)).isSymbolicLink())).toEqual([false, false]);
  expect(lstatSync(pathIn(repo, "tool")).mode & 0o111).toBe(0);
  expect(readFileSync(join(outside, "f"), "utf8")).toBe("kept\n");
  expect(status(repo)).toEqual([""]);
});

test("a submodule that is new or gone is named, staged and unstaged, but never discarded", async () => {
  const repo = repoWith();
  const source = addSubmodule(repo);
  repo.git("clone", "--quiet", source.path, pathIn(repo, "more"));
  // Another commit than that of `sub`, or this would be a rename.
  openTestRepo(pathIn(repo, "more")).commit("more");
  repo.git("add", "more");
  remove(repo, "sub");
  const worker = await mount(repo);
  const { sections } = await read(worker);
  expect(sections.staged.files).toEqual([{ path: "more", kind: "added", isSubmodule: true }]);
  expect(sections.unstaged.files).toEqual([{ path: "sub", kind: "deleted", isSubmodule: true }]);
  expect(await review(worker, all("unstaged", "untracked"))).toEqual({ kind: "moved" });
  expect(valueOf(await discard(worker, only("unstaged", "sub"), "any"))).toEqual({ kind: "moved" });
  expect(valueOf(await stage(worker, only("unstaged", "sub")))).toEqual({ kind: "done" });
  expect((await listOf(worker)).staged).toEqual(["added more", "deleted sub"]);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["deleted sub"], untracked: ["repository more"] });
  expect(existsSync(pathIn(repo, "more/inside"))).toBe(true);
  // One that is new and gone again: the index has no contents of it that could be lost.
  repo.git("add", "more");
  remove(repo, "more");
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["deleted sub"], untracked: [] });
});

test("only an exact rename counts as one, and two copies of a deleted file are one rename and a new file", async () => {
  const repo = repoWith({ old: "1\n2\n3\n4\n5\n", twice: "same\n" });
  repo.git("mv", "old", "edited");
  repo.write("edited", "1\n2\n3\n4\nfive\n");
  remove(repo, "twice");
  put(repo, "copy 1", "same\n");
  put(repo, "copy 2", "same\n");
  repo.git("add", "--all");
  const worker = await mount(repo);
  const { sections, total } = await read(worker);
  const kinds = sections.staged.files.map(({ kind }) => kind).sort();
  expect(kinds).toEqual(["added", "added", "deleted", "renamed"]);
  expect([total, sections.staged.count]).toEqual([4, 4]);
  expect(valueOf(await commit(worker))).toEqual({ kind: "done", files: 4 });
});

test("a renamed file whose new path is gone goes back to the old one", async () => {
  const repo = repoWith({ old: "same\n" });
  repo.git("mv", "old", "new");
  remove(repo, "new");
  const worker = await mount(repo);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["deleted old"], untracked: [] });
  expect(valueOf(await discard(worker, all("unstaged")))).toEqual({ kind: "done" });
  expect(contentOf(repo, "old")).toBe("same\n");
});

test("reading, staging and reviewing in a partial clone does not contact the remote", async () => {
  const origin = initRepo();
  origin.git("config", "uploadpack.allowFilter", "true");
  put(origin, "old", "1\n");
  put(origin, "gone", "2\n");
  origin.git("add", ".");
  origin.commit("first");
  const clone = cloneRepo(origin, "--filter=blob:none", "--no-checkout");
  clone.git("config", "user.name", "Ada");
  clone.git("config", "user.email", "ada@example.com");
  // Not with `read-tree`, which fetches the contents in older versions of Git.
  clone.gitWith({ input: `${clone.git("ls-tree", "-r", "HEAD")}\n` }, "update-index", "--index-info");
  rmSync(origin.path, { recursive: true });
  clone.git("rm", "--quiet", "--cached", "old");
  put(clone, "new", "3\n");
  clone.git("add", "new");
  put(clone, "fresh");
  const worker = await mount(clone);
  const listed = { staged: ["added new", "deleted old"], unstaged: ["deleted gone"], untracked: ["added fresh"] };
  expect(await listOf(worker)).toEqual(listed);
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(valueOf(await commit(worker))).toMatchObject({ kind: "done" });
  expect(clone.git("rev-list", "--objects", "--missing=print", "HEAD~1")).toMatch(/^\?/m);
});

test("a linked worktree has changes, commits and links of its own", async () => {
  const main = repoWith({ file: "1\n" });
  main.write("file", "main\n");
  const path = newPath("linked");
  main.git("worktree", "add", "--quiet", "--detach", path);
  const repo = openTestRepo(path);
  repo.write("file", "2\n");
  symlinkSync(main.path, pathIn(repo, "folder link"));
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({ staged: [], unstaged: ["modified file"], untracked: ["added folder link"] });
  expect(valueOf(await discard(worker, all("untracked")))).toEqual({ kind: "done" });
  expect(valueOf(await stage(worker, all("unstaged")))).toEqual({ kind: "done" });
  // HEAD is detached there.
  expect(valueOf(await commit(worker, "x", undefined, null))).toEqual({ kind: "done", files: 1 });
  expect(repo.git("show", "HEAD:file")).toBe("2");
  expect([main.git("show", "HEAD:file"), contentOf(main, "file")]).toEqual(["1", "main\n"]);
});

test("a commit that a hook has made first is not taken for ours", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  const worker = await mount(repo);
  hook(repo, "pre-commit", "git update-ref HEAD $(git commit-tree HEAD^{tree} -p HEAD -m theirs)");
  expect(await commit(worker, "ours")).toMatchObject({ ok: false, error: { code: /./ } });
  expect(repo.git("log", "-1", "--format=%s")).toBe("theirs");
});

test("the lists of very long paths fit in one response", async () => {
  const repo = repoWith();
  const folder = Array.from({ length: 14 }, (_, at) => `${at}`.padStart(2, "0") + "한".repeat(80)).join("/");
  for (let at = 0; at < 400; at++) put(repo, `${folder}/${at}`, "");
  const worker = await mount(repo);
  const reads = await read(worker);
  expect(Buffer.byteLength(JSON.stringify(reads))).toBeLessThan(1024 * 1024);
  expect(reads.sections.untracked).toMatchObject({ count: 400, movable: 400 });
  expect(reads.sections.untracked.files.length).toBeLessThan(400);
  const reviewed = ready(await review(worker, all("untracked")));
  expect(Buffer.byteLength(JSON.stringify(reviewed))).toBeLessThan(1024 * 1024);
  expect(reviewed.count).toBe(400);
  expect(valueOf(await discard(worker, all("untracked"), reviewed.token))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual([""]);
});

test.each<[string, (worker: TestWorker) => Promise<unknown>, string, (repo: TestRepo) => unknown, unknown]>([
  ["a commit", (worker) => commit(worker), "commit", (repo) => repo.git("log", "-1", "--format=%s"), "message"],
  ["a discard", (worker) => discard(worker, all("unstaged")), "restore", (repo) => contentOf(repo, "file"), "1\n"],
  ["staging", (worker) => stage(worker, all("unstaged")), "update-index", (repo) => repo.git("show", ":file"), "2"],
])("%s whose connection is lost is unsettled", async (_, run, word, readEnd, end) => {
  const repo = repoWith({ file: "1\n", other: "1\n" });
  repo.write("other", "2\n");
  repo.git("add", "other");
  repo.write("file", "2\n");
  const worker = await mountOverSsh(repo);
  fakeSsh(`case "$command" in *"'${word}'"*) sh -c "$command"; exit 255 ;; esac`);
  expect(await run(worker)).toMatchObject({ ok: false, error: { unsettled: true } });
  expect(readEnd(repo)).toBe(end);
});

test("an intended file, a link and a file behind a staged version are discarded over SSH as they are here", async () => {
  const repo = repoWith({ both: "1\n" });
  repo.write("both", "2\n");
  repo.git("add", "both");
  repo.write("both", "3\n");
  put(repo, "it's $(x)");
  repo.git("add", "--intent-to-add", "it's $(x)");
  symlinkSync("no where", pathIn(repo, "li nk"));
  const worker = await mountOverSsh(repo);
  const pick = all("unstaged", "untracked");
  const reviewed = ready(await review(worker, pick));
  expect(reviewed).toMatchObject({ count: 3, stagedCount: 1, untrackedCount: 2 });
  expect([...reviewed.files].sort()).toEqual(["both", "it's $(x)", "li nk"]);
  expect(valueOf(await discard(worker, pick, reviewed.token))).toEqual({ kind: "done" });
  expect(contentOf(repo, "both")).toBe("2\n");
  expect(status(repo)).toEqual(["", "M  both"]);
});

test("a commit that outlasts its request is unsettled, and the next action waits for its end", async () => {
  const repo = repoWith({ file: "1\n" });
  repo.write("file", "2\n");
  repo.git("add", "file");
  put(repo, "new");
  const [gate, reached] = [newPath("gate"), newPath("reached")];
  writeFileSync(gate, "");
  onTestFinished(() => rmSync(gate, { force: true }));
  hook(repo, "pre-commit", `: > '${reached}'; while [ -e '${gate}' ]; do sleep 0.05; done`);
  const worker = await mount(repo);
  const { token } = await read(worker);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const answer = commit(worker, "late", token);
  await vi.waitUntil(() => existsSync(reached), { timeout: 10_000, interval: 10 });
  vi.advanceTimersByTime(110_000);
  expect(await answer).toMatchObject({ ok: false, error: { code: "timeout", unsettled: true } });

  const next = stage(worker, all("untracked"));
  rmSync(gate);
  expect(valueOf(await next)).toEqual({ kind: "done" });
  expect(repo.git("log", "-1", "--format=%s", "--name-only")).toBe("late\n\nfile");
  expect((await listOf(worker)).staged).toEqual(["added new"]);
  expect(worker.logs.find((log) => log.startsWith("changes.commit, late: "))).toContain('"done"');
});

test("a folder that became a file is staged and unstaged with what took its place", async () => {
  const repo = repoWith();
  put(repo, "e/f");
  repo.git("add", ".");
  repo.commit("folder");
  remove(repo, "e");
  repo.write("e", "a file now\n");
  const worker = await mount(repo);
  const before = await listOf(worker);
  expect(await stage(worker, only("unstaged", "e/f"))).toMatchObject({ ok: false, error: { files: ["e"] } });
  expect(valueOf(await stage(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual({
    staged: ["added e", "deleted e/f"],
    unstaged: [],
    untracked: [],
  });
  expect(valueOf(await unstage(worker, all("staged")))).toEqual({ kind: "done" });
  expect(await listOf(worker)).toEqual(before);
});

test("on a branch without commits, edits go back to the staged version and new files are deleted", async () => {
  const repo = initRepo();
  put(repo, "staged", "1\n");
  repo.git("add", "staged");
  repo.write("staged", "2\n");
  put(repo, "new");
  symlinkSync("staged", pathIn(repo, "intended link"));
  repo.git("add", "--intent-to-add", "intended link");
  const worker = await mount(repo);
  expect(await listOf(worker)).toEqual({
    staged: ["added staged"],
    unstaged: ["modified staged"],
    untracked: ["added intended link", "added new"],
  });
  expect(valueOf(await discard(worker, all("unstaged", "untracked")))).toEqual({ kind: "done" });
  expect(status(repo)).toEqual(["", "A  staged"]);
  expect(contentOf(repo, "staged")).toBe("1\n");
});
