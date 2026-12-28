import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { expect, test } from "vitest";
import { fakeOrca, fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath, type TestRepo } from "../../test/gitRepo";
import { MAX_LOST_COMMITS, type Result } from "../protocol";
import { localRunner } from "./exec/local";
import type { Runner } from "./exec/runner";
import { forcePush, pushRef } from "./git/push";
import { openRepo } from "./git/repo";
import * as main from "./main";

// Pushes, with real repositories, bare remotes and hooks.

const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
/** Runs `script` before Git, which knows the name of the command as `$3`. */
const beforeGit = (script: string) => fakeProgram("git", `${script}\nexec ${realGit} "$@"`);

async function mount(repo: TestRepo, hostId = "local"): Promise<TestWorker> {
  const workspace = { id: "w0", kind: "worktree", name: "workspace", branch: null, path: repo.path, hostId };
  return mountWorker(main, {
    host: mockHost({ results: { "workspace.list": { workspaces: [workspace], truncated: false } } }),
  });
}

/** A clone of a bare remote, on `main` with a changed file and a new one. `topic` is only here, with its own commit. */
function workspace() {
  const seed = initRepo();
  seed.write("file", "one\n");
  seed.git("add", ".");
  seed.git("commit", "--quiet", "-m", "first");
  const bare = cloneRepo(seed, "--bare");
  const repo = cloneRepo(bare);
  const first = repo.git("rev-parse", "HEAD");
  const topic = commitOn(repo, "topic", first);
  repo.write("file", "two\n");
  repo.write("new", "text\n");
  return { repo, bare, other: cloneRepo(bare), first, topic };
}

/** Moves the branch to a new commit on `parent` without a checkout, and returns that commit. */
function commitOn(repo: TestRepo, name: string, parent: string, subject = `on ${name}`): string {
  const commit = repo.git("commit-tree", "-p", parent, "-m", subject, `${parent}^{tree}`);
  repo.git("update-ref", `refs/heads/${name}`, commit);
  return commit;
}

/** `shared` is on the remote with two commits of someone else, and here with another one. */
function diverged() {
  const made = workspace();
  const { repo, bare, other, first } = made;
  const theirs = commitOn(other, "shared", commitOn(other, "shared", first, "older"), "newer");
  other.git("push", "--quiet", "origin", "refs/heads/shared");
  const ours = commitOn(repo, "shared", first, "ours");
  return { ...made, theirs, ours, before: refsOf(bare) };
}

const refsOf = (repo: TestRepo, ...patterns: string[]) =>
  repo
    .git("for-each-ref", "--format=%(refname) %(objectname)", ...patterns)
    .split("\n")
    .filter(Boolean);

/** Where HEAD is, and all that Git knows about the files. */
const placeOf = (repo: TestRepo) => [
  repo.git("symbolic-ref", "HEAD"),
  repo.git("rev-parse", "HEAD"),
  repo.git("status", "--porcelain=v2"),
  repo.git("ls-files", "--stage"),
  readFileSync(join(repo.path, "file"), "utf8"),
  readFileSync(join(repo.path, "new"), "utf8"),
];

const upstreamOf = (repo: TestRepo, name: string) =>
  repo.git("for-each-ref", "--format=%(upstream)", `refs/heads/${name}`);

const push = (worker: TestWorker, kind: "branch" | "tag", name: string, objectId: string, remote = "origin") =>
  worker.request("ref.push", { workspaceId: "w0", kind, name, objectId, remote });
const review = (worker: TestWorker, name: string, objectId: string, remote = "origin") =>
  worker.request("branch.reviewForcePush", { workspaceId: "w0", name, objectId, remote });
const force = (worker: TestWorker, name: string, objectId: string, lease: string, remote = "origin") =>
  worker.request("branch.forcePush", { workspaceId: "w0", name, objectId, remote, lease });

const pushed = { ok: true, value: { kind: "pushed" } };
const pushedAndLinked = { ok: true, value: { kind: "pushed", hasNewUpstream: true } };
const moved = { ok: true, value: { kind: "moved" } };
const failure = (code: string, message = "") => ({
  ok: false,
  error: { code, message: expect.stringContaining(message) },
});
const isUnsettled = (result: Result<unknown>) => !result.ok && result.error.unsettled === true;

function hook(repo: TestRepo, name: string, script: string): void {
  const folder = existsSync(join(repo.path, ".git")) ? join(repo.path, ".git", "hooks") : join(repo.path, "hooks");
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
}

test("rejects invalid input, above all a lease that is not a full commit id", async () => {
  const worker = await mountWorker(main);
  const id = "a".repeat(40);
  const branch = { name: "x", objectId: id, remote: "origin" };
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["ref.push", branch],
    ["ref.push", { ...branch, kind: "remote" }],
    ["ref.push", { ...branch, kind: "tag", objectId: "x" }],
    ["ref.push", { ...branch, kind: "tag", remote: "" }],
    ["branch.reviewForcePush", { ...branch, name: undefined }],
    ["branch.forcePush", branch],
    ...["", "abc1234", "HEAD", `${id}:x`, null].map((lease): [Parameters<TestWorker["request"]>[0], object] => [
      "branch.forcePush",
      { ...branch, lease },
    ]),
    ["branch.forcePush", { ...branch, objectId: "+x", lease: id }],
  ];
  for (const [name, input] of wrong) {
    const request = worker.request(name, { workspaceId: "w0", ...input } as never);
    await expect(request, JSON.stringify([name, input])).rejects.toMatchObject({ code: "invalid_params" });
  }
});

