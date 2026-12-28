import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginRequestInput } from "orca";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, test } from "vitest";
import { fakeOrca, fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import type { RemoteBranch } from "../protocol";
import { AppFailure } from "./errors";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { createBranch } from "./git/branch";
import { deleteRef } from "./git/deleteRef";
import { openRepo } from "./git/repo";
import * as main from "./main";

// Branches and tags, with real repositories and bare remotes.

const here = { workspaceId: "w0" };
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

async function mount(repo: TestRepo, hostId = "local"): Promise<TestWorker> {
  const workspace = { id: "w0", kind: "worktree", name: "workspace", branch: null, path: repo.path, hostId };
  const results = { "workspace.list": { workspaces: [workspace], truncated: false } };
  return mountWorker(main, { host: mockHost({ results }) });
}

/**
 * A clone of a bare remote, on `main` with a changed file and a new one. `topic` has one commit that is nowhere else,
 * and `shared` one that is on the remote too.
 */
function workspace() {
  const seed = initRepo();
  seed.write("file", "one\n");
  seed.git("add", ".");
  seed.git("commit", "--quiet", "-m", "first");
  const bare = cloneRepo(seed, "--bare");
  const repo = cloneRepo(bare);
  const first = repo.git("rev-parse", "HEAD");
  const branch = (name: string) => {
    const commit = repo.gitWith({}, "commit-tree", "-p", first, "-m", `on ${name}`, `${first}^{tree}`);
    repo.git("branch", name, commit);
    return commit;
  };
  const topic = branch("topic");
  const shared = branch("shared");
  repo.git("push", "--quiet", "-u", "origin", "shared");
  repo.write("file", "two\n");
  repo.write("new", "text\n");
  const other = cloneRepo(bare);
  return { repo, bare, other, first, topic, shared };
}

const refsOf = (repo: TestRepo) =>
  repo
    .git("for-each-ref", "--format=%(refname) %(objectname)")
    .split("\n")
    .filter((ref) => !ref.startsWith("refs/remotes/origin/HEAD"));

/** Where HEAD is, and all that Git knows about the files. */
const placeOf = (repo: TestRepo) => [
  repo.git("rev-parse", "HEAD"),
  repo.git("status", "--porcelain=v2"),
  repo.git("ls-files", "--stage"),
  readFileSync(join(repo.path, "file"), "utf8"),
  readFileSync(join(repo.path, "new"), "utf8"),
];

const deletion = (
  kind: "branch" | "tag",
  local: { name: string; objectId: string } | null,
  remote: { name: string; objectId: string } | null = null,
): PluginRequestInput<"ref.delete"> => ({ ...here, kind, local, remote: remote && { ...remote, remote: "origin" } });

const deleted = { ok: true, value: { kind: "deleted" } };
const failure = (code: string, message = "") => ({
  ok: false,
  error: { code, message: expect.stringContaining(message) },
});

/** Runs `script` before Git, which knows the name of the command as `$3`. */
const beforeGit = (script: string) => fakeProgram("git", `${script}\nexec ${realGit} "$@"`);

test("rejects invalid input for branches and tags", async () => {
  const worker = await mountWorker(main);
  const id = "a".repeat(40);
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["branch.create", { name: "", commit: id }],
    ["branch.create", { name: "x", commit: "HEAD" }],
    ["branch.rename", { name: "x" }],
    ["branch.lost", { local: { name: "x", objectId: id } }],
    ["branch.lost", { local: null, remoteBranch: null }],
    ["branch.lost", { local: null, remoteBranch: { remote: "origin", branch: "x" } }],
    ["tag.create", { name: "x", commit: id }],
    ["remote.tag", { remote: "origin" }],
    ["ref.delete", { kind: "branch", local: null, remote: null }],
    ["ref.delete", { kind: "remote", local: { name: "x", objectId: id }, remote: null }],
    ["ref.delete", { kind: "tag", local: { name: "x", objectId: "--all" }, remote: null }],
    ["ref.delete", { kind: "tag", local: null, remote: { name: "x", objectId: id } }],
  ];
  for (const [name, input] of wrong) {
    const request = worker.request(name, { ...here, ...input } as never);
    await expect(request, JSON.stringify([name, input])).rejects.toMatchObject({ code: "invalid_params" });
  }
});

test.each([
  ["tag", "+refs/tags/*:refs/tags/*"],
  ["branch", "+refs/heads/*:refs/heads/*"],
  ["branch", "+refs/*:refs/*"],
] as const)("a %s that is deleted on the remote stays here, whatever is fetched (%s)", async (kind, refspec) => {
  const { repo, shared } = workspace();
  const ref = `refs/${kind === "tag" ? "tags" : "heads"}/both`;
  repo.git("update-ref", ref, shared);
  repo.git("push", "--quiet", "origin", ref);
  repo.git("config", "--replace-all", "remote.origin.fetch", refspec);
  const worker = await mount(repo);
  expect(await worker.request("ref.delete", deletion(kind, null, { name: "both", objectId: shared }))).toEqual(deleted);
  expect(repo.git("ls-remote", "origin", ref)).toBe("");
  expect(repo.git("rev-parse", ref)).toBe(shared);
});

