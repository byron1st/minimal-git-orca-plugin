import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginRequestInput } from "orca";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import { beforeEach, expect, test, vi } from "vitest";
import { fakeOrca, fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath, openTestRepo, type TestRepo } from "../../test/gitRepo";
import type { RepoSettings, SettingKey } from "../protocol";
import * as main from "./main";

// The settings screen, with real repositories and a global config file of their own.

const here = { workspaceId: "w0" };
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const GLOBAL =
  '[user]\n\tname = Global Ada\n\temail = ada@global.example\n[gpg]\n\tformat = ssh\n[remote "far"]\n\tfetch = x\n';

let globalFile: string;
beforeEach(() => {
  globalFile = newPath("gitconfig");
  writeFileSync(globalFile, GLOBAL);
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalFile);
});

type Row = { id: string; path: string; hostId: string | null };

async function mountRows(rows: Row[], calls: unknown[] = [], options: { truncated?: boolean; refuse?: string } = {}) {
  const { truncated = false, refuse } = options;
  const workspaces = rows.map((row) => ({ kind: "worktree", name: "workspace", branch: null, ...row }));
  const call = (method: string) => (params: unknown) => {
    calls.push([method, params]);
    if (method === refuse) throw new Error("Refused, see https://ada:s3cret@orca.example/x");
  };
  const results = {
    "workspace.list": { workspaces, truncated },
    "workspace.open": call("workspace.open"),
    "editor.open": call("editor.open"),
  };
  return mountWorker(main, { host: mockHost({ results }) });
}

const mount = (repo: TestRepo, hostId = "local") => mountRows([{ id: "w0", path: repo.path, hostId }]);

async function readSettings(worker: TestWorker): Promise<RepoSettings> {
  const result = await worker.request("settings.read", here);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

const write = (worker: TestWorker, key: SettingKey, seen: (string | null)[], value: string | null) =>
  worker.request("settings.write", { ...here, key, seen, value });

const seenOf = async (worker: TestWorker, name: string) => {
  const remote = (await readSettings(worker)).remotes.find((each) => each.name === name);
  if (!remote) throw new Error(`no remote ${name}`);
  return { name, urls: remote.urls, pushUrls: remote.pushUrls };
};

const changed = { ok: true, value: { kind: "changed" } };
const moved = { ok: true, value: { kind: "moved" } };
const failure = (code: string, message = "") => ({
  ok: false,
  error: { code, message: expect.stringContaining(message) },
});

/** Runs `script` before Git, which knows the name of the command as `$3`. */
const beforeGit = (script: string) => fakeProgram("git", `${script}\nexec ${realGit} "$@"`);

/** A clone with `origin` and the remote branches `main`, `topic` and `a=b.c`. */
function workspace() {
  const seed = initRepo();
  seed.commit("first");
  for (const name of ["topic", "a=b.c"]) seed.git("branch", name);
  const bare = cloneRepo(seed, "--bare");
  const repo = cloneRepo(bare);
  return { repo, bare, url: `file://${bare.path}` };
}

const ownConfig = (repo: TestRepo) => readFileSync(join(repo.path, ".git/config"), "utf8");

test("rejects invalid input for settings", async () => {
  const worker = await mountWorker(main);
  const seen = { name: "origin", urls: [], pushUrls: [] };
  const wrong: [Parameters<TestWorker["request"]>[0], object][] = [
    ["settings.read", { workspaceId: "" }],
    ["settings.write", { key: "core.sshCommand", seen: [], value: "x" }],
    ["settings.write", { key: "USER.NAME", seen: [], value: "x" }],
    ["settings.write", { key: "user.name", seen: [1], value: "x" }],
    ["settings.write", { key: "user.name", seen: "x", value: "x" }],
    ["settings.write", { key: "user.name", seen: [] }],
    ...["", " ", "a\nb", "a\0b", 1].map((value): [Parameters<TestWorker["request"]>[0], object] => [
      "settings.write",
      { key: "user.name", seen: [], value },
    ]),
    ["settings.write", { key: "commit.gpgsign", seen: [], value: "yes" }],
    ["settings.write", { key: "gpg.format", seen: [], value: "pgp" }],
    ["remote.add", { name: "", url: "/x" }],
    ["remote.add", { name: "x", url: "--upload-pack=x" }],
    ["remote.add", { name: "x", url: "/x\ny" }],
    ["remote.edit", { seen, name: "x" }],
    ["remote.edit", { seen: { name: "origin" }, name: "x", url: null }],
    ["remote.edit", { seen, name: "x", url: "https://***@git.example/x" }],
    ["remote.add", { name: "x", url: "https:/***@git.example/x" }],
    ["remote.add", { name: "x", url: "ada:a b@git.example/x" }],
    ["remote.remove", { name: "origin" }],
    ["branch.follow", { name: "main", seen: null }],
    ["branch.follow", { name: "main", seen: null, upstream: { remote: "origin" } }],
    ["config.open", { workspaceId: "" }],
  ];
  for (const [name, input] of wrong) {
    const request = worker.request(name, { ...here, ...input } as never);
    await expect(request, JSON.stringify([name, input])).rejects.toMatchObject({ code: "invalid_params" });
  }
});

test("says which value counts, where it comes from and whether it can change here", async () => {
  const repo = initRepo();
  const included = join(repo.path, "team.inc");
  writeFileSync(included, "[commit]\n\tgpgsign = yes\n");
  repo.git("config", "--local", "user.name", "Own Ada");
  repo.git("config", "--local", "include.path", included);
  const worker = await mount(repo);
  const { settings } = await readSettings(worker);
  const fromGlobal = { origin: { scope: "global", file: globalFile }, own: [], isReadOnly: false, isInvalid: false };
  expect(settings).toEqual({
    "user.name": {
      value: "Own Ada",
      origin: { scope: "repository" },
      own: ["Own Ada"],
      isReadOnly: false,
      isInvalid: false,
    },
    "user.email": { ...fromGlobal, value: "ada@global.example" },
    "gpg.format": { ...fromGlobal, value: "ssh" },
    "commit.gpgsign": {
      value: "true",
      origin: { scope: "include", file: included },
      own: [],
      isReadOnly: true,
      isInvalid: false,
    },
    "user.signingkey": { value: null, origin: null, own: [], isReadOnly: false, isInvalid: false },
  });
  expect(await write(worker, "commit.gpgsign", [], "false")).toEqual(moved);
});

test("values of the system, of one worktree and of the environment have their origin", async () => {
  const { repo } = workspace();
  const system = newPath("system");
  writeFileSync(system, "[user]\n\tsigningkey = ~/key.pub\n");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
  vi.stubEnv("GIT_CONFIG_SYSTEM", system);
  repo.git("config", "extensions.worktreeConfig", "true");
  repo.git("config", "user.email", "own@example.com");
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", path);
  const linked = openTestRepo(path);
  linked.git("config", "--worktree", "user.email", "linked@example.com");
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "commit.gpgsign");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "off");

  const worker = await mount(linked);
  const { settings } = await readSettings(worker);
  expect(settings["user.signingkey"]).toMatchObject({ origin: { scope: "system", file: system }, isReadOnly: false });
  expect(settings["user.email"]).toMatchObject({
    value: "linked@example.com",
    origin: { scope: "worktree", file: expect.stringMatching(/config\.worktree$/) },
    own: ["own@example.com"],
    isReadOnly: true,
  });
  expect(settings["commit.gpgsign"]).toMatchObject({ value: "false", origin: { scope: "command" }, isReadOnly: true });
  expect(await write(worker, "user.email", ["own@example.com"], "x@example.com")).toEqual(moved);
  // In a linked worktree, the settings of the repository are still the shared ones.
  expect(await write(worker, "user.name", [], "Shared")).toEqual(changed);
  expect(repo.git("config", "--file", ".git/config", "user.name")).toBe("Shared");
  const { settings: ofMain } = await readSettings(await mount(repo));
  expect(ofMain["user.email"]).toMatchObject({ value: "own@example.com", isReadOnly: false });
});