test("pushes one branch that is not checked out, links it, and changes nothing else, whatever the settings say", async () => {
  const { repo, bare, first, topic } = workspace();
  commitOn(repo, "private", first);
  repo.git("tag", "-m", "note", "note", topic);
  for (const [key, value] of [
    ["push.followTags", "true"],
    ["push.default", "matching"],
    ["push.recurseSubmodules", "on-demand"],
    ["remote.origin.push", "+refs/heads/*:refs/heads/*"],
  ]) {
    repo.git("config", key, value);
  }
  const [place, here, there] = [placeOf(repo), refsOf(repo), refsOf(bare)];
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  expect(refsOf(bare)).toEqual([...there, `refs/heads/topic ${topic}`]);
  expect(refsOf(repo).filter((ref) => ref !== `refs/remotes/origin/topic ${topic}`)).toEqual(here);
  expect(placeOf(repo)).toEqual(place);
  expect(upstreamOf(repo, "topic")).toBe("refs/remotes/origin/topic");

  expect(await push(worker, "branch", "topic", topic)).toEqual({ ok: true, value: { kind: "upToDate" } });
  const next = commitOn(repo, "topic", topic);
  // The link is there already, so the remote is not asked first.
  beforeGit('[ "$3" = ls-remote ] && exit 1');
  expect(await push(worker, "branch", "topic", next)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/topic")).toBe(next);
});

test("a remote that is set up as a mirror gets one ref too, and loses none", async () => {
  const { repo, bare, topic, other, first } = workspace();
  const theirs = commitOn(other, "theirs", first);
  other.git("push", "--quiet", "origin", "refs/heads/theirs");
  repo.git("config", "remote.origin.mirror", "true");
  const before = refsOf(bare);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  expect(refsOf(bare)).toEqual([...before, `refs/heads/topic ${topic}`]);
  // The mirror setting must not turn a plain push into a forced one either.
  const ours = commitOn(repo, "theirs", first, "ours");
  expect(await push(worker, "branch", "theirs", ours)).toMatchObject(failure("push_rejected_non_ff"));
  expect(bare.git("rev-parse", "refs/heads/theirs")).toBe(theirs);
});

test.each([
  ["+refs/heads/topic:refs/heads/copy"],
  ["+refs/heads/t*:refs/heads/c*"],
  ["refs/heads/topic:copy"],
  ["+refs/heads/*:refs/heads/mine/*"],
])("a push does not move the local branch that the settings fetch into (%s)", async (refspec) => {
  const { repo, bare, topic, first } = workspace();
  for (const name of ["copy", "copic", "mine/topic"]) commitOn(repo, name, first, "only here");
  repo.git("config", "--replace-all", "remote.origin.fetch", refspec);
  const here = refsOf(repo, "refs/heads");
  expect(await push(await mount(repo), "branch", "topic", topic)).toMatchObject(pushed);
  expect(bare.git("rev-parse", "refs/heads/topic")).toBe(topic);
  expect(refsOf(repo, "refs/heads")).toEqual(here);
});

test("a push still moves the remote branch when only a later refspec is for a local one", async () => {
  const { repo, topic } = workspace();
  repo.git("config", "--add", "remote.origin.fetch", "+refs/*:refs/*");
  expect(await push(await mount(repo), "branch", "topic", topic)).toMatchObject(pushed);
  expect(repo.git("rev-parse", "refs/remotes/origin/topic")).toBe(topic);
});

test("only the first push of a name sets the upstream, also after a rename", async () => {
  const { repo, bare, topic, first } = workspace();
  const worker = await mount(repo);
  // On the remote already, but nobody has linked it here.
  bare.git("update-ref", "refs/heads/linked", first);
  const linked = commitOn(repo, "linked", first);
  expect(await push(worker, "branch", "linked", linked)).toEqual(pushed);
  expect(upstreamOf(repo, "linked")).toBe("");

  await push(worker, "branch", "topic", topic);
  repo.git("branch", "-m", "topic", "renamed");
  expect(upstreamOf(repo, "renamed")).toBe("refs/remotes/origin/topic");
  expect(await push(worker, "branch", "renamed", topic)).toEqual(pushedAndLinked);
  expect(upstreamOf(repo, "renamed")).toBe("refs/remotes/origin/renamed");
  expect(bare.git("rev-parse", "refs/heads/topic", "refs/heads/renamed")).toBe(`${topic}\n${topic}`);
});

test("a push goes to the chosen remote only", async () => {
  const { repo, bare, topic } = workspace();
  const fork = cloneRepo(bare, "--bare");
  repo.git("remote", "add", "team/fork", `file://${fork.path}`);
  const before = refsOf(bare);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic, "team/fork")).toEqual(pushed);
  expect(fork.git("rev-parse", "refs/heads/topic")).toBe(topic);
  expect(refsOf(bare)).toEqual(before);
  expect(await push(worker, "branch", "topic", topic, "gone")).toMatchObject(failure("git_failed", "does not exist"));
});