test("creates a branch at any commit, without a checkout and without an upstream", async () => {
  const { repo, shared } = workspace();
  repo.git("config", "branch.autoSetupMerge", "always");
  const place = placeOf(repo);
  const worker = await mount(repo);
  expect(await worker.request("branch.create", { ...here, name: "feature/new", commit: shared })).toEqual({
    ok: true,
    value: null,
  });
  expect(repo.git("for-each-ref", "--format=%(objectname) <%(upstream)>", "refs/heads/feature/new")).toBe(
    `${shared} <>`,
  );
  expect(repo.git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(placeOf(repo)).toEqual(place);
});

test.each([
  ["topic", "ref_exists", "named topic already exists"],
  ["topic/more", "ref_exists", "topic exists"],
  ["a", "ref_exists", "a/b exists"],
  ["with space", "invalid_name", ""],
  ["a..b", "invalid_name", ""],
  ["@{-1}", "invalid_name", ""],
  ["-d", "invalid_name", ""],
  ["--force", "invalid_name", ""],
  ["HEAD", "invalid_name", ""],
  ["nul\0", "invalid_name", ""],
  ["x.lock", "invalid_name", ""],
])("refuses the name %j before anything is made", async (name, code, message) => {
  const { repo, first } = workspace();
  repo.git("branch", "a/b");
  for (const tag of ["topic", "a/b"]) repo.git("tag", tag);
  const before = refsOf(repo);
  const worker = await mount(repo);
  // Git is not even asked to make it.
  beforeGit('case "$3" in branch|tag) echo asked >&2; exit 99;; esac');
  expect(await worker.request("branch.create", { ...here, name, commit: first })).toMatchObject(failure(code, message));
  expect(await worker.request("branch.rename", { ...here, name: "main", newName: name })).toMatchObject(failure(code));
  expect(await worker.request("tag.create", { ...here, name, commit: first, message: "" })).toMatchObject(
    failure(code, message),
  );
  expect(refsOf(repo)).toEqual(before);
});

test("a name that is taken after the check is reported as taken", async () => {
  const { repo, first } = workspace();
  const worker = await mount(repo);
  beforeGit(`[ "$3" = branch ] && ${realGit} "$1" "$2" update-ref refs/heads/late HEAD`);
  expect(await worker.request("branch.create", { ...here, name: "late", commit: first })).toMatchObject(
    failure("ref_exists"),
  );
});

test("renames only the local branch, also the current one and to a name below its own", async () => {
  const { repo, bare, shared } = workspace();
  const [place, remote] = [placeOf(repo), refsOf(bare)];
  const worker = await mount(repo);
  const rename = (name: string, newName: string) => worker.request("branch.rename", { ...here, name, newName });
  expect(await rename("shared", "shared/more")).toMatchObject({ ok: true });
  expect(repo.git("for-each-ref", "--format=%(refname) %(objectname) %(upstream)", "refs/heads/shared")).toBe(
    `refs/heads/shared/more ${shared} refs/remotes/origin/shared`,
  );
  expect(await rename("main", "trunk")).toMatchObject({ ok: true });
  expect(repo.git("symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
  expect(await rename("gone", "back")).toMatchObject(failure("git_failed"));
  expect(placeOf(repo)).toEqual(place);
  expect(refsOf(bare)).toEqual(remote);
});

test("makes an annotated tag with a message and a lightweight one without, whatever the settings say", async () => {
  const { repo, topic } = workspace();
  const place = placeOf(repo);
  const worker = await mount(repo);
  const create = (name: string, message: string) =>
    worker.request("tag.create", { ...here, name, commit: topic, message });
  expect(await create("noted", "# 1.0\n\nIt's $HOME")).toMatchObject({ ok: true });
  // An editor would never end, and this signature always fails.
  repo.git("config", "tag.gpgSign", "true");
  repo.git("config", "gpg.program", "false");
  repo.git("config", "core.editor", "sleep 100; true");
  expect(await create("plain", " \n ")).toMatchObject({ ok: true });
  expect(repo.git("cat-file", "-t", "refs/tags/noted")).toBe("tag");
  expect(repo.git("for-each-ref", "--format=%(contents)", "refs/tags/noted")).toBe("# 1.0\n\nIt's $HOME");
  expect(repo.git("rev-parse", "refs/tags/noted^{commit}", "refs/tags/plain")).toBe(`${topic}\n${topic}`);

  expect(await create("signed", "note")).toMatchObject(failure("git_failed", "could not sign"));
  expect(repo.git("tag", "--list")).toBe("noted\nplain");
  expect(placeOf(repo)).toEqual(place);
});

test("deletes a local branch with its settings, and only where the user saw it", async () => {
  const { repo, bare, shared, topic } = workspace();
  const [place, remote] = [placeOf(repo), refsOf(bare)];
  const worker = await mount(repo);
  expect(await worker.request("ref.delete", deletion("branch", { name: "shared", objectId: topic }))).toMatchObject(
    failure("lease_stale", "has moved"),
  );
  expect(await worker.request("ref.delete", deletion("branch", { name: "gone", objectId: topic }))).toMatchObject(
    failure("lease_stale", "does not exist"),
  );
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(repo.git("config", "branch.shared.remote")).toBe("origin");

  expect(await worker.request("ref.delete", deletion("branch", { name: "shared", objectId: shared }))).toEqual(deleted);
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toEqual(deleted);
  expect(refsOf(repo).filter((ref) => ref.startsWith("refs/heads/"))).toHaveLength(1);
  expect(repo.git("config", "--list", "--local")).not.toContain("branch.shared");
  expect(placeOf(repo)).toEqual(place);
  expect(refsOf(bare)).toEqual(remote);
});

test("a branch that moves between the check and the deletion stays", async () => {
  const { repo, topic, shared } = workspace();
  const worker = await mount(repo);
  beforeGit(`[ "$3" = update-ref ] && ${realGit} "$1" "$2" branch -f topic ${shared}`);
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toMatchObject(
    failure("lease_stale"),
  );
  expect(repo.git("rev-parse", "refs/heads/topic")).toBe(shared);
});

test("a branch that only points to another one is deleted without that other one", async () => {
  const { repo, topic } = workspace();
  repo.git("symbolic-ref", "refs/heads/alias", "refs/heads/topic");
  const worker = await mount(repo);
  expect(await worker.request("ref.delete", deletion("branch", { name: "alias", objectId: topic }))).toEqual(deleted);
  expect(repo.git("branch", "--list", "alias", "topic")).toBe("topic");
});

test.each([
  ["checked out", (path: string, git: TestRepo["git"]) => git("worktree", "add", "--quiet", path, "topic")],
  [
    "in a rebase",
    (path: string, git: TestRepo["git"]) => {
      git("worktree", "add", "--quiet", path, "topic");
      // It stops where the command fails.
      expect(() => git("-C", path, "rebase", "--force-rebase", "--exec", "false", "main~0")).toThrow();
      expect(git("-C", path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    },
  ],
  [
    "in a bisect",
    (path: string, git: TestRepo["git"]) => {
      git("worktree", "add", "--quiet", path, "topic");
      git("-C", path, "bisect", "start");
      git("-C", path, "checkout", "--quiet", "--detach");
    },
  ],
])("a branch that is %s in another worktree is not deleted, also not on the remote", async (_, use) => {
  const { repo, bare, topic } = workspace();
  repo.git("push", "--quiet", "origin", "topic");
  const path = newPath("other tree");
  use(path, repo.git);
  const [before, remote] = [refsOf(repo), refsOf(bare)];
  const worker = await mount(repo);
  const ref = { name: "topic", objectId: topic };
  const inUse = failure("ref_checked_out", path);
  expect(await worker.request("ref.delete", deletion("branch", ref))).toMatchObject(inUse);
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toMatchObject(inUse);
  const lost = { ...here, local: ref, remoteBranch: null };
  expect(await worker.request("branch.lost", lost)).toMatchObject(inUse);
  expect(refsOf(repo)).toEqual(before);
  expect(refsOf(bare)).toEqual(remote);
});

test("the current branch is not deleted, nor one that this worktree rebases", async () => {
  const { repo, first, topic } = workspace();
  const worker = await mount(repo);
  expect(await worker.request("ref.delete", deletion("branch", { name: "main", objectId: first }))).toMatchObject(
    failure("ref_checked_out", repo.path),
  );
  repo.git("stash", "--quiet", "--include-untracked");
  repo.git("checkout", "--quiet", "topic");
  expect(() => repo.git("rebase", "--force-rebase", "--exec", "false", "main")).toThrow();
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toMatchObject(
    failure("ref_checked_out", repo.path),
  );
});

test("branch.lost lists the commits that nothing else reaches", async () => {
  const { repo, first, topic, shared } = workspace();
  const worker = await mount(repo);
  const lost = (name: string, objectId: string, remoteBranch: RemoteBranch | null = null) =>
    worker.request("branch.lost", { ...here, local: { name, objectId }, remoteBranch });
  const onlyTopic = { commits: [{ hash: topic, subject: "on topic", author: "Ada" }], total: 1 };
  expect(await lost("topic", topic)).toEqual({ ok: true, value: onlyTopic });
  expect(await lost("topic", first)).toMatchObject(failure("lease_stale"));
  expect(await lost("shared", shared)).toMatchObject({ value: { commits: [], total: 0 } });
  const both = { remote: "origin", branch: "shared", commit: shared };
  expect(await lost("shared", shared, both)).toMatchObject({ value: { total: 1 } });
  // `origin/HEAD` is only another name of the branch that goes.
  repo.git("remote", "set-head", "origin", "shared");
  expect(await lost("shared", shared, both)).toMatchObject({ value: { total: 1 } });

  repo.git("branch", "topic-2", topic);
  expect(await lost("topic", topic)).toMatchObject({ value: { total: 0 } });
  repo.git("branch", "-D", "topic-2");
  repo.git("tag", "-m", "note", "keep", topic);
  expect(await lost("topic", topic)).toMatchObject({ value: { total: 0 } });
});

test("branch.lost does not count on a branch that only points to the one that goes", async () => {
  const { repo, topic } = workspace();
  repo.git("symbolic-ref", "refs/heads/alias", "refs/heads/topic");
  repo.git("symbolic-ref", "refs/tags/alias", "refs/heads/topic");
  const input = { ...here, local: { name: "topic", objectId: topic }, remoteBranch: null };
  expect(await (await mount(repo)).request("branch.lost", input)).toMatchObject({ value: { total: 1 } });
});

test("branch.lost lists 100 commits and counts them all", async () => {
  const { repo } = workspace();
  repo.git("checkout", "--quiet", "-b", "long");
  for (let index = 0; index < 101; index++) repo.commit(`commit ${index}`);
  const commit = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--quiet", "main");
  const local = { name: "long", objectId: commit };
  const lost = await (await mount(repo)).request("branch.lost", { ...here, local, remoteBranch: null });
  if (!lost.ok) throw new Error(lost.error.message);
  expect(lost.value.total).toBe(101);
  expect(lost.value.commits).toHaveLength(100);
  expect(lost.value.commits[0].subject).toBe("commit 100");
});

test("branch.lost of a shallow clone says that its count is a minimum", async () => {
  const { bare } = workspace();
  const shallow = cloneRepo(bare, "--depth=1");
  const commit = shallow.git("commit-tree", "-p", "HEAD", "-m", "mine", "HEAD^{tree}");
  shallow.git("update-ref", "refs/heads/mine", commit);
  const lost = await (
    await mount(shallow)
  ).request("branch.lost", { ...here, local: { name: "mine", objectId: commit }, remoteBranch: null });
  expect(lost).toMatchObject({ ok: true, value: { total: 1, isPartial: true } });
});

test("a tag whose id could not be read is made, so the result is not a failure", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  beforeGit('[ "$3 $6" = "rev-parse refs/tags/v9" ] && { echo "fatal: no memory" >&2; exit 128; }');
  const made = await worker.request("tag.create", {
    ...{ ...here, name: "v9", commit: repo.git("rev-parse", "HEAD"), message: "" },
  });
  expect(made).toMatchObject({ ok: false, error: { code: "git_failed", unsettled: true } });
  expect(repo.git("rev-parse", "refs/tags/v9")).toBe(repo.git("rev-parse", "HEAD"));
});

test("a branch that moves or goes while the server handles its deletion is not said to be refused", async () => {
  const { repo, bare, first, shared } = workspace();
  const worker = await mount(repo);
  const during = (...argv: string[]) => {
    const file = join(bare.path, "hooks", "pre-receive");
    writeFileSync(file, `#!/bin/sh\nunset GIT_QUARANTINE_PATH\n${realGit} update-ref ${argv.join(" ")}\n`);
    chmodSync(file, 0o755);
  };
  const remove = () => worker.request("ref.delete", deletion("branch", null, { name: "shared", objectId: shared }));
  during("refs/heads/shared", first);
  expect(await remove()).toMatchObject(failure("lease_stale"));
  expect(bare.git("rev-parse", "shared")).toBe(first);
  bare.git("update-ref", "refs/heads/shared", shared);
  during("-d", "refs/heads/shared");
  expect(await remove()).toEqual({ ok: true, value: { kind: "notOnRemote" } });
});

test("deletes a remote branch and nothing else, whatever the push settings say", async () => {
  const { repo, bare, shared } = workspace();
  repo.git("config", "push.followTags", "true");
  repo.git("tag", "-m", "note", "private", "main");
  const [place, before, remote] = [placeOf(repo), refsOf(repo), refsOf(bare)];
  const worker = await mount(repo);
  const ref = { name: "shared", objectId: shared };
  expect(await worker.request("ref.delete", deletion("branch", null, ref))).toEqual(deleted);
  expect(refsOf(bare)).toEqual(remote.filter((each) => !each.startsWith("refs/heads/shared")));
  expect(refsOf(repo)).toEqual(before.filter((each) => !each.startsWith("refs/remotes/origin/shared")));
  expect(placeOf(repo)).toEqual(place);
});

test("someone else's push in the meantime keeps the remote branch, and the local one too", async () => {
  const { repo, bare, other, shared } = workspace();
  other.git("checkout", "--quiet", "shared");
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "shared");
  const [place, before] = [placeOf(repo), refsOf(repo)];
  const worker = await mount(repo);
  const ref = { name: "shared", objectId: shared };
  for (const local of [null, ref]) {
    const stale = failure("lease_stale", "shared has changed on origin");
    expect(await worker.request("ref.delete", deletion("branch", local, ref))).toMatchObject(stale);
  }
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(theirs);
  expect(refsOf(repo)).toEqual(before);
  expect(placeOf(repo)).toEqual(place);
});

test("a branch that the remote no longer has is reported, and the local one stays", async () => {
  const { repo, other, shared } = workspace();
  other.git("push", "--quiet", "origin", ":shared");
  const before = refsOf(repo);
  const ref = { name: "shared", objectId: shared };
  const result = await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref));
  expect(result).toEqual({ ok: true, value: { kind: "notOnRemote" } });
  expect(refsOf(repo)).toEqual(before);
});

test("both deletes on the remote and then here", async () => {
  const { repo, bare, shared } = workspace();
  const ref = { name: "shared", objectId: shared };
  expect(await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref))).toEqual(deleted);
  expect([...refsOf(repo), ...refsOf(bare)].join()).not.toContain("shared");
});