test("reads several values, line breaks, keys without a value and booleans as Git does", async () => {
  const repo = initRepo();
  repo.git("config", "--add", "user.name", "one");
  repo.git("config", "--add", "user.name", "two\nlines = x");
  writeFileSync(join(repo.path, ".git/config"), `${ownConfig(repo)}[user]\n\tsigningkey\n`);
  const worker = await mount(repo);
  const { settings } = await readSettings(worker);
  expect(settings["user.name"]).toMatchObject({ value: "two\nlines = x", own: ["one", "two\nlines = x"] });
  expect(settings["user.signingkey"]).toMatchObject({
    value: null,
    own: [null],
    origin: { scope: "repository" },
    isInvalid: true,
  });
  expect(await write(worker, "user.signingkey", [null], null)).toEqual(changed);
  for (const [text, value] of [
    ["yes", "true"],
    ["On", "true"],
    ["1", "true"],
    ["-1", "true"],
    ["0x0", "false"],
    ["", "false"],
    ["no", "false"],
  ]) {
    repo.git("config", "commit.gpgsign", text);
    expect(repo.git("config", "--type=bool", "commit.gpgsign")).toBe(value);
    expect((await readSettings(worker)).settings["commit.gpgsign"], text).toMatchObject({ value, isInvalid: false });
  }
  repo.git("config", "commit.gpgsign", "maybe");
  expect((await readSettings(worker)).settings["commit.gpgsign"]).toMatchObject({ value: "maybe", isInvalid: true });
});

test("replaces all own values, removes them, and never touches the global file", async () => {
  const repo = initRepo();
  repo.git("config", "--add", "user.name", "one");
  repo.git("config", "--add", "user.name", "two");
  const worker = await mount(repo);
  expect(await write(worker, "user.name", ["one", "two"], "-Grace 'H' é")).toEqual(changed);
  expect(repo.git("config", "--local", "--get-all", "user.name")).toBe("-Grace 'H' é");
  expect(await write(worker, "commit.gpgsign", [], "true")).toEqual(changed);
  expect(await write(worker, "gpg.format", [], "openpgp")).toEqual(changed);
  expect(await write(worker, "user.name", ["-Grace 'H' é"], null)).toEqual(changed);
  const { settings } = await readSettings(worker);
  expect(settings["user.name"]).toMatchObject({ value: "Global Ada", origin: { scope: "global" }, own: [] });
  expect(settings["gpg.format"]).toMatchObject({ value: "openpgp", origin: { scope: "repository" } });
  expect(await worker.request("remote.add", { ...here, name: "fork", url: "/srv/fork.git" })).toEqual({
    ok: true,
    value: {},
  });
  expect(await worker.request("remote.remove", { ...here, seen: await seenOf(worker, "fork") })).toEqual(changed);
  expect(readFileSync(globalFile, "utf8")).toBe(GLOBAL);
});

test("does not overwrite a value that changed since the user saw it", async () => {
  const repo = initRepo();
  const worker = await mount(repo);
  repo.git("config", "user.name", "Editor");
  const before = ownConfig(repo);
  expect(await write(worker, "user.name", [], "Mine")).toEqual(moved);
  expect(await write(worker, "user.name", ["Other"], null)).toEqual(moved);
  expect(ownConfig(repo)).toBe(before);
});

test("a locked config file is reported and stays as it is", async () => {
  const repo = initRepo();
  const lock = join(repo.path, ".git/config.lock");
  writeFileSync(lock, "");
  const worker = await mount(repo);
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject(failure("repo_locked"));
  expect(readFileSync(lock, "utf8")).toBe("");
});

test("adds, renames, changes and removes a remote", async () => {
  const { repo, url } = workspace();
  const worker = await mount(repo);
  const names = ["team/One.x", "a=b", "Up"];
  for (const name of names) {
    expect(await worker.request("remote.add", { ...here, name, url })).toEqual({ ok: true, value: {} });
  }
  expect(repo.git("config", "remote.a=b.fetch")).toBe("+refs/heads/*:refs/remotes/a=b/*");
  expect((await readSettings(worker)).remotes.map(({ name }) => name)).toEqual(["origin", ...names]);

  const edit = async (name: string, newName: string, newUrl: string | null) =>
    worker.request("remote.edit", { ...here, seen: await seenOf(worker, name), name: newName, url: newUrl });
  expect(await edit("origin", "a=b", null)).toMatchObject(failure("ref_exists"));
  expect(await edit("origin", "main.server", null)).toEqual(changed);
  expect(repo.git("config", "branch.main.remote")).toBe("main.server");
  expect(repo.git("for-each-ref", "refs/remotes/main.server/topic")).not.toBe("");
  expect(await edit("Up", "Down", "ssh://git.example/x y")).toEqual(changed);
  expect(repo.git("config", "remote.Down.url")).toBe("ssh://git.example/x y");

  const seen = await seenOf(worker, "main.server");
  expect(await worker.request("remote.remove", { ...here, seen })).toEqual(changed);
  expect(repo.git("for-each-ref", "refs/remotes")).toBe("");
  expect(repo.git("branch", "--list", "main")).toContain("main");
  const state = await worker.request("repo.state", here);
  expect(state).toMatchObject({ ok: true, value: { remotes: ["team/One.x", "a=b", "Down"] } });
  expect(await worker.request("remote.remove", { ...here, seen })).toEqual(moved);
});