test("a pushed branch that could not be linked is a success with a warning", async () => {
  const { repo, bare, topic } = workspace();
  writeFileSync(join(repo.path, ".git", "config.lock"), "");
  expect(await push(await mount(repo), "branch", "topic", topic)).toMatchObject({
    ok: true,
    value: { kind: "pushed", warning: { code: "repo_locked", message: expect.stringContaining("upstream of topic") } },
  });
  expect(bare.git("rev-parse", "refs/heads/topic")).toBe(topic);
});

test("a branch or tag that is no longer where the user saw it is not pushed", async () => {
  const { repo, bare, first, topic } = workspace();
  repo.git("tag", "v1", topic);
  const before = refsOf(bare);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", first)).toEqual(moved);
  expect(await push(worker, "branch", "gone", first)).toEqual(moved);
  expect(await push(worker, "tag", "v1", first)).toEqual(moved);
  expect(refsOf(bare)).toEqual(before);
});

test("a history that has split is told apart from a refusal of the server, and nothing changes", async () => {
  const { repo, bare, ours, before } = diverged();
  const worker = await mount(repo);
  const place = placeOf(repo);
  // Git has not seen the remote commits yet, and then it has.
  for (const reason of ["fetch first", "non-fast-forward"]) {
    const result = await push(worker, "branch", "shared", ours);
    expect(result).toMatchObject(failure("push_rejected_non_ff"));
    expect(result).toMatchObject({
      error: { detail: `! refs/heads/shared:refs/heads/shared [rejected] (${reason})` },
    });
    repo.git("fetch", "--quiet");
  }
  expect(refsOf(bare)).toEqual(before);
  expect(placeOf(repo)).toEqual(place);
});