test("both keeps the local branch when the remote refuses, and shows its reason", async () => {
  const { repo, bare, shared } = workspace();
  const hook = join(bare.path, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'shared is protected' >&2; exit 1\n");
  chmodSync(hook, 0o755);
  const before = refsOf(repo);
  const ref = { name: "shared", objectId: shared };
  const result = await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref));
  expect(result).toMatchObject(failure("push_rejected_remote", "origin did not accept"));
  expect(result).toMatchObject({ error: { detail: expect.stringContaining("shared is protected") } });
  expect(refsOf(repo)).toEqual(before);
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(shared);
});

test("both says so when only the remote has deleted the branch", async () => {
  const { repo, bare, shared } = workspace();
  const worker = await mount(repo);
  beforeGit('[ "$3" = update-ref ] && { echo "error: Unable to create \'x.lock\': File exists." >&2; exit 1; }');
  const ref = { name: "shared", objectId: shared };
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toMatchObject({
    ok: true,
    value: { kind: "keptHere", error: { code: "repo_locked" } },
  });
  expect(worker.logs.join()).toContain("git update-ref exited with 1");
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(refsOf(bare).join()).not.toContain("shared");
});

test("deletes tags here, on the remote, or both, and compares the tag objects", async () => {
  const { repo, bare, other } = workspace();
  for (const name of ["one", "two", "three"]) repo.git("tag", "-m", "note", name);
  repo.git("push", "--quiet", "origin", "--tags");
  const id = (name: string) => repo.git("rev-parse", `refs/tags/${name}`);
  const place = placeOf(repo);
  const worker = await mount(repo);
  const remoteTag = async (name: string) => worker.request("remote.tag", { ...here, remote: "origin", name });
  expect(await remoteTag("one")).toEqual({ ok: true, value: { objectId: id("one") } });
  expect(await remoteTag("nope")).toEqual({ ok: true, value: { objectId: null } });

  const [one, two, three] = ["one", "two", "three"].map((name) => ({ name, objectId: id(name) }));
  const tagsOf = (each: TestRepo) => each.git("tag", "--list").split("\n");
  expect(await worker.request("ref.delete", deletion("tag", one))).toEqual(deleted);
  expect(await worker.request("ref.delete", deletion("tag", null, two))).toEqual(deleted);
  expect(tagsOf(repo)).toEqual(["three", "two"]);
  expect(tagsOf(bare)).toEqual(["one", "three"]);

  other.git("tag", "-f", "-m", "another", "three");
  other.git("push", "--quiet", "--force", "origin", "refs/tags/three");
  expect(await worker.request("ref.delete", deletion("tag", three, three))).toMatchObject(failure("lease_stale"));
  expect(tagsOf(repo)).toEqual(["three", "two"]);
  const theirs = { name: "three", objectId: bare.git("rev-parse", "refs/tags/three") };
  expect(await worker.request("ref.delete", deletion("tag", three, theirs))).toEqual(deleted);
  expect(tagsOf(repo)).toEqual(["two"]);
  expect(tagsOf(bare)).toEqual(["one"]);
  expect(placeOf(repo)).toEqual(place);
});