test("refuses names for a remote that Git refuses or that mix up two remotes", async () => {
  const { repo, url } = workspace();
  repo.git("remote", "add", "team", url);
  const worker = await mount(repo);
  const before = ownConfig(repo);
  const add = (name: string) => worker.request("remote.add", { ...here, name, url });
  for (const name of ["-x", "a b", "a..b", "a.lock", "/a", "a/", "a~", "@{", "a\nb"]) {
    expect(await add(name), name).toMatchObject(failure("invalid_name"));
  }
  for (const name of ["origin", "team/x"]) expect(await add(name), name).toMatchObject(failure("ref_exists"));
  const rename = async (name: string) =>
    worker.request("remote.edit", { ...here, seen: await seenOf(worker, "team"), name, url: null });
  expect(await rename("team/x")).toMatchObject(failure("ref_exists", "mix up the branches of team and team/x"));
  repo.git("update-ref", "refs/remotes/old/main", "HEAD");
  expect(await rename("old")).toMatchObject(failure("ref_exists", "already are remote branches"));
  // `git svn` makes such refs. Git would find out after it has renamed a part.
  repo.git("update-ref", "refs/remotes/trunk", "HEAD");
  expect(await rename("trunk/x")).toMatchObject(failure("ref_exists", "remote branch named trunk"));
  for (const name of ["trunk", "trunk/x/y"]) {
    expect(await add(name), name).toMatchObject(failure("ref_exists", "remote branch named trunk"));
  }
  expect(ownConfig(repo)).toBe(before);
});

test("does not change a remote that is no longer what the user saw", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  repo.git("config", "remote.origin.url", "https://git.example/other");
  expect(await worker.request("remote.edit", { ...here, seen, name: "x", url: "/mine" })).toEqual(moved);
  expect(await worker.request("remote.remove", { ...here, seen })).toEqual(moved);
  expect(repo.git("config", "remote.origin.url")).toBe("https://git.example/other");
});

test("a remote with several URLs keeps them, and one from another file is read-only", async () => {
  const { repo, url } = workspace();
  repo.git("remote", "set-url", "--add", "origin", "/second");
  writeFileSync(globalFile, `${GLOBAL}[remote "shared"]\n\turl = /shared\n`);
  const worker = await mount(repo);
  const { remotes } = await readSettings(worker);
  expect(remotes).toEqual([
    {
      name: "shared",
      urls: ["/shared"],
      pushUrls: [],
      isMasked: false,
      canChangeUrl: false,
      origin: { scope: "global", file: globalFile },
    },
    { name: "origin", urls: [url, "/second"], pushUrls: [], isMasked: false, canChangeUrl: false, origin: null },
  ]);
  const seen = await seenOf(worker, "origin");
  expect(await worker.request("remote.edit", { ...here, seen, name: "origin", url: "/x" })).toEqual(moved);
  expect(await worker.request("remote.edit", { ...here, seen, name: "up", url: null })).toEqual(changed);
  expect(repo.git("config", "--get-all", "remote.up.url")).toBe(`${url}\n/second`);
  const shared = await seenOf(worker, "shared");
  expect(await worker.request("remote.remove", { ...here, seen: shared })).toEqual(moved);
});

test("no answer and no log has the user info of a URL", async () => {
  const { repo } = workspace();
  const secrets = [
    "https://ada:s3cret@git.example/a",
    "https://s3cret@git.example/b",
    "ssh://s3cret@git.example/c",
    "https://ada:s3cret/with@sign@git.example/d",
    "ada:s3cret@git.example/e",
  ];
  const worker = await mount(repo);
  const answers: unknown[] = [];
  for (const [index, url] of secrets.entries()) {
    answers.push(await worker.request("remote.add", { ...here, name: `r${index}`, url }));
  }
  repo.git("config", "remote.r0.pushurl", secrets[0]);
  repo.git("config", "url.https://s3cret@git.example/.insteadOf", "short:");
  repo.git("remote", "add", "short", "short:x");
  repo.git("remote", "add", "plain", "git@git.example:team/x.git");
  const { remotes } = await readSettings(worker);
  answers.push(remotes);
  const urlsOf = (name: string) => remotes.find((remote) => remote.name === name);
  expect(urlsOf("r0")).toMatchObject({
    urls: ["https://***@git.example/a"],
    pushUrls: ["https://***@git.example/a"],
    isMasked: true,
    canChangeUrl: true,
  });
  expect(urlsOf("plain")).toMatchObject({ urls: ["git@git.example:team/x.git"], isMasked: false });

  // The mask hides which of two passwords it is, so a changed one is still what the user saw.
  const seen = await seenOf(worker, "r1");
  answers.push(await worker.request("remote.edit", { ...here, seen, name: "r1", url: secrets[0] }));
  expect(repo.git("config", "remote.r1.url")).toBe(secrets[0]);
  // Git prints the URL that it could not write.
  writeFileSync(join(repo.path, ".git/config.lock"), "");
  for (const [index, url] of secrets.entries()) {
    answers.push(await worker.request("remote.add", { ...here, name: `n${index}`, url }));
    const input = { ...here, seen: await seenOf(worker, "r2"), name: "r2", url };
    answers.push(await worker.request("remote.edit", input));
  }
  expect(answers.slice(-10).every((answer) => (answer as { ok: boolean }).ok)).toBe(false);
  expect(JSON.stringify(answers)).not.toContain("s3cret");
  expect(JSON.stringify(worker.logs)).not.toContain("s3cret");
  expect(worker.logs).not.toEqual([]);
});

test("says what is left when Git does only a part", async () => {
  const { repo } = workspace();
  // Git renames in the settings first and cannot move this one then.
  writeFileSync(join(repo.path, ".git/packed-refs.lock"), "");
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  const result = await worker.request("remote.remove", { ...here, seen });
  expect(result).toMatchObject(failure("repo_locked"));
  const own = repo.git("config", "--local", "--list");
  // Whatever Git had done until then, the answer says so.
  expect(JSON.stringify(result).includes("done a part")).toBe(!own.includes("branch.main.remote=origin"));
});