test("the review lists what the remote branch loses, and the force push replaces just that", async () => {
  const { repo, bare, other, first, theirs, ours, before } = diverged();
  const [place, here] = [placeOf(repo), refsOf(repo, "refs/heads", "refs/tags")];
  const worker = await mount(repo);
  const older = other.git("rev-parse", `${theirs}^`);
  expect(await review(worker, "shared", ours)).toEqual({
    ok: true,
    value: {
      kind: "read",
      commit: theirs,
      lost: {
        commits: [
          { hash: theirs, subject: "newer", author: "Ada" },
          { hash: older, subject: "older", author: "Ada" },
        ],
        total: 2,
      },
    },
  });
  expect(refsOf(bare)).toEqual(before);
  expect(await force(worker, "shared", ours, theirs)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/shared", "refs/heads/main")).toBe(`${ours}\n${first}`);
  expect(refsOf(repo, "refs/heads", "refs/tags")).toEqual(here);
  expect(placeOf(repo)).toEqual(place);
});

test("a push of someone else after the review is never overwritten, and the next review has it", async () => {
  const { repo, bare, other, theirs, ours } = diverged();
  const worker = await mount(repo);
  await review(worker, "shared", ours);
  const later = commitOn(other, "shared", theirs, "later");
  other.git("push", "--quiet", "origin", "refs/heads/shared");
  // Not even when this machine has seen it in the meantime.
  repo.git("fetch", "--quiet");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(
    failure("lease_stale", "shared has changed on origin since you checked it."),
  );
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(later);
  expect(await review(worker, "shared", ours)).toMatchObject({ value: { commit: later, lost: { total: 3 } } });
  expect(await force(worker, "shared", ours, later)).toEqual(pushed);
});

test("a force push has exactly the commit that was reviewed, also when the branch moves", async () => {
  const { repo, bare, theirs, ours, first } = diverged();
  const worker = await mount(repo);
  const before = refsOf(bare);
  const unseen = commitOn(repo, "shared", ours, "unseen");
  expect(await review(worker, "shared", ours)).toEqual(moved);
  expect(await force(worker, "shared", ours, theirs)).toEqual(moved);
  expect(refsOf(bare)).toEqual(before);

  repo.git("update-ref", "refs/heads/shared", ours);
  beforeGit(`[ "$3" = push ] && ${realGit} "$1" "$2" update-ref refs/heads/shared ${unseen}`);
  expect(await force(worker, "shared", ours, theirs)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/shared", "refs/heads/main")).toBe(`${ours}\n${first}`);
});

test("a review tells when the remote branch is gone, and counts more commits than it lists", async () => {
  const { repo, bare, other, theirs, ours } = diverged();
  const worker = await mount(repo);
  let tip = theirs;
  for (let index = 0; index < MAX_LOST_COMMITS; index++) tip = commitOn(other, "shared", tip);
  other.git("push", "--quiet", "origin", "refs/heads/shared");
  const result = await review(worker, "shared", ours);
  if (!result.ok || result.value.kind !== "read") throw new Error("the review has failed");
  expect(result.value.lost.total).toBe(MAX_LOST_COMMITS + 2);
  expect(result.value.lost.commits).toHaveLength(MAX_LOST_COMMITS);
  bare.git("update-ref", "-d", "refs/heads/shared");
  expect(await review(worker, "shared", ours)).toEqual({ ok: true, value: { kind: "notOnRemote" } });
});

test("a review of a mirror keeps the branches that are only here", async () => {
  const { repo, bare, theirs, ours } = diverged();
  repo.git("config", "remote.origin.mirror", "true");
  repo.git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  repo.git("config", "--add", "remote.origin.fetch", "^refs/heads/shared");
  const worker = await mount(repo);
  const here = refsOf(repo, "refs/heads");
  // The settings leave this branch out, and the review finds it all the same.
  expect(await review(worker, "shared", ours)).toMatchObject({ value: { commit: theirs, lost: { total: 2 } } });
  expect(refsOf(repo, "refs/heads")).toEqual(here);
  expect(await force(worker, "shared", ours, theirs)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(ours);
});

test("a review looks where the push goes, and refuses when that is not one state", async () => {
  const { repo, bare, theirs, ours, first } = diverged();
  const target = cloneRepo(bare, "--bare");
  const there = commitOn(target, "shared", theirs, "only there");
  repo.git("remote", "set-url", "--push", "origin", `file://${target.path}`);
  const worker = await mount(repo);
  expect(await review(worker, "shared", ours)).toMatchObject({ value: { commit: there, lost: { total: 3 } } });
  repo.git("remote", "set-url", "--add", "--push", "origin", bare.path);
  expect(await review(worker, "shared", ours)).toMatchObject(failure("git_failed", "do not have the same shared"));
  // One takes it and the other does not.
  const result = await force(worker, "shared", ours, there);
  expect(isUnsettled(result)).toBe(true);
  expect(bare.git("rev-parse", "refs/heads/shared", "refs/heads/main")).toBe(`${theirs}\n${first}`);
});

test("a refusal of the server is shown as it is, for a branch, a force push and a tag", async () => {
  const { repo, bare, topic, theirs, ours, before } = diverged();
  repo.git("tag", "v1", topic);
  hook(bare, "pre-receive", "echo 'GH006: Protected branch update failed.' >&2; exit 1");
  const worker = await mount(repo);
  for (const result of [
    await push(worker, "branch", "topic", topic),
    await force(worker, "shared", ours, theirs),
    await push(worker, "tag", "v1", topic),
  ]) {
    expect(result).toMatchObject(failure("push_rejected_remote", "origin did not accept the push"));
    expect(result).toMatchObject({ error: { detail: expect.stringContaining("remote: GH006: Protected branch") } });
  }
  rmSync(join(bare.path, "hooks", "pre-receive"));
  // The server says "non-fast-forward" here, but as its own rule. Another force push would not help.
  bare.git("config", "receive.denyNonFastForwards", "true");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("push_rejected_remote"));
  expect(refsOf(bare)).toEqual(before);
  expect(upstreamOf(repo, "topic")).toBe("");
});

test("the pre-push hook runs, and all that it prints is shown when it fails", async () => {
  const { repo, bare, topic, theirs, ours, before } = diverged();
  // Its output can look like that of Git.
  hook(
    repo,
    "pre-push",
    "echo 'tests failed'; printf -- '-\\tremoved line\\n+\\tadded line\\n'; echo lint >&2; exit 1",
  );
  const worker = await mount(repo);
  for (const result of [await push(worker, "branch", "topic", topic), await force(worker, "shared", ours, theirs)]) {
    expect(result).toMatchObject(failure("git_failed"));
    expect(result).toMatchObject({ error: { detail: expect.stringMatching(/lint[^]*tests failed/) } });
    expect(isUnsettled(result)).toBe(false);
  }
  expect(refsOf(bare)).toEqual(before);
});

test("pushes only the chosen tag, also one that no branch has, and never over another one", async () => {
  const { repo, bare, first, topic } = workspace();
  const loose = repo.git("commit-tree", "-p", topic, "-m", "loose", `${topic}^{tree}`);
  const worker = await mount(repo);
  const make = async (name: string, message: string) => {
    const made = await worker.request("tag.create", { workspaceId: "w0", name, commit: loose, message });
    if (!made.ok) throw new Error(made.error.message);
    expect(made.value.objectId).toBe(repo.git("rev-parse", `refs/tags/${name}`));
    return made.value.objectId;
  };
  const [noted] = [await make("noted", "note"), await make("other", "")];
  // A branch of the same name stays out of it.
  repo.git("branch", "noted", first);
  const before = refsOf(bare);
  expect(await push(worker, "tag", "noted", noted)).toEqual(pushed);
  expect(refsOf(bare)).toEqual([...before, `refs/tags/noted ${noted}`]);
  expect(bare.git("rev-parse", "refs/tags/noted^{commit}")).toBe(loose);
  expect(await push(worker, "tag", "noted", noted)).toEqual({ ok: true, value: { kind: "upToDate" } });

  repo.git("tag", "-f", "noted", first);
  const result = await push(worker, "tag", "noted", first);
  expect(result).toMatchObject(failure("tag_exists_remote", "Delete the tag from origin first"));
  expect(bare.git("rev-parse", "refs/tags/noted")).toBe(noted);
});

test("a push that one of several addresses took is not called a failure", async () => {
  const { repo, bare, topic } = workspace();
  const closed = cloneRepo(bare, "--bare");
  hook(closed, "pre-receive", "exit 1");
  for (const second of [closed.path, newPath("missing")]) {
    bare.git("update-ref", "-d", "refs/heads/topic");
    repo.git("config", "--replace-all", "remote.origin.pushurl", bare.path);
    repo.git("config", "--add", "remote.origin.pushurl", second);
    // The check for a first push already finds that the missing one does not answer, so nothing starts.
    const worker = await mount(repo);
    if (second !== closed.path) beforeGit(`[ "$3" = ls-remote ] && exit 0`);
    const result = await push(worker, "branch", "topic", topic);
    expect(bare.git("rev-parse", "refs/heads/topic")).toBe(topic);
    expect(isUnsettled(result)).toBe(true);
    expect(result).toMatchObject({ error: { message: "origin did not say for sure that it took topic." } });
  }
});

test("a push that was cut off has an unknown result", async () => {
  const { repo, topic, theirs, ours } = diverged();
  const worker = await mount(repo);
  for (const end of [
    "kill -9 $$",
    "echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128",
    "echo 'error: git-remote-https died of signal 15' >&2; exit 128",
    "printf 'error: RPC failed; curl 56\\nerror: failed to push some refs to x\\n' >&2; exit 1",
    "printf '!\\trefs/heads/topic:refs/heads/topic\\t[remote failure] (remote failed to report status)\\n'; exit 1",
  ]) {
    beforeGit(`[ "$3" = push ] && { ${end}; }`);
    expect(isUnsettled(await push(worker, "branch", "topic", topic)), end).toBe(true);
  }
  beforeGit('[ "$3" = push ] && kill -9 $$');
  expect(isUnsettled(await force(worker, "shared", ours, theirs))).toBe(true);
  // Before the push itself, nothing can have changed.
  beforeGit('[ "$3" = ls-remote ] && { echo "fatal: the remote end hung up unexpectedly" >&2; exit 128; }');
  expect(isUnsettled(await push(worker, "branch", "topic", topic))).toBe(false);
});

test("over SSH, unusual names arrive unchanged, and a connection that breaks leaves the result unknown", async () => {
  const { repo, bare, first } = workspace();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const broken = newPath("broken");
  fakeSsh(`[ -e ${broken} ] && case "$command" in *"'push'"*) sh -c "$command"; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  const name = "it's-$HOME;`id`\"/한글";
  const commit = commitOn(repo, name, first);
  expect(await push(worker, "branch", name, commit)).toEqual(pushed);
  expect(bare.git("rev-parse", `refs/heads/${name}`)).toBe(commit);
  const next = commitOn(repo, name, commit);
  writeFileSync(broken, "");
  const result = await push(worker, "branch", name, next);
  expect(result).toMatchObject({ error: { code: "host_unreachable", unsettled: true } });
  expect(bare.git("rev-parse", `refs/heads/${name}`)).toBe(next);
});

test("a password in the address is no argument and in no message, and no command has --force or a + refspec", async () => {
  const { repo, theirs, ours, topic } = diverged();
  const log = newPath("log");
  const worker = await mount(repo);
  beforeGit(`printf '%s\\n' "$*" >> ${log}`);
  await push(worker, "branch", "shared", ours);
  await review(worker, "shared", ours);
  await force(worker, "shared", ours, theirs);
  repo.git("remote", "set-url", "--push", "origin", "https://ada:s3cret@127.0.0.1:1/x");
  const results = [
    await push(worker, "branch", "topic", topic),
    await review(worker, "shared", ours),
    await force(worker, "shared", ours, theirs),
  ];
  expect(results[0]).toMatchObject({ ok: false });
  // The test itself runs this one too.
  const commands = readFileSync(log, "utf8")
    .split("\n")
    .filter((command) => !command.includes(" remote set-url "));
  expect(JSON.stringify(results) + worker.logs.join() + commands.join()).not.toContain("s3cret");
  const pushes = commands.filter((command) => command.includes(" push "));
  expect(pushes.length).toBeGreaterThanOrEqual(4);
  for (const command of pushes) {
    expect(command).not.toMatch(/--force(?!-with-lease=refs\/heads\/shared:[0-9a-f]{40} )| -f | \+/);
    expect(command.match(/\S+$/)?.[0]).toMatch(/^(refs\/heads\/\w+|[0-9a-f]{40}):refs\/heads\/\w+$/);
  }
});

/** Runs `script` once, right before the first Git command named `name` that starts from now on. */
function onceBefore(name: string, script: string): void {
  const done = newPath("done");
  beforeGit(`[ "$3" = ${name} ] && [ ! -e ${done} ] && { : > ${done}; { ${script}; } > /dev/null 2>&1; }`);
}
const inBare = (bare: TestRepo, ...argv: string[]) => [realGit, "-C", bare.path, ...argv].join(" ");

test("a branch or tag that someone else makes during a first push is kept", async () => {
  const { repo, bare, other, first, topic } = workspace();
  const theirs = commitOn(other, "theirs", first);
  other.git("push", "--quiet", "origin", "refs/heads/theirs");
  repo.git("tag", "v1", topic);
  const worker = await mount(repo);
  // After the check for a first push, and before the push itself.
  onceBefore("push", inBare(bare, "update-ref", "refs/heads/topic", theirs));
  expect(await push(worker, "branch", "topic", topic)).toMatchObject(failure("push_rejected_non_ff"));
  onceBefore("push", inBare(bare, "update-ref", "refs/tags/v1", theirs));
  expect(await push(worker, "tag", "v1", topic)).toMatchObject(failure("tag_exists_remote"));
  expect(bare.git("rev-parse", "refs/heads/topic", "refs/tags/v1")).toBe(`${theirs}\n${theirs}`);
  expect(upstreamOf(repo, "topic")).toBe("");
});

test("a push of someone else while the server handles ours is never overwritten", async () => {
  const { repo, bare, other, first, topic, theirs, ours } = diverged();
  const later = commitOn(other, "later", theirs);
  other.git("push", "--quiet", "origin", "refs/heads/later");
  bare.git("update-ref", "refs/heads/topic", first);
  repo.git("tag", "v1", topic);
  const worker = await mount(repo);
  // The hook runs after the server has told where its refs are, and before it changes them.
  const during = (ref: string) =>
    hook(bare, "pre-receive", `unset GIT_QUARANTINE_PATH; ${inBare(bare, "update-ref", ref, later)}`);
  during("refs/heads/shared");
  const forced = await force(worker, "shared", ours, theirs);
  during("refs/heads/topic");
  const plain = await push(worker, "branch", "topic", topic);
  during("refs/tags/v1");
  const tag = await push(worker, "tag", "v1", topic);
  expect(bare.git("rev-parse", "refs/heads/shared", "refs/heads/topic", "refs/tags/v1").split("\n")).toEqual([
    later,
    later,
    later,
  ]);
  expect(plain).toMatchObject(failure("push_rejected_non_ff"));
  expect(tag).toMatchObject(failure("tag_exists_remote"));
  expect(forced).toMatchObject(failure("lease_stale"));
});

test("a remote branch that someone deletes or locks while the server handles the push is told apart", async () => {
  const { repo, bare, theirs, ours } = diverged();
  const worker = await mount(repo);
  hook(bare, "pre-receive", `unset GIT_QUARANTINE_PATH; ${inBare(bare, "update-ref", "-d", "refs/heads/shared")}`);
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("lease_stale"));
  bare.git("update-ref", "refs/heads/shared", theirs);
  rmSync(join(bare.path, "hooks", "pre-receive"));
  writeFileSync(join(bare.path, "refs", "heads", "shared.lock"), "");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("push_rejected_remote"));
  // A hook can print what Git prints about a ref that has moved.
  rmSync(join(bare.path, "refs", "heads", "shared.lock"));
  hook(bare, "pre-receive", "echo \"cannot lock ref 'x': is at 1 but expected 2\" >&2; exit 1");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("push_rejected_remote"));
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(theirs);
});

test("a branch that is only behind the remote one has nothing to replace", async () => {
  const { repo, theirs, first } = diverged();
  repo.git("update-ref", "refs/heads/shared", first);
  const worker = await mount(repo);
  const before = refsOf(repo);
  expect(await push(worker, "branch", "shared", first)).toMatchObject(failure("push_rejected_non_ff"));
  expect(await review(worker, "shared", first)).toEqual({ ok: true, value: { kind: "behind", ahead: { total: 2 } } });
  expect(refsOf(repo)).toEqual(before);
  repo.git("update-ref", "refs/heads/shared", theirs);
  expect(await review(worker, "shared", theirs)).toMatchObject({ value: { kind: "read", lost: { total: 0 } } });
});

test("the review has a push that arrives while it runs", async () => {
  const { repo, bare, other, theirs, ours } = diverged();
  const later = commitOn(other, "later", theirs);
  other.git("push", "--quiet", "origin", "refs/heads/later");
  bare.git("update-ref", "-d", "refs/heads/later");
  const worker = await mount(repo);
  onceBefore("ls-remote", inBare(bare, "update-ref", "refs/heads/shared", later));
  expect(await review(worker, "shared", ours)).toMatchObject({ value: { commit: later, lost: { total: 3 } } });
});

test("a remote branch that is deleted after the review does not come back, nor is one that was made anew replaced", async () => {
  const { repo, bare, first, theirs, ours } = diverged();
  const worker = await mount(repo);
  await review(worker, "shared", ours);
  bare.git("update-ref", "-d", "refs/heads/shared");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("lease_stale"));
  expect(refsOf(bare, "refs/heads/shared")).toEqual([]);
  bare.git("update-ref", "refs/heads/shared", first);
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("lease_stale"));
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(first);
});

test("a review of an unrelated history lists all of it", async () => {
  const { repo, bare, other } = workspace();
  const root = other.git("commit-tree", "-m", "root", "HEAD^{tree}");
  const theirs = commitOn(other, "island", root, "on top");
  other.git("push", "--quiet", "origin", "refs/heads/island");
  const ours = repo.git("commit-tree", "-m", "ours", "HEAD^{tree}");
  repo.git("update-ref", "refs/heads/island", ours);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "island", ours)).toMatchObject(failure("push_rejected_non_ff"));
  expect(await review(worker, "island", ours)).toMatchObject({
    value: { commit: theirs, lost: { commits: [{ hash: theirs }, { hash: root }], total: 2 } },
  });
  expect(await force(worker, "island", ours, theirs)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/island")).toBe(ours);
});

test("a shallow clone of one branch pushes another one, and its review finds what the remote loses", async () => {
  const { bare, other, first, theirs } = diverged();
  const tip = commitOn(other, "main", first, "tip");
  other.git("push", "--quiet", "origin", "refs/heads/main");
  const shallow = cloneRepo(bare, "--depth=1");
  const ours = commitOn(shallow, "shared", tip, "ours");
  const topic = commitOn(shallow, "topic", tip);
  const worker = await mount(shallow);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/topic")).toBe(topic);
  expect(await push(worker, "branch", "shared", ours)).toMatchObject(failure("push_rejected_non_ff"));
  const result = await review(worker, "shared", ours);
  expect(result).toMatchObject({ value: { kind: "read", commit: theirs } });
  if (!result.ok || result.value.kind !== "read") throw new Error("the review has failed");
  expect(result.value.lost.commits.map(({ subject }) => subject).slice(0, 2)).toEqual(["newer", "older"]);
  expect(await force(worker, "shared", ours, theirs)).toEqual(pushed);
});

test("a review never counts too few commits when a shallow clone has only the last one of the remote branch", async () => {
  const { bare, theirs } = diverged();
  const shallow = cloneRepo(bare, "--depth=1", "--no-single-branch");
  const ours = commitOn(shallow, "shared", shallow.git("rev-parse", "HEAD"), "ours");
  const result = await review(await mount(shallow), "shared", ours);
  // The remote loses "newer" and "older". Not to know that is fine, but not to call it one commit.
  expect(result).toMatchObject({ value: { commit: theirs, lost: { total: 1, isPartial: true } } });
});

test("a review keeps the local commits of a branch in a mirror clone", async () => {
  const { bare, first } = diverged();
  const mirror = cloneRepo(bare, "--mirror");
  const path = newPath("worktree");
  mirror.git("worktree", "add", "--quiet", "--detach", path);
  const ours = commitOn(mirror, "shared", first, "ours");
  mirror.git("branch", "mine", first);
  mirror.git("config", "fetch.prune", "true");
  bare.git("update-ref", "refs/heads/shared", commitOn(bare, "later", first, "later"));
  const before = refsOf(mirror);
  expect(await review(await mount({ ...mirror, path }), "shared", ours)).toMatchObject({
    value: { kind: "read", lost: { total: 1 } },
  });
  expect(mirror.git("rev-parse", "refs/heads/shared")).toBe(ours);
  expect(refsOf(mirror)).toEqual(before);
});

test("a branch and a tag of one name are pushed apart from each other", async () => {
  const { repo, bare, first, topic } = workspace();
  repo.git("tag", "topic", first);
  bare.git("update-ref", "refs/tags/topic", first);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  expect(refsOf(bare, "refs/heads/topic", "refs/tags/topic")).toEqual([
    `refs/heads/topic ${topic}`,
    `refs/tags/topic ${first}`,
  ]);
  expect(await push(worker, "tag", "topic", first)).toEqual({ ok: true, value: { kind: "upToDate" } });
});

test("a branch that follows one of another name goes to its own name and leaves the other alone", async () => {
  const { repo, bare, first, topic } = workspace();
  repo.git("branch", "--set-upstream-to=origin/main", "topic");
  repo.git("config", "push.default", "upstream");
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushedAndLinked);
  expect(bare.git("rev-parse", "refs/heads/main", "refs/heads/topic")).toBe(`${first}\n${topic}`);
  // Once the name is on the remote, a push does not touch what the user has linked.
  repo.git("branch", "--set-upstream-to=origin/main", "topic");
  const next = commitOn(repo, "topic", topic);
  expect(await push(worker, "branch", "topic", next)).toEqual(pushed);
  expect(upstreamOf(repo, "topic")).toBe("refs/remotes/origin/main");
  expect(bare.git("rev-parse", "refs/heads/main")).toBe(first);
});

test("pushes with a detached HEAD, and with one on a branch without commits", async () => {
  const { repo, bare, topic } = workspace();
  repo.git("tag", "v1", topic);
  const worker = await mount(repo);
  repo.git("checkout", "--quiet", "--detach");
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  repo.git("symbolic-ref", "HEAD", "refs/heads/unborn");
  expect(await push(worker, "tag", "v1", topic)).toEqual(pushed);
  expect(await push(worker, "branch", "unborn", topic)).toEqual(moved);
  expect(repo.git("symbolic-ref", "HEAD")).toBe("refs/heads/unborn");
  expect(refsOf(bare, "refs/heads/unborn")).toEqual([]);
});

test("a pre-push hook that commits and prints does not change what is pushed", async () => {
  const { repo, bare, first, topic, theirs, ours } = diverged();
  const [onTopic, onShared] = [commitOn(repo, "a", topic), commitOn(repo, "b", ours)];
  const update = (name: string, commit: string) => `${realGit} update-ref refs/heads/${name} ${commit}`;
  hook(repo, "pre-push", `echo 'all good'; echo note >&2; ${update("topic", onTopic)}; ${update("shared", onShared)}`);
  const worker = await mount(repo);
  expect(await push(worker, "branch", "topic", topic)).toEqual(pushed);
  repo.git("update-ref", "refs/heads/shared", ours);
  expect(await force(worker, "shared", ours, theirs)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/topic", "refs/heads/shared", "refs/heads/main").split("\n")).toEqual([
    topic,
    ours,
    first,
  ]);
});

test("what a failing pre-push hook prints is not taken for a problem with the remote or the repository", async () => {
  const { repo, topic } = workspace();
  const worker = await mount(repo);
  for (const [text, end] of [
    ["Error: connect ECONNREFUSED: Connection refused", "exit 1"],
    ["fatal: not a git repository", "exit 128"],
    ["Permission denied (publickey)", "kill -9 $$"],
  ]) {
    hook(repo, "pre-push", `echo '${text}' >&2; ${end}`);
    const result = await push(worker, "branch", "topic", topic);
    expect.soft(result, text).toMatchObject(failure("git_failed", "Git could not complete the request."));
    expect.soft(result, text).toMatchObject({
      error: { message: expect.stringContaining("pre-push hook"), detail: expect.stringContaining(text) },
    });
    expect.soft(isUnsettled(result), text).toBe(false);
  }
});

test("a server hook that fails after the refs have changed does not make the push a failure", async () => {
  const { repo, bare, topic } = workspace();
  hook(bare, "post-receive", "echo 'deploy failed: Connection refused' >&2; exit 1");
  expect(await push(await mount(repo), "branch", "topic", topic)).toEqual(pushed);
  expect(bare.git("rev-parse", "refs/heads/topic")).toBe(topic);
});

test("a push that takes too long has an unknown result", async () => {
  const { repo, bare, topic, theirs, ours } = diverged();
  const run: Runner["run"] = (argv, options) =>
    localRunner.run(argv, { ...options, timeoutMs: argv.includes("push") ? 1_500 : options.timeoutMs });
  const opened = await openRepo({ ...localRunner, run }, "local", repo.path);
  // The server takes the push, but answers too late.
  hook(bare, "post-receive", "sleep 4");
  const limits = () => ({ deadline: performance.now() + 60_000 });
  const timedOut = { error: { code: "timeout", unsettled: true } };
  await expect(
    pushRef(opened, { kind: "branch", remote: "origin", name: "topic", objectId: topic }, limits()),
  ).rejects.toMatchObject(timedOut);
  await expect(
    forcePush(opened, { remote: "origin", name: "shared", objectId: ours, lease: theirs }, limits()),
  ).rejects.toMatchObject(timedOut);
  expect(bare.git("rev-parse", "refs/heads/topic", "refs/heads/shared")).toBe(`${topic}\n${ours}`);
});

test("over SSH, a review and a force push work, and a lost connection during the latter is no failure", async () => {
  const { repo, bare, other, theirs, ours } = diverged();
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const broken = newPath("broken");
  fakeSsh(`[ -e ${broken} ] && case "$command" in *"'push'"*) sh -c "$command"; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  expect(await review(worker, "shared", ours)).toMatchObject({ value: { commit: theirs, lost: { total: 2 } } });
  const later = commitOn(other, "shared", theirs, "later");
  other.git("push", "--quiet", "origin", "refs/heads/shared");
  expect(await force(worker, "shared", ours, theirs)).toMatchObject(failure("lease_stale"));
  writeFileSync(broken, "");
  const lost = await force(worker, "shared", ours, later);
  expect(lost).toMatchObject({ error: { code: "host_unreachable", unsettled: true } });
  expect(bare.git("rev-parse", "refs/heads/shared")).toBe(ours);
});

test("a remote with several fetch URLs gets the push at each of them", async () => {
  const { repo, bare, topic } = workspace();
  const second = cloneRepo(bare, "--bare");
  repo.git("remote", "set-url", "--add", "origin", `file://${second.path}`);
  expect(await push(await mount(repo), "branch", "topic", topic)).toEqual(pushed);
  expect([bare, second].map((each) => each.git("rev-parse", "refs/heads/topic"))).toEqual([topic, topic]);
});