test("nothing that only changes this machine contacts the remote", async () => {
  const { repo, shared, topic } = workspace();
  const log = newPath("log");
  const worker = await mount(repo);
  beforeGit(`echo "$3" >> ${log}`);
  await worker.request("branch.create", { ...here, name: "x", commit: topic });
  await worker.request("branch.rename", { ...here, name: "x", newName: "y" });
  await worker.request("tag.create", { ...here, name: "z", commit: topic, message: "note" });
  await worker.request("branch.lost", { ...here, local: { name: "shared", objectId: shared }, remoteBranch: null });
  await worker.request("ref.delete", deletion("branch", { name: "shared", objectId: shared }));
  const commands = readFileSync(log, "utf8").trim().split("\n");
  expect(commands).toEqual(expect.arrayContaining(["branch", "tag", "update-ref"]));
  expect(commands.filter((name) => ["push", "fetch", "ls-remote"].includes(name))).toEqual([]);
});

test("names with characters of the shell arrive unchanged over SSH", async () => {
  const { repo, bare, topic } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  const worker = await mount(repo, "ssh:t1");
  const name = "it's-$HOME;`id`\"";
  expect(await worker.request("branch.create", { ...here, name, commit: topic })).toMatchObject({ ok: true });
  expect(await worker.request("tag.create", { ...here, name, commit: topic, message: name })).toMatchObject({
    ok: true,
  });
  expect(repo.git("for-each-ref", "--format=%(contents)", "refs/tags")).toBe(name);
  repo.git("push", "--quiet", "origin", `refs/heads/${name}`);
  const ref = { name, objectId: topic };
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toEqual(deleted);
  expect([...refsOf(repo), ...refsOf(bare)].filter((each) => each.includes("$HOME"))).toHaveLength(1);
});