test("a warning of Git comes with the result", async () => {
  const { repo } = workspace();
  repo.git("config", "remote.origin.fetch", "+refs/heads/*:refs/other/*");
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  expect(await worker.request("remote.edit", { ...here, seen, name: "up", url: null })).toMatchObject({
    ok: true,
    value: {
      kind: "changed",
      warning: {
        message: expect.stringMatching(/also printed a message\. 3 remote branches are still here under origin\//),
        detail: expect.stringMatching(/^warning: Not updating.*origin\/main/s),
      },
    },
  });
  expect(worker.logs.join()).toMatch(/remote\.edit, warning: .*Not updating/);
});

test("a new name counts although the new URL could not be written", async () => {
  const { repo, url } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  beforeGit(`[ "$3 $5" = "config --replace-all" ] && { echo "fatal: https://ada:s3cret@x/y broke" >&2; exit 128; }`);
  const input = { ...here, seen, name: "up", url: "https://ada:s3cret@x/y" };
  const result = await worker.request("remote.edit", input);
  expect(result).toMatchObject({
    ok: true,
    value: { kind: "changed", warning: { message: expect.stringContaining("still the old one") } },
  });
  expect(JSON.stringify([result, worker.logs])).not.toContain("s3cret");
  expect(repo.git("config", "remote.up.url")).toBe(url);
});

test.each([
  ["before", "", { ok: false, error: { unsettled: true } }],
  ["after", `${realGit} "$@"`, changed],
])("a write that was cut off %s its change is only known when the settings show it", async (_when, first, expected) => {
  const repo = initRepo();
  const worker = await mount(repo);
  beforeGit(`[ "$3 $5" = "config --replace-all" ] && { ${first || ":"}; kill -TERM $$; }`);
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject(expected);
});

test("sets and removes the upstream of a branch", async () => {
  const { repo } = workspace();
  repo.git("branch", "--no-track", "x=y.z");
  const worker = await mount(repo);
  const follow = (input: Omit<PluginRequestInput<"branch.follow">, "workspaceId">) =>
    worker.request("branch.follow", { ...here, ...input });
  const upstream = { remote: "origin", branch: "a=b.c" };
  expect(await follow({ name: "x=y.z", seen: null, upstream })).toEqual(changed);
  const branchOf = async () => {
    const state = await worker.request("repo.state", here);
    return state.ok && state.value.branches.find(({ name }) => name === "x=y.z")?.upstream;
  };
  expect(await branchOf()).toMatchObject({ ...upstream, gone: false });
  expect((await readSettings(worker)).branches).toEqual([
    { name: "main", upstream: { remote: "origin", branch: "main" }, isGone: false, isReadOnly: false },
    { name: "x=y.z", upstream, isGone: false, isReadOnly: false },
  ]);
  expect(await follow({ name: "x=y.z", seen: null, upstream: null })).toEqual(moved);
  const gone = { remote: "origin", branch: "nowhere" };
  expect(await follow({ name: "x=y.z", seen: upstream, upstream: gone })).toMatchObject(failure("git_failed"));
  expect(await follow({ name: "x=y.z", seen: upstream, upstream: null })).toEqual(changed);
  expect(await branchOf()).toBeUndefined();
  expect(await follow({ name: "none", seen: null, upstream })).toEqual(moved);
});

test("shows an upstream that is gone, local, or set twice", async () => {
  const { repo } = workspace();
  repo.git("branch", "--quiet", "--track", "lost", "origin/topic");
  repo.git("update-ref", "-d", "refs/remotes/origin/topic");
  repo.git("branch", "--quiet", "--track", "local", "main");
  repo.git("branch", "--quiet", "--track", "twice", "origin/main");
  repo.git("config", "--add", "branch.twice.merge", "refs/heads/other");
  repo.git("branch", "--no-track", "orphan");
  repo.git("config", "branch.orphan.remote", "removed");
  repo.git("config", "branch.orphan.merge", "refs/heads/x");
  const worker = await mount(repo);
  const { branches } = await readSettings(worker);
  expect(branches.map((each) => [each.name, each.upstream?.remote, each.isGone, each.isReadOnly])).toEqual([
    ["local", ".", false, false],
    ["lost", "origin", true, false],
    ["main", "origin", false, false],
    ["orphan", "removed", true, false],
    ["twice", "origin", false, true],
  ]);
  for (const name of ["local", "lost", "orphan"]) {
    const seen = branches.find((each) => each.name === name)?.upstream ?? null;
    const request = worker.request("branch.follow", { ...here, name, seen, upstream: null });
    expect(await request, name).toEqual(changed);
  }
});

test("a repository without commits has settings, also over SSH", async () => {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  const repo = initRepo();
  const worker = await mount(repo, "ssh:t1");
  expect(await write(worker, "user.name", [], "It's $HOME")).toEqual(changed);
  expect(await worker.request("remote.add", { ...here, name: "origin", url: "/srv/it's" })).toEqual({
    ok: true,
    value: {},
  });
  repo.git("config", "user.email", "editor@example.com");
  const { settings, remotes, branches } = await readSettings(worker);
  expect(settings["user.name"].value).toBe("It's $HOME");
  expect(settings["user.email"].value).toBe("editor@example.com");
  expect(remotes[0].urls).toEqual(["/srv/it's"]);
  expect(branches).toEqual([]);
  // The connection is fine, so the lock is the one of Git.
  writeFileSync(join(repo.path, ".git/config.lock"), "");
  expect(await write(worker, "user.name", ["It's $HOME"], null)).toMatchObject(failure("repo_locked"));
  expect(readFileSync(globalFile, "utf8")).toBe(GLOBAL);
});

test("a new remote is a change for the check", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const state = await worker.request("repo.state", here);
  if (!state.ok) throw new Error(state.error.message);
  const check = () => worker.request("repo.check", { ...here, fingerprint: state.value.fingerprint });
  expect(await check()).toEqual({ ok: true, value: { changed: false } });
  repo.git("remote", "add", "fork", "/x");
  expect(await check()).toEqual({ ok: true, value: { changed: true } });
});

test("opens the config file in the workspace of the main worktree", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", path);
  const [mainRow, linkedRow] = [
    { id: "m", path: `${repo.path}/`, hostId: "local" },
    { id: "l", path, hostId: null },
  ];
  const open = async (id: string, rows: Row[], options = {}) => {
    const calls: unknown[] = [];
    const worker = await mountRows(rows, calls, options);
    return { result: await worker.request("config.open", { workspaceId: id }), calls, logs: worker.logs };
  };
  const editor = ["editor.open", { workspaceId: "m", path: ".git/config" }];
  const opened = { ok: true, value: { kind: "opened" } };
  const twin = { ...mainRow, id: "twin" };
  expect(await open("m", [twin, mainRow, linkedRow])).toMatchObject({ result: opened, calls: [editor] });
  expect(await open("l", [mainRow, linkedRow])).toMatchObject({
    result: opened,
    calls: [["workspace.open", { workspaceId: "m" }], editor],
  });
  const file = join(repo.path, ".git/config");
  const elsewhere = { ...mainRow, hostId: "ssh:t9" };
  expect(await open("l", [linkedRow, elsewhere])).toMatchObject({
    result: { ok: true, value: { kind: "notListed", path: file } },
    calls: [],
  });
  expect(await open("l", [linkedRow], { truncated: true })).toMatchObject({
    result: { value: { kind: "listTruncated", path: file } },
  });
  const refused = await open("m", [mainRow], { refuse: "editor.open" });
  expect(refused.result).toMatchObject({ ok: true, value: { kind: "refused", path: file } });
  expect(JSON.stringify(refused)).not.toContain("s3cret");
});