test("a change whose SSH connection breaks has an unknown result, and both stops there", async () => {
  const { repo, bare, shared, topic } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  // The command runs, but its end is never heard of. With `silent`, neither is its start.
  const silent = newPath("silent");
  fakeSsh(`case "$command" in *"'push'"*|*"'branch'"*)
    if [ -e ${silent} ]; then sh -c "$command" > /dev/null; else sh -c "$command"; fi
    echo "client_loop: send disconnect: Broken pipe" >&2; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  const unknown = { ok: false, error: { code: "host_unreachable", unsettled: true } };
  const ref = { name: "shared", objectId: shared };
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toMatchObject(unknown);
  expect(refsOf(bare).join()).not.toContain("shared");
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  writeFileSync(silent, "");
  expect(await worker.request("branch.create", { ...here, name: "x", commit: topic })).toMatchObject(unknown);
  expect(repo.git("rev-parse", "refs/heads/x")).toBe(topic);
});

test("a host that cannot be reached at all has changed nothing, and nothing is unknown", async () => {
  const { repo, topic } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh('echo "Connection refused" >&2; exit 255');
  const result = await (await mount(repo, "ssh:t1")).request("branch.create", { ...here, name: "x", commit: topic });
  expect(result).toMatchObject(failure("host_unreachable"));
  expect(result).not.toHaveProperty("error.unsettled");
});

test("a remote that hangs up during the push has an unknown result", async () => {
  const { repo, shared } = workspace();
  const worker = await mount(repo);
  beforeGit('[ "$3" = push ] && { echo "fatal: the remote end hung up unexpectedly" >&2; exit 128; }');
  const ref = { name: "shared", objectId: shared };
  const result = await worker.request("ref.delete", deletion("branch", ref, ref));
  expect(result).toMatchObject({ ok: false, error: { code: "git_failed", unsettled: true } });
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
});

test("a deletion that only one of two push addresses accepts is not called a success", async () => {
  const { repo, bare, shared } = workspace();
  const mirror = cloneRepo(repo, "--bare");
  mirror.git("update-ref", "refs/heads/shared", "refs/heads/main");
  repo.git("remote", "set-url", "--add", "--push", "origin", bare.path);
  repo.git("remote", "set-url", "--add", "--push", "origin", mirror.path);
  const ref = { name: "shared", objectId: shared };
  const result = await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref));
  expect(result).toMatchObject({ ok: false, error: { unsettled: true } });
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(mirror.git("rev-parse", "refs/heads/shared")).not.toBe(shared);
});

test("a branch and a tag of the same name are told apart, here and on the remote", async () => {
  const { repo, bare, topic, shared } = workspace();
  repo.git("tag", "-m", "note", "shared", topic);
  repo.git("push", "--quiet", "origin", "refs/tags/shared");
  repo.git("branch", "mine", shared);
  const tag = repo.git("rev-parse", "refs/tags/shared");
  const worker = await mount(repo);
  const remoteBranch = { remote: "origin", branch: "shared", commit: shared };
  const lost = { ...here, local: { name: "mine", objectId: shared }, remoteBranch };
  repo.git("update-ref", "refs/heads/keep", shared);
  expect(await worker.request("branch.lost", lost)).toMatchObject({ value: { total: 0 } });
  // The names of the two sides can differ.
  const input = deletion("branch", { name: "mine", objectId: shared }, { name: "shared", objectId: shared });
  expect(await worker.request("ref.delete", input)).toEqual(deleted);
  expect(refsOf(bare).filter((ref) => ref.includes("shared"))).toEqual([`refs/tags/shared ${tag}`]);
  expect(repo.git("rev-parse", "refs/heads/shared", "refs/tags/shared")).toBe(`${shared}\n${tag}`);

  bare.git("update-ref", "refs/heads/shared", shared);
  const both = { name: "shared", objectId: tag };
  expect(await worker.request("ref.delete", deletion("tag", both, both))).toEqual(deleted);
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect([repo.git("tag"), bare.git("tag")]).toEqual(["", ""]);
});

test.each(["-d", "HEAD", "@", "refs/heads/topic", "ünï/한글", "topic.lost"])(
  "a branch that is already named %j is the only one that goes, and can get another name",
  async (name) => {
    const { repo, bare, topic, shared } = workspace();
    repo.git("push", "--quiet", "origin", "topic");
    // Git keeps the remote branch `HEAD` where its record of the default branch is, so that one can go too.
    const branchesOf = (each: TestRepo) => refsOf(each).filter((ref) => ref.startsWith("refs/heads/"));
    const [before, remote] = [branchesOf(repo), refsOf(bare)];
    for (const each of [repo, bare]) each.git("update-ref", `refs/heads/${name}`, shared);
    const worker = await mount(repo);
    const ref = { name, objectId: shared };
    const lost = { ...here, local: ref, remoteBranch: null };
    expect(await worker.request("branch.lost", lost)).toMatchObject({ value: { total: 0 } });
    expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toEqual(deleted);
    expect(branchesOf(repo)).toEqual(before);
    expect(refsOf(bare)).toEqual(remote);

    repo.git("update-ref", `refs/heads/${name}`, topic);
    expect(await worker.request("branch.rename", { ...here, name, newName: "usual" })).toMatchObject({ ok: true });
    expect(branchesOf(repo)).toEqual([...before, `refs/heads/usual ${topic}`]);
  },
);

test("a branch can be renamed to a folder of its own name, or to other case, but not into the way of another", async () => {
  const { repo, topic } = workspace();
  repo.git("branch", "a/b", topic);
  const worker = await mount(repo);
  const rename = (name: string, newName: string) => worker.request("branch.rename", { ...here, name, newName });
  expect(await rename("a/b", "a")).toMatchObject({ ok: true });
  expect(await rename("a", "A")).toMatchObject({ ok: true });
  expect(repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/a", "refs/heads/A")).toBe(
    `refs/heads/A ${topic}`,
  );
  for (const name of ["x/y", "x/z"]) repo.git("branch", name);
  const before = refsOf(repo);
  expect(await rename("x/y", "x")).toMatchObject(failure("ref_exists", "x/z exists"));
  expect(refsOf(repo)).toEqual(before);
});

test("a branch that someone deletes between the check and the deletion is not called deleted", async () => {
  const { repo, topic } = workspace();
  const worker = await mount(repo);
  beforeGit(`[ "$3" = update-ref ] && ${realGit} "$1" "$2" branch --quiet -D topic`);
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toMatchObject(
    failure("lease_stale"),
  );
});

test("a branch that moves while the remote deletes its own stays here", async () => {
  const { repo, bare, topic, shared } = workspace();
  const worker = await mount(repo);
  beforeGit(`[ "$3" = push ] && ${realGit} "$1" "$2" branch -f shared ${topic} > /dev/null`);
  const ref = { name: "shared", objectId: shared };
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toMatchObject({
    ok: true,
    value: { kind: "keptHere", error: { code: "lease_stale" } },
  });
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(topic);
  expect(refsOf(bare).join()).not.toContain("shared");
});

test("a branch that waits for the end of a rebase is not deleted, from whichever worktree", async () => {
  const { repo, topic, shared } = workspace();
  const linked = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", linked);
  repo.git("stash", "--quiet", "--include-untracked");
  const next = repo.gitWith({}, "commit-tree", "-p", topic, "-m", "next", `${topic}^{tree}`);
  repo.git("branch", "stacked", next);
  repo.git("checkout", "--quiet", "stacked");
  // Older versions have no such option, and move only the branch itself.
  const movesOthers = Number(/2\.(\d+)/.exec(repo.git("version"))?.[1]) >= 38;
  const options = movesOthers ? ["--update-refs"] : [];
  expect(() => repo.git("rebase", ...options, "--exec", "false", "--force-rebase", "main")).toThrow();
  const worker = await mount(openTestRepo(linked));
  for (const [name, objectId] of [
    ["stacked", next],
    // Not the one that is rebased, but one on the way there.
    ...(movesOthers ? [["topic", topic]] : []),
  ]) {
    expect(await worker.request("ref.delete", deletion("branch", { name, objectId }))).toMatchObject(
      failure("ref_checked_out", repo.path),
    );
  }
  repo.git("rebase", "--abort");
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toEqual(deleted);

  repo.git("checkout", "--quiet", "shared");
  repo.write("file", "theirs\n");
  repo.git("commit", "--quiet", "-a", "-m", "theirs");
  const mine = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--quiet", "main");
  repo.write("file", "ours\n");
  repo.git("commit", "--quiet", "-a", "-m", "ours");
  // It stops at the conflict.
  expect(() => repo.git("rebase", "--apply", "main", "shared")).toThrow();
  expect(mine).not.toBe(shared);
  expect(await worker.request("ref.delete", deletion("branch", { name: "shared", objectId: mine }))).toMatchObject(
    failure("ref_checked_out", repo.path),
  );
});

test("branch.lost counts commits that only a detached HEAD, a stash or the reflog still has", async () => {
  const { repo, topic } = workspace();
  repo.git("worktree", "add", "--quiet", "--detach", newPath("detached"), topic);
  repo.git("stash", "--quiet", "--include-untracked");
  repo.git("checkout", "--quiet", "topic");
  repo.write("file", "three\n");
  repo.git("stash", "--quiet");
  repo.git("checkout", "--quiet", "--detach");
  const worker = await mount(repo);
  const local = { name: "topic", objectId: topic };
  const lost = () => worker.request("branch.lost", { ...here, local, remoteBranch: null });
  expect(await lost()).toMatchObject({ value: { commits: [{ hash: topic }], total: 1 } });
  // A tag of a tag keeps them.
  repo.git("tag", "-m", "inner", "inner", topic);
  repo.git("tag", "-m", "outer", "outer", "inner");
  repo.git("tag", "-d", "inner");
  expect(await lost()).toMatchObject({ value: { commits: [], total: 0 } });
});

test("a tag of a tag is compared and deleted as itself", async () => {
  const { repo, bare } = workspace();
  repo.git("tag", "-m", "inner", "inner");
  repo.git("tag", "-m", "outer", "outer", "inner");
  repo.git("push", "--quiet", "origin", "--tags");
  const [inner, outer] = repo.git("rev-parse", "refs/tags/inner", "refs/tags/outer").split("\n");
  const worker = await mount(repo);
  expect(await worker.request("remote.tag", { ...here, remote: "origin", name: "outer" })).toEqual({
    ok: true,
    value: { objectId: outer },
  });
  const wrong = { name: "outer", objectId: inner };
  expect(await worker.request("ref.delete", deletion("tag", wrong, wrong))).toMatchObject(failure("lease_stale"));
  expect(await worker.request("ref.delete", deletion("tag", null, wrong))).toMatchObject(failure("lease_stale"));
  const right = { name: "outer", objectId: outer };
  expect(await worker.request("ref.delete", deletion("tag", right, right))).toEqual(deleted);
  expect([repo.git("tag"), bare.git("tag")]).toEqual(["inner", "inner"]);
  // Gone from the remote, so nothing happens here either.
  bare.git("tag", "-d", "inner");
  const last = { name: "inner", objectId: inner };
  expect(await worker.request("ref.delete", deletion("tag", last, last))).toMatchObject({
    value: { kind: "notOnRemote" },
  });
  expect(repo.git("tag")).toBe("inner");
});

test.each(["pre-push", "reference-transaction"])(
  "a %s hook of the user that refuses keeps everything",
  async (name) => {
    const { repo, bare, shared } = workspace();
    const [before, remote] = [refsOf(repo), refsOf(bare)];
    const hook = join(repo.path, ".git", "hooks", name);
    writeFileSync(hook, "#!/bin/sh\necho 'not today' >&2; exit 1\n");
    chmodSync(hook, 0o755);
    const worker = await mount(repo);
    const ref = { name: "shared", objectId: shared };
    const input = name === "pre-push" ? deletion("branch", ref, ref) : deletion("branch", ref);
    const result = await worker.request("ref.delete", input);
    expect(result).toMatchObject({ ok: false, error: { detail: expect.stringContaining("not today") } });
    expect(result).not.toHaveProperty("error.unsettled");
    expect(refsOf(repo)).toEqual(before);
    expect(refsOf(bare)).toEqual(remote);
  },
);

test("a ref that another Git holds is reported as locked, and its lock stays", async () => {
  const { repo, first, topic } = workspace();
  const lock = (name: string) => join(repo.path, ".git", "refs", "heads", `${name}.lock`);
  for (const name of ["topic", "new"]) writeFileSync(lock(name), "");
  const before = refsOf(repo);
  const worker = await mount(repo);
  const locked = failure("repo_locked");
  expect(await worker.request("ref.delete", deletion("branch", { name: "topic", objectId: topic }))).toMatchObject(
    locked,
  );
  expect(await worker.request("branch.create", { ...here, name: "new", commit: first })).toMatchObject(locked);
  expect(await worker.request("branch.rename", { ...here, name: "topic", newName: "other" })).toMatchObject(locked);
  expect(refsOf(repo)).toEqual(before);
  for (const name of ["topic", "new"]) expect(readFileSync(lock(name), "utf8")).toBe("");
});

test("a branch that is gone is not reported as kept when only its settings could not be removed", async () => {
  const { repo, shared } = workspace();
  writeFileSync(join(repo.path, ".git", "config.lock"), "");
  const ref = { name: "shared", objectId: shared };
  const result = await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref));
  const isHere = repo.git("branch", "--list", "shared") !== "";
  // The panel says "origin deleted shared, but this machine did not" for `keptHere`.
  expect(result.ok && result.value.kind === "keptHere").toBe(isHere);
});

test("a rename that only fails to move the settings does not pass for one that did nothing", async () => {
  const { repo, shared } = workspace();
  writeFileSync(join(repo.path, ".git", "config.lock"), "");
  const result = await (await mount(repo)).request("branch.rename", { ...here, name: "shared", newName: "ours" });
  expect(repo.git("rev-parse", "refs/heads/ours")).toBe(shared);
  expect(result.ok || result.error.message).toEqual(result.ok || expect.stringContaining("renamed"));
});

/** Runs `deleteRef` with a limit of its own for one command, which `beforeGit` can make slow. */
async function deleteWithin(repo: TestRepo, input: PluginRequestInput<"ref.delete">, timeouts: Record<string, number>) {
  const runner: Runner = {
    run: (argv, options) => localRunner.run(argv, { ...options, timeoutMs: timeouts[argv[0]] ?? options.timeoutMs }),
  };
  const opened = await openRepo(runner, "local", repo.path);
  return deleteRef(opened, input, { deadline: performance.now() + 60_000 }, async (run) => {
    try {
      return { ok: true, value: await run() };
    } catch (cause) {
      if (!(cause instanceof AppFailure)) throw cause;
      return { ok: false, error: cause.error };
    }
  });
}

test("a deletion that does not end in time has an unknown result, and both stops at the remote", async () => {
  const { repo, shared } = workspace();
  const ref = { name: "shared", objectId: shared };
  beforeGit('case "$3" in push|update-ref) exec sleep 5;; esac');
  await expect(deleteWithin(repo, deletion("branch", ref, ref), { push: 200 })).rejects.toMatchObject({
    error: { code: "timeout", unsettled: true },
  });
  await expect(deleteWithin(repo, deletion("branch", ref), { "update-ref": 200 })).rejects.toMatchObject({
    error: { code: "timeout", unsettled: true },
  });
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
});

test("a change does not start when too little time is left for it", async () => {
  const { repo, bare, first, topic, shared } = workspace();
  repo.git("push", "--quiet", "origin", "topic");
  const [before, remote] = [refsOf(repo), refsOf(bare)];
  const opened = await openRepo(localRunner, "local", repo.path);
  const limits = { deadline: performance.now() + 4_000 };
  const notStarted = { error: { code: "timeout", message: expect.stringContaining("not started") } };
  const settle = () => Promise.reject(new Error("the remote was asked"));
  for (const [name, objectId] of [
    ["topic", topic],
    ["shared", shared],
  ]) {
    const input = deletion("branch", { name, objectId }, { name, objectId });
    await expect(deleteRef(opened, input, limits, settle)).rejects.toMatchObject(notStarted);
    await expect(deleteRef(opened, { ...input, remote: null }, limits, settle)).rejects.toMatchObject(notStarted);
  }
  await expect(createBranch(opened, { name: "late", commit: first }, limits)).rejects.toMatchObject(notStarted);
  expect(refsOf(repo)).toEqual(before);
  expect(refsOf(bare)).toEqual(remote);
});

test("a connection that breaks after the remote deleted the branch leaves only this side unknown", async () => {
  const { repo, bare, shared } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh(`case "$command" in *"'update-ref'"*)
    sh -c "$command"; echo "client_loop: send disconnect: Broken pipe" >&2; exit 255;; esac`);
  const ref = { name: "shared", objectId: shared };
  expect(await (await mount(repo, "ssh:t1")).request("ref.delete", deletion("branch", ref, ref))).toMatchObject({
    ok: true,
    value: { kind: "keptHere", error: { code: "host_unreachable", unsettled: true } },
  });
  expect(refsOf(bare).join()).not.toContain("shared");
});

test("remotes with unusual names delete only their own branch", async () => {
  const { repo, bare, shared } = workspace();
  const worker = await mount(repo);
  for (const remote of ["team/fork", "-x", "with.dot", "포크"]) {
    const fork = cloneRepo(bare, "--bare");
    repo.git("config", `remote.${remote}.url`, `file://${fork.path}`);
    repo.git("config", `remote.${remote}.fetch`, `+refs/heads/*:refs/remotes/${remote}/*`);
    const input = { ...deletion("branch", null), remote: { remote, name: "shared", objectId: shared } };
    expect(await worker.request("ref.delete", input), remote).toEqual(deleted);
    expect(refsOf(fork).join()).not.toContain("refs/heads/shared");
    expect(await worker.request("ref.delete", input), remote).toMatchObject({ value: { kind: "notOnRemote" } });
  }
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  const gone = { ...deletion("branch", null), remote: { remote: "gone", name: "shared", objectId: shared } };
  expect(await worker.request("ref.delete", gone)).toMatchObject(failure("git_failed", "does not exist anymore"));
});