test("a config file outside of every worktree only has a path", async () => {
  const lib = initRepo();
  lib.commit("lib");
  const { repo } = workspace();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.path, "lib");
  const gitDir = newPath("elsewhere");
  const separate = newPath("separate");
  execFileSync("git", ["init", "--quiet", `--separate-git-dir=${gitDir}`, separate]);
  const cases = [
    [join(repo.path, "lib"), join(repo.path, ".git/modules/lib/config")],
    [separate, join(gitDir, "config")],
  ];
  for (const [path, file] of cases) {
    const calls: unknown[] = [];
    const worker = await mountRows([{ id: "w0", path, hostId: "local" }], calls);
    expect(await worker.request("config.open", here)).toEqual({ ok: true, value: { kind: "outside", path: file } });
    expect(calls).toEqual([]);
  }
});

const addRemote = (worker: TestWorker, name: string, url: string) =>
  worker.request("remote.add", { ...here, name, url });
const editRemote = async (worker: TestWorker, name: string, change: { name?: string; url?: string }) =>
  worker.request("remote.edit", { ...here, seen: await seenOf(worker, name), name, url: null, ...change });
const removeRemote = async (worker: TestWorker, name: string) =>
  worker.request("remote.remove", { ...here, seen: await seenOf(worker, name) });

test("the order in the file decides between an own value and an included one, however the key is written", async () => {
  const repo = initRepo();
  const included = join(repo.path, "team.inc");
  writeFileSync(included, "[user]\n\tname = Team\n\temail = team@example.com\n");
  const own = `[USER]\n\tEMAIL = above@example.com\n[include]\n\tpath = ../team.inc\n[User]\n\tNAME = " Ada # x "\n`;
  writeFileSync(join(repo.path, ".git/config"), ownConfig(repo) + own);
  const worker = await mount(repo);
  const { settings } = await readSettings(worker);
  expect(settings["user.name"]).toMatchObject({
    value: " Ada # x ",
    origin: { scope: "repository" },
    isReadOnly: false,
  });
  expect(settings["user.email"]).toMatchObject({
    value: "team@example.com",
    origin: { scope: "include" },
    own: ["above@example.com"],
    isReadOnly: true,
  });
  // Without the own value, the one that is included counts.
  expect(await write(worker, "user.name", [" Ada # x "], null)).toEqual(changed);
  const after = (await readSettings(worker)).settings["user.name"];
  expect(after).toMatchObject({ value: "Team", origin: { scope: "include" }, own: [], isReadOnly: true });
  expect(readFileSync(included, "utf8")).toContain("name = Team");
});

test("an empty value of the repository is not the same as none", async () => {
  const repo = initRepo();
  repo.git("config", "user.name", "");
  const worker = await mount(repo);
  const { settings } = await readSettings(worker);
  expect(settings["user.name"]).toMatchObject({ value: "", origin: { scope: "repository" }, own: [""] });
  expect(await write(worker, "user.name", [], null)).toEqual(moved);
  expect(await write(worker, "user.name", [""], null)).toEqual(changed);
  expect((await readSettings(worker)).settings["user.name"].value).toBe("Global Ada");
});

test("removing a value that is already gone, or saving the same one, writes nothing", async () => {
  const repo = initRepo();
  repo.git("config", "user.name", "Ada");
  const worker = await mount(repo);
  // Any write would fail.
  writeFileSync(join(repo.path, ".git/config.lock"), "");
  expect(await write(worker, "user.name", ["Ada"], "Ada")).toEqual(changed);
  expect(await write(worker, "user.email", [], null)).toEqual(changed);
  expect(await write(worker, "user.name", ["Ada"], "Grace")).toMatchObject(failure("repo_locked"));
});

test("two changes of one value at once: the second one is told that it has moved", async () => {
  const repo = initRepo();
  const worker = await mount(repo);
  const results = await Promise.all([write(worker, "user.name", [], "One"), write(worker, "user.name", [], "Two")]);
  expect(results).toEqual(expect.arrayContaining([changed, moved]));
  const winner = results[0].ok && results[0].value.kind === "changed" ? "One" : "Two";
  expect(repo.git("config", "--local", "--get-all", "user.name")).toBe(winner);
});

test("a config file that Git cannot read is an error, and it stays as it is", async () => {
  const repo = initRepo();
  const worker = await mount(repo);
  await readSettings(worker);
  const broken = `${ownConfig(repo)}[user\n`;
  writeFileSync(join(repo.path, ".git/config"), broken);
  expect(await worker.request("settings.read", here)).toMatchObject({ ok: false });
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject({ ok: false });
  expect(ownConfig(repo)).toBe(broken);
});

test("no remote or upstream request touches the global file, also when that has the same names", async () => {
  const { repo, url } = workspace();
  const shared = `${GLOBAL}[remote "origin"]\n\tprune = true\n[branch "main"]\n\trebase = true\n`;
  writeFileSync(globalFile, shared);
  const worker = await mount(repo);
  const upstream = { remote: "origin", branch: "main" };
  const follow = (seen: typeof upstream | null, next: typeof upstream | null) =>
    worker.request("branch.follow", { ...here, name: "main", seen, upstream: next });
  expect(await follow(upstream, null)).toMatchObject(changed);
  expect(await follow(null, upstream)).toMatchObject(changed);
  // The global file knows this name, but no URL for it.
  expect(await addRemote(worker, "far", url)).toMatchObject({ ok: true });
  expect(await editRemote(worker, "far", { name: "near", url: "/srv/near" })).toMatchObject(changed);
  expect(await removeRemote(worker, "near")).toMatchObject(changed);
  expect(await editRemote(worker, "origin", { name: "up" })).toMatchObject(changed);
  expect(await removeRemote(worker, "up")).toMatchObject(changed);
  expect(readFileSync(globalFile, "utf8")).toBe(shared);
});

test("a remote change leaves the push URL and the refspecs alone", async () => {
  const { repo } = workspace();
  repo.git("config", "remote.origin.pushurl", "ssh://ada@push.example/x");
  repo.git("config", "--add", "remote.origin.fetch", "+refs/notes/*:refs/notes/*");
  const worker = await mount(repo);
  expect((await readSettings(worker)).remotes[0]).toMatchObject({
    pushUrls: ["ssh://***@push.example/x"],
    isMasked: false,
    canChangeUrl: true,
  });
  expect(await editRemote(worker, "origin", { url: "/srv/new" })).toEqual(changed);
  expect(repo.git("config", "remote.origin.pushurl")).toBe("ssh://ada@push.example/x");
  expect(repo.git("config", "--get-all", "remote.origin.fetch").split("\n")).toHaveLength(2);
  expect(repo.git("config", "remote.origin.url")).toBe("/srv/new");
});

test("a push URL that changed since the user saw it stops a removal", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  repo.git("config", "remote.origin.pushurl", "/elsewhere");
  expect(await worker.request("remote.remove", { ...here, seen })).toEqual(moved);
  expect(ownConfig(repo)).toContain('[remote "origin"]');
});

test("removing a remote keeps the branches of one whose name is inside", async () => {
  const { repo, url } = workspace();
  for (const name of ["team", "team/x"]) {
    repo.git("config", `remote.${name}.url`, url);
    repo.git("config", `remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`);
    repo.git("update-ref", `refs/remotes/${name}/main`, "HEAD");
  }
  const worker = await mount(repo);
  expect(await editRemote(worker, "team", { name: "crew" })).toMatchObject(failure("ref_exists", "team/x"));
  expect(await removeRemote(worker, "team")).toMatchObject(changed);
  expect(repo.git("for-each-ref", "--format=%(refname)", "refs/remotes/team")).toBe("refs/remotes/team/x/main");
  expect(repo.git("config", "remote.team/x.url")).toBe(url);
});

test("the URL of a branch without a named remote is masked too", async () => {
  const { repo } = workspace();
  const url = "https://ada:s3cret@git.example/a";
  repo.git("config", "branch.main.remote", url);
  const worker = await mount(repo);
  const answers = [await readSettings(worker), await worker.request("repo.state", here)];
  expect(JSON.stringify([answers, worker.logs])).not.toContain("s3cret");
});

test("a warning of Git about a new URL has no user info", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const url = "ada:s3cret@git.example/x";
  beforeGit(`[ "$3 $4" = "remote add" ] && { echo "warning: odd URL $7" >&2; }`);
  const result = await addRemote(worker, "fork", url);
  expect(result).toMatchObject({ ok: true, value: { warning: { detail: expect.stringContaining("odd URL") } } });
  expect(JSON.stringify([result, worker.logs])).not.toContain("s3cret");
});

const REMOVE = `[ "$3 $4" = "remote remove" ]`;
const RENAME = `[ "$3 $4" = "remote rename" ]`;
const part = `${realGit} -C "$2" config --unset branch.main.remote`;

test.each([
  ["a part", REMOVE, `${part}; echo "error: stopped" >&2; exit 1`, "It had done a part before that."],
  ["nothing", REMOVE, `echo "error: stopped" >&2; exit 1`, "Git could not complete the request."],
  ["a part", RENAME, `${part}; echo "error: stopped" >&2; exit 1`, "It had done a part before that."],
  ["a part", RENAME, `${part}; echo "error: 'a' exists; cannot create 'a/b'" >&2; exit 1`, "It had done a part"],
])("a change of a remote that fails after it did %s says just that (%s)", async (_what, when, script, message) => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  beforeGit(`${when} && { ${script}; }`);
  const result = await (when === REMOVE
    ? worker.request("remote.remove", { ...here, seen })
    : worker.request("remote.edit", { ...here, seen, name: "up", url: null }));
  expect(result).toMatchObject({ ok: false, error: { code: "git_failed", message: expect.stringMatching(message) } });
  expect(JSON.stringify(result).includes("done a part")).toBe(message.includes("done a part"));
  expect(JSON.stringify(result)).not.toContain("unsettled");
});

test("a removal that Git finished although it failed is a success with a warning", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  beforeGit(`${REMOVE} && { ${realGit} "$@"; echo "error: stopped" >&2; exit 1; }`);
  expect(await worker.request("remote.remove", { ...here, seen })).toMatchObject({
    ok: true,
    value: { kind: "changed", warning: { message: expect.stringContaining("did not finish all of it") } },
  });
});

test.each([
  ["removal", REMOVE, changed],
  ["new name", RENAME, { ok: false, error: { unsettled: true } }],
])("a %s of a remote that was cut off at its end", async (_what, when, expected) => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  beforeGit(`${when} && { ${realGit} "$@"; kill -TERM $$; }`);
  const result = await (when === REMOVE
    ? worker.request("remote.remove", { ...here, seen })
    : worker.request("remote.edit", { ...here, seen, name: "up", url: null }));
  expect(result).toMatchObject(expected);
});

test("an added remote or a hidden URL whose command was cut off is never taken for done", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  const url = "https://ada:s3cret@git.example/x";
  beforeGit(
    `case "$3 $4 $5" in "remote add "*|"config --local --replace-all") ${realGit} "$@"; echo "at $url" >&2; kill -TERM $$;; esac`,
  );
  const answers = [
    await addRemote(worker, "fork", url),
    await worker.request("remote.edit", { ...here, seen, name: "origin", url }),
  ];
  for (const answer of answers) expect(answer).toMatchObject({ ok: false, error: { unsettled: true } });
  expect(JSON.stringify([answers, worker.logs])).not.toContain("s3cret");
});

test("a branch that follows something else by now, or that another file sets, keeps its upstream", async () => {
  const { repo } = workspace();
  repo.git("branch", "--no-track", "global");
  writeFileSync(globalFile, `${GLOBAL}[branch "global"]\n\tremote = origin\n\tmerge = refs/heads/main\n`);
  const worker = await mount(repo);
  const { branches } = await readSettings(worker);
  const upstream = { remote: "origin", branch: "main" };
  expect(branches).toEqual([
    { name: "global", upstream, isGone: false, isReadOnly: true },
    { name: "main", upstream, isGone: false, isReadOnly: false },
  ]);
  const follow = (name: string, seen: typeof upstream | null, next: typeof upstream | null) =>
    worker.request("branch.follow", { ...here, name, seen, upstream: next });
  expect(await follow("global", upstream, null)).toEqual(moved);
  repo.git("branch", "--quiet", "--set-upstream-to=origin/topic", "main");
  const before = ownConfig(repo);
  expect(await follow("main", upstream, null)).toEqual(moved);
  expect(await follow("main", upstream, { remote: "origin", branch: "a=b.c" })).toEqual(moved);
  expect(ownConfig(repo)).toBe(before);
});

test("an upstream on a remote with a slash in its name, and names that only look like options", async () => {
  const { repo, bare } = workspace();
  repo.git("remote", "add", "team/One.x", `file://${bare.path}`);
  repo.git("fetch", "--quiet", "team/One.x");
  const worker = await mount(repo);
  const seen = { remote: "origin", branch: "main" };
  const upstream = { remote: "team/One.x", branch: "topic" };
  const follow = (input: Omit<PluginRequestInput<"branch.follow">, "workspaceId">) =>
    worker.request("branch.follow", { ...here, ...input });
  expect(await follow({ name: "main", seen, upstream })).toEqual(changed);
  expect(repo.git("rev-parse", "--symbolic-full-name", "main@{upstream}")).toBe("refs/remotes/team/One.x/topic");
  expect((await readSettings(worker)).branches[0].upstream).toEqual(upstream);
  for (const name of ["--unset-upstream", "a..b", "a b"]) {
    expect(await follow({ name, seen: null, upstream }), name).not.toMatchObject(changed);
  }
  const wrong = { remote: "origin", branch: "../../heads/main" };
  expect(await follow({ name: "main", seen: upstream, upstream: wrong })).toMatchObject(failure("invalid_name"));
  expect((await readSettings(worker)).branches[0].upstream).toEqual(upstream);
});