test("a branch that the push address no longer has is not said to have changed", async () => {
  const { repo, bare, shared } = workspace();
  const target = cloneRepo(bare, "--bare");
  target.git("update-ref", "-d", "refs/heads/shared");
  repo.git("remote", "set-url", "--push", "origin", `file://${target.path}`);
  const ref = { name: "shared", objectId: shared };
  expect(await (await mount(repo)).request("ref.delete", deletion("branch", null, ref))).toEqual({
    ok: true,
    value: { kind: "notOnRemote" },
  });
});

test("a deletion that reached only the first of two push addresses is not called a failure", async () => {
  const { repo, bare, shared } = workspace();
  repo.git("remote", "set-url", "--add", "--push", "origin", bare.path);
  repo.git("remote", "set-url", "--add", "--push", "origin", newPath("missing"));
  const ref = { name: "shared", objectId: shared };
  const result = await (await mount(repo)).request("ref.delete", deletion("branch", ref, ref));
  expect(refsOf(bare).join()).not.toContain("shared");
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(result).toMatchObject({ ok: false, error: { unsettled: true } });
});

test("a refusal of one push address does not hide that another one broke off", async () => {
  const { repo, bare, shared } = workspace();
  const input = deletion("branch", null, { name: "shared", objectId: shared });
  const worker = await mount(repo);
  const said = [
    ["!\\t:refs/heads/shared\\t[rejected] (stale info)", "fatal: the remote end hung up unexpectedly"],
    ["", "error: git-remote-https died of signal 9"],
  ];
  for (const [stdout, stderr] of said) {
    beforeGit(`[ "$3" = push ] && { printf '${stdout}\\n'; echo '${stderr}' >&2; exit 1; }`);
    expect(await worker.request("ref.delete", input)).toMatchObject({ ok: false, error: { unsettled: true } });
  }
  expect(refsOf(bare).join()).toContain("refs/heads/shared");
});