test("more branches than fit in an answer are cut off, and it says so", async () => {
  const { repo } = workspace();
  const head = repo.git("rev-parse", "HEAD");
  const long = "x".repeat(180);
  const names = Array.from({ length: 5_000 }, (_, index) => `b${String(index).padStart(4, "0")}-${long}`);
  repo.gitWith({ input: names.map((name) => `create refs/heads/${name} ${head}\n`).join("") }, "update-ref", "--stdin");
  const settings = await readSettings(await mount(repo));
  expect(settings.branchesTruncated).toBe(true);
  expect(settings.branches.length).toBeGreaterThan(1_000);
  expect(settings.branches[0].name).toBe(names[0]);
  expect(Buffer.byteLength(JSON.stringify(settings))).toBeLessThan(1024 * 1024);
});

test("remotes and upstreams of a linked worktree are those of the repository", async () => {
  const { repo, url } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "-b", "linked", path);
  const worker = await mount(openTestRepo(path));
  expect(await addRemote(worker, "fork", url)).toMatchObject({ ok: true });
  const upstream = { remote: "origin", branch: "topic" };
  expect(await worker.request("branch.follow", { ...here, name: "linked", seen: null, upstream })).toEqual(changed);
  const ofMain = await readSettings(await mount(repo));
  expect(ofMain).toEqual(await readSettings(worker));
  expect(ofMain.remotes.map(({ name }) => name)).toEqual(["origin", "fork"]);
  expect(ofMain.branches.find(({ name }) => name === "linked")?.upstream).toEqual(upstream);
});

test("the settings of a submodule are its own, not those around it", async () => {
  const lib = initRepo();
  lib.commit("lib");
  const { repo } = workspace();
  repo.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.path, "lib");
  const before = ownConfig(repo);
  const inner = openTestRepo(join(repo.path, "lib"));
  const worker = await mount(inner);
  expect(await write(worker, "user.name", [], "Inner")).toEqual(changed);
  expect(await editRemote(worker, "origin", { name: "lib" })).toEqual(changed);
  expect(inner.git("config", "--local", "user.name")).toBe("Inner");
  expect((await readSettings(worker)).remotes.map(({ name }) => name)).toEqual(["lib"]);
  expect(ownConfig(repo)).toBe(before);
});

test("remotes can be changed before the first commit", async () => {
  const repo = initRepo();
  const worker = await mount(repo);
  expect(await addRemote(worker, "origin", "/srv/a")).toEqual({ ok: true, value: {} });
  repo.git("config", "branch.main.remote", "origin");
  repo.git("config", "branch.main.merge", "refs/heads/main");
  expect(await editRemote(worker, "origin", { name: "up", url: "/srv/b" })).toEqual(changed);
  expect(repo.git("config", "branch.main.remote")).toBe("up");
  expect(await removeRemote(worker, "up")).toEqual(changed);
  expect((await readSettings(worker)).remotes).toEqual([]);
});

test("a write whose SSH connection breaks off is not reported as undone, and names no secret", async () => {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const { repo } = workspace();
  fakeSsh(`case "$command" in *"'remote' 'add'"*|*"remote add"*) /bin/sh -c "$command"; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  const result = await addRemote(worker, "fork", "https://ada:s3cret@git.example/x");
  expect(repo.git("remote").split("\n")).toContain("fork");
  expect(result).toMatchObject({ ok: false, error: { unsettled: true } });
  expect(JSON.stringify([result, worker.logs])).not.toContain("s3cret");
});

test("the config file of a repository on a paired server opens in the workspace there", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", path);
  fakeOrca({
    hosts: [{ id: "ssh:t1", name: "build-01" }],
    environments: [{ id: "e1", name: "studio", orcadDeployment: { sshTargetId: "t1" } }],
    worktrees: { e1: [{ id: "far-main", path: repo.path }] },
  });
  fakeSsh();
  const calls: unknown[] = [];
  const local = { id: "local-main", path: repo.path, hostId: "local" };
  const worker = await mountRows([local, { id: "w0", path, hostId: "ssh:t1" }], calls);
  expect(await worker.request("config.open", here)).toEqual({ ok: true, value: { kind: "opened" } });
  expect(calls).toEqual([
    ["workspace.open", { workspaceId: "far-main" }],
    ["editor.open", { workspaceId: "far-main", path: ".git/config" }],
  ]);
});

test("a bare main worktree has no workspace to open the config file in", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", path);
  repo.git("config", "core.bare", "true");
  const calls: unknown[] = [];
  const rows = [
    { id: "w0", path, hostId: "local" },
    { id: "m", path: repo.path, hostId: "local" },
  ];
  const worker = await mountRows(rows, calls);
  const file = join(repo.path, ".git/config");
  expect(await worker.request("config.open", here)).toMatchObject({ ok: true, value: { path: file } });
  expect(calls).toEqual([]);
});

test("a URL that only the mask for whole URLs finds is hidden in a warning and in a failure", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const url = "ada:s3cret'x@git.example/$&";
  beforeGit(`[ "$3 $4" = "remote add" ] && { echo "warning: odd URL $7" >&2; [ "$6" = bad ] && exit 1; }`);
  const answers = [await addRemote(worker, "fork", url), await addRemote(worker, "bad", url)];
  const detail = "warning: odd URL ***@git.example/$&";
  expect(answers).toMatchObject([
    { ok: true, value: { warning: { detail } } },
    { ok: false, error: { detail } },
  ]);
  expect(JSON.stringify([answers, worker.logs])).not.toContain("s3cret");
});

test("a remote with user info in its name is left out everywhere", async () => {
  const { repo } = workspace();
  const name = "https://ada:s3cret@git.example/x";
  repo.git("config", `remote.${name}.url`, "/x");
  repo.git("config", `remote.${name}.fetch`, "+refs/heads/*:refs/remotes/pr/*");
  repo.git("update-ref", "refs/remotes/pr/main", "HEAD");
  repo.git("config", "branch.main.remote", name);
  const worker = await mount(repo);
  const [settings, state] = [await readSettings(worker), await worker.request("repo.state", here)];
  expect(settings.remotes.map((remote) => remote.name)).toEqual(["origin"]);
  expect(state).toMatchObject({ ok: true, value: { remotes: ["origin"] } });
  expect(JSON.stringify([settings, state, worker.logs])).not.toContain("s3cret");
});

test("a branch named HEAD is read-only, because Git would change the current one", async () => {
  const { repo } = workspace();
  repo.git("update-ref", "refs/heads/HEAD", "HEAD");
  const worker = await mount(repo);
  expect((await readSettings(worker)).branches[0]).toMatchObject({ name: "HEAD", isReadOnly: true });
  const before = ownConfig(repo);
  const upstream = { remote: "origin", branch: "topic" };
  expect(await worker.request("branch.follow", { ...here, name: "HEAD", seen: null, upstream })).toEqual(moved);
  expect(ownConfig(repo)).toBe(before);
});

test("a removal says which remote branches Git left, but not those of a remote inside", async () => {
  const { repo, url } = workspace();
  repo.git("config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  repo.git("update-ref", "-d", "refs/remotes/origin/a=b.c");
  repo.git("config", "remote.origin/in.url", url);
  repo.git("update-ref", "refs/remotes/origin/in/main", "HEAD");
  const worker = await mount(repo);
  expect(await removeRemote(worker, "origin")).toMatchObject({
    ok: true,
    value: {
      kind: "changed",
      warning: {
        message: expect.stringMatching(/^1 remote branch is still here under origin\//),
        detail: "origin/topic",
      },
    },
  });
});

test("a success stays one when nobody can look for what is left", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  const seen = await seenOf(worker, "origin");
  beforeGit(`[ "$3 $5" = "for-each-ref refs/remotes/origin/" ] && { echo "fatal: odd" >&2; exit 128; }`);
  expect(await worker.request("remote.remove", { ...here, seen })).toMatchObject({
    ok: true,
    value: { kind: "changed", warning: { message: expect.stringContaining("Could not check") } },
  });
});

test("words of a startup file are no message of Git", async () => {
  const { repo } = workspace();
  const worker = await mount(repo);
  beforeGit(`case "$3" in config) echo "warning: old shell" >&2;; remote) echo "note: old shell" >&2;; esac`);
  expect(await write(worker, "user.name", [], "Mine")).toEqual(changed);
  expect(await addRemote(worker, "fork", "/x")).toEqual({ ok: true, value: {} });
});

test("a lock that a startup file reports does not hide that the connection broke", async () => {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const { repo } = workspace();
  repo.git("branch", "x");
  fakeSsh(`echo "error: could not lock config file /home/u/.gitconfig: File exists" >&2
case "$command" in *"'branch' '-m'"*) printf %s --minimal-git-output--; exit 255;;
*"'--replace-all'"*) printf %s --minimal-git-output--; echo "client_loop: send disconnect: Broken pipe" >&2; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  const lost = { ok: false, error: { code: "host_unreachable", unsettled: true } };
  expect(await worker.request("branch.rename", { ...here, name: "x", newName: "y" })).toMatchObject(lost);
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject(lost);
  expect(worker.logs.join()).toMatch(/git branch on build-01 exited with 255/);
});

test("a connection that breaks without a word is no lock of the repository", async () => {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const { repo } = workspace();
  fakeSsh(`case "$command" in *"'--replace-all'"*) echo "error: could not lock config file /home/u/.gitconfig: File exists" >&2
printf %s --minimal-git-output--; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject({
    ok: false,
    error: { code: "host_unreachable", unsettled: true },
  });
});

test("the user of a remote is hidden when the connection breaks after its server refused the sign-in", async () => {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  const { repo } = workspace();
  fakeSsh(`case "$command" in *"'fetch'"*) printf %s --minimal-git-output--
echo "s3cret@git.example: Permission denied (publickey)." >&2; exit 255;; esac`);
  const worker = await mount(repo, "ssh:t1");
  const fetched = await worker.request("remote.fetch", { ...here, remote: "origin" });
  expect(fetched).toMatchObject({ ok: false, error: { code: "host_unreachable" } });
  expect(JSON.stringify([fetched, worker.logs])).not.toContain("s3cret");
});

test("the log has how a push ended, and what was cut off although it was done", async () => {
  const { repo, bare } = workspace();
  const worker = await mount(repo);
  bare.git("config", "receive.denyDeletes", "true");
  const objectId = repo.git("rev-parse", "origin/topic");
  const remote = { remote: "origin", name: "topic", objectId };
  const deleted = await worker.request("ref.delete", { ...here, kind: "branch", local: null, remote });
  expect(deleted).toMatchObject(failure("push_rejected_remote"));
  expect(worker.logs.join()).toMatch(/git push exited with 1 after \d+ ms/);
  beforeGit(`[ "$3 $5" = "config --replace-all" ] && { ${realGit} "$@"; kill -TERM $$; }`);
  expect(await write(worker, "user.name", [], "Mine")).toMatchObject(changed);
  expect(worker.logs.join()).toMatch(/settings\.write, warning: .*Nobody saw how Git ended/);
});

test("the user of an SSH URL is hidden when the sign-in fails", async () => {
  const { repo } = workspace();
  repo.git("config", "remote.origin.url", "ssh://s3cret@git.example/x");
  fakeProgram("ssh", `echo "s3cret@git.example: Permission denied (publickey)." >&2; exit 255`);
  const worker = await mount(repo);
  const objectId = repo.git("rev-parse", "HEAD");
  const answers = [
    await worker.request("remote.fetch", { ...here, remote: "origin" }),
    await worker.request("remote.tag", { ...here, remote: "origin", name: "v1" }),
    await worker.request("ref.push", { ...here, kind: "tag", remote: "origin", name: "v1", objectId }),
  ];
  repo.git("tag", "v1");
  answers.push(await worker.request("ref.push", { ...here, kind: "tag", remote: "origin", name: "v1", objectId }));
  for (const index of [0, 1, 3]) {
    const detail = expect.stringContaining("***@git.example: Permission denied");
    expect(answers[index], String(index)).toMatchObject({ ok: false, error: { code: "auth_failed", detail } });
  }
  expect(JSON.stringify([answers, worker.logs])).not.toContain("s3cret");
});

test("a failure on the way to the config file still tells where that is", async () => {
  const { repo } = workspace();
  const path = newPath("linked");
  repo.git("worktree", "add", "--quiet", "--detach", path);
  const worker = await mountRows([{ id: "w0", path, hostId: "local" }]);
  beforeGit(`[ "$2" = "${repo.path}" ] && { echo "fatal: odd" >&2; exit 128; }`);
  const file = join(repo.path, ".git/config");
  expect(await worker.request("config.open", here)).toEqual({
    ok: true,
    value: { kind: "refused", path: file, detail: "Git could not complete the request.\nfatal: odd" },
  });
  expect(worker.logs).toHaveLength(1);
});