test("branch.lost counts what only the remote branch has, also when the local one stays", async () => {
  const { repo, other, shared } = workspace();
  other.git("checkout", "--quiet", "shared");
  const theirs = other.commit("theirs");
  other.git("push", "--quiet", "origin", "shared");
  repo.git("fetch", "--quiet");
  repo.git("remote", "set-head", "origin", "shared");
  const worker = await mount(repo);
  const local = { name: "shared", objectId: shared };
  const remoteBranch = { remote: "origin", branch: "shared", commit: theirs };
  const lost = async (input: Pick<PluginRequestInput<"branch.lost">, "local" | "remoteBranch">) => {
    const result = await worker.request("branch.lost", { ...here, ...input });
    return result.ok && [result.value.total, ...result.value.commits.map(({ hash }) => hash)];
  };
  expect(await lost({ local: null, remoteBranch })).toEqual([1, theirs]);
  expect(await lost({ local, remoteBranch })).toEqual([2, theirs, shared]);
  expect(await lost({ local, remoteBranch: null })).toEqual([0]);
  repo.git("tag", "keep", theirs);
  expect(await lost({ local, remoteBranch })).toEqual([0]);
});

test("a push that is killed, here or on an SSH host, has an unknown result, and so has any other change", async () => {
  const { repo, shared, first } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  beforeGit('case "$3" in push|branch) kill -9 $$;; esac');
  const unknown = { ok: false, error: { message: "Git was stopped before it was done.", unsettled: true } };
  const ref = { name: "shared", objectId: shared };
  for (const host of ["local", "ssh:t1"]) {
    const worker = await mount(repo, host);
    expect(await worker.request("ref.delete", deletion("branch", ref, ref)), host).toMatchObject(unknown);
    expect(await worker.request("branch.create", { ...here, name: "x", commit: first }), host).toMatchObject(unknown);
  }
  // Git ends with 129 when it does not know an option, and has done nothing then.
  beforeGit('[ "$3" = branch ] && { echo "usage: git branch [<options>]" >&2; exit 129; }');
  const refused = await (await mount(repo)).request("branch.create", { ...here, name: "x", commit: first });
  expect(refused).toMatchObject(failure("git_failed"));
  expect(refused).not.toHaveProperty("error.unsettled");
});

test("a branch that is checked out while the remote deletes it stays here, and the message tells no more", async () => {
  const { repo, bare, shared } = workspace();
  const worker = await mount(repo);
  const path = newPath("late tree");
  beforeGit(`[ "$3" = push ] && ${realGit} "$1" "$2" worktree add --quiet "${path}" shared > /dev/null 2>&1`);
  const ref = { name: "shared", objectId: shared };
  expect(await worker.request("ref.delete", deletion("branch", ref, ref))).toEqual({
    ok: true,
    value: { kind: "keptHere", error: { code: "ref_checked_out", message: `shared is in use in ${path}.` } },
  });
  expect(repo.git("rev-parse", "refs/heads/shared")).toBe(shared);
  expect(refsOf(bare).join()).not.toContain("shared");
});

test("no message says that nothing was deleted once the remote has deleted the branch", async () => {
  const { repo, topic, shared } = workspace();
  const worker = await mount(repo);
  beforeGit(`[ "$3" = push ] && ${realGit} "$1" "$2" branch -f shared ${topic} > /dev/null`);
  const ref = { name: "shared", objectId: shared };
  const result = await worker.request("ref.delete", deletion("branch", ref, ref));
  expect(result).toMatchObject({
    value: { kind: "keptHere", error: { message: expect.stringContaining("has moved") } },
  });
  expect(JSON.stringify(result)).not.toContain("Nothing was deleted");
});

test("a deleted branch whose settings stay is a success with a warning, here and for both", async () => {
  const { repo, bare, shared } = workspace();
  const lock = join(repo.path, ".git", "config.lock");
  writeFileSync(lock, "");
  const worker = await mount(repo);
  const ref = { name: "shared", objectId: shared };
  const message = "If shared had an upstream setting, that is still in the Git config.";
  const withWarning = { ok: true, value: { kind: "deleted", warning: { code: "repo_locked", message } } };
  for (const remote of [null, ref]) {
    repo.git("update-ref", "refs/heads/shared", shared);
    expect(await worker.request("ref.delete", deletion("branch", ref, remote))).toMatchObject(withWarning);
    expect(repo.git("branch", "--list", "shared")).toBe("");
  }
  expect(refsOf(bare).join()).not.toContain("shared");
  expect(readFileSync(lock, "utf8")).toBe("");

  repo.git("update-ref", "refs/heads/shared", shared);
  beforeGit('[ "$3 $5" = "config --remove-section" ] && kill -9 $$');
  expect(await worker.request("ref.delete", deletion("branch", ref))).toMatchObject({
    ok: true,
    value: { kind: "deleted", warning: { message: expect.stringContaining("not known"), unsettled: true } },
  });
});

test("a rename that did not get to the settings or to HEAD is a success that tells so", async () => {
  const { repo, shared, topic } = workspace();
  const worker = await mount(repo);
  const rename = (name: string, newName: string) => worker.request("branch.rename", { ...here, name, newName });
  const lock = join(repo.path, ".git", "config.lock");
  writeFileSync(lock, "");
  expect(await rename("shared", "ours")).toMatchObject({
    ok: true,
    value: { warning: { code: "repo_locked", message: expect.stringContaining("still those of shared") } },
  });
  expect(repo.git("rev-parse", "refs/heads/ours")).toBe(shared);
  rmSync(lock);

  repo.git("worktree", "add", "--quiet", newPath("linked"), "topic");
  const [folder] = readdirSync(join(repo.path, ".git", "worktrees"));
  writeFileSync(join(repo.path, ".git", "worktrees", folder, "HEAD.lock"), "");
  expect(await rename("topic", "subject")).toMatchObject({
    ok: true,
    value: { warning: { message: expect.stringContaining("HEAD of a worktree still points to topic") } },
  });
  expect(repo.git("rev-parse", "refs/heads/subject")).toBe(topic);
});

test("a branch that moved at the push address is stale, whatever the fetch address has", async () => {
  const { repo, bare, shared } = workspace();
  const target = cloneRepo(bare, "--bare");
  target.git("update-ref", "refs/heads/shared", "refs/heads/main");
  repo.git("remote", "set-url", "--push", "origin", target.path);
  bare.git("update-ref", "-d", "refs/heads/shared");
  const worker = await mount(repo);
  const input = deletion("branch", null, { name: "shared", objectId: shared });
  expect(await worker.request("ref.delete", input)).toMatchObject(failure("lease_stale", "has changed on origin"));

  // An address with a password never becomes an argument of `git ls-remote`.
  repo.git("remote", "set-url", "--push", "origin", "https://ada:s3cret@127.0.0.1:1/x");
  beforeGit(`[ "$3" = push ] && { printf '!\\t:refs/heads/shared\\t[rejected] (stale info)\\n'; exit 1; }
[ "$3" = ls-remote ] && exit 1`);
  const result = await worker.request("ref.delete", input);
  expect(result).toMatchObject(failure("lease_stale"));
  expect(JSON.stringify(result) + worker.logs.join()).not.toContain("s3cret");

  // Never an option for `git ls-remote`.
  const touched = newPath("touched");
  repo.git("config", "remote.origin.pushurl", `--upload-pack=touch ${touched}`);
  expect(await worker.request("ref.delete", input)).toMatchObject(failure("git_failed"));
  expect(existsSync(touched)).toBe(false);
});
