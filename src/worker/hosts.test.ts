import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from "orca";
import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import type { OrcaWorkerApi } from "orca/worker";
import { expect, test, vi } from "vitest";
import { fakeOrca, fakeProgram, fakeSsh } from "../../test/fakePrograms";
import { cloneRepo, initRepo, newPath } from "../../test/gitRepo";
import * as main from "./main";
import { readRows } from "./orcaCli";
import { createWorkspaces } from "./workspaces";

type Row = { id: string; path: string; hostId: string };

/** `rows` are read anew for every request, so a test can move a workspace. */
function mount(...rows: Row[]): Promise<TestWorker> {
  const list = () => ({
    workspaces: rows.map((row) => ({ kind: "worktree", name: "workspace", branch: null, ...row })),
    truncated: false,
  });
  return mountWorker(main, { host: mockHost({ results: { "workspace.list": list } }) });
}

const HOSTS = [{ id: "ssh:t1", name: "build-01" }];
const PAIRING = { pairingToken: "s3cret-token", endpoint: "wss://s3cret.example.com" };
const SERVER = { id: "e1", name: "studio", orcadDeployment: { sshTargetId: "t1", key: "s3cret-key" }, ...PAIRING };

/** Everything that the worker has answered and logged. */
const said = (...parts: unknown[]) => JSON.stringify(parts);

test("every request gives the same answer over SSH as on this machine", async () => {
  const origin = initRepo();
  origin.commit("first");
  const repo = cloneRepo(origin);
  const path = newPath('it\'s $HOME \\ "x"\n-`id`');
  repo.git("worktree", "add", "--quiet", "-b", "it's-$HOME;`id`", path);
  writeFileSync(join(path, "a 'file' $x\n"), "text\n");
  repo.git("-C", path, "add", ".");
  repo.git("-C", path, "commit", "--quiet", "-m", 'say "it\'s" $HOME');
  repo.git("tag", "-m", "note", "v'1\"$x");
  repo.git("remote", "rename", "origin", "o'$x");

  fakeOrca({ hosts: HOSTS });
  const calls = fakeSsh();
  const worker = await mount({ id: "here", path, hostId: "local" }, { id: "there", path, hostId: "ssh:t1" });
  async function both<K extends keyof PluginRequests>(name: K, input: Omit<PluginRequestInput<K>, "workspaceId">) {
    const ask = (workspaceId: string) =>
      worker.request(name, { ...input, workspaceId } as never) as Promise<PluginRequestOutput<K>>;
    const [here, there] = [await ask("here"), await ask("there")];
    expect(here, said(here)).toMatchObject({ ok: true });
    return { here, there };
  }

  const opened = await both("repo.open", {});
  expect(opened.there).toEqual({
    ok: true,
    value: { ...(opened.here.ok && opened.here.value), host: "build-01", key: expect.stringMatching(/^ssh:t1:\//) },
  });
  const state = await both("repo.state", {});
  expect(state.there).toEqual(state.here);
  if (!state.there.ok) throw new Error("unreachable");
  const { fingerprint, head } = state.there.value;
  expect(head).toMatchObject({ name: "it's-$HOME;`id`" });
  const hash = head.kind === "branch" ? head.commit : "";

  for (const { here, there } of [
    await both("repo.check", { fingerprint }),
    await both("graph.page", { skip: 0, limit: 300 }),
    await both("graph.search", { query: "it's\" $home", skip: 0, limit: 300 }),
    await both("commit.details", { hash }),
    await both("remote.fetch", { remote: "o'$x" }),
  ]) {
    expect(there).toEqual(here);
  }
  expect(calls().every((call) => call.startsWith("build-01|"))).toBe(true);
});

test("an open workspace needs no more lookups and one round trip to check, until something fails", async () => {
  const repo = initRepo();
  repo.commit("first");
  const orca = fakeOrca({ hosts: HOSTS });
  const calls = fakeSsh();
  const worker = await mount({ id: "w", path: repo.path, hostId: "ssh:t1" });
  await worker.request("repo.open", { workspaceId: "w" });
  // The connection, `git version` and `git rev-parse`.
  expect(calls()).toHaveLength(3);
  await worker.request("repo.check", { workspaceId: "w", fingerprint: "" });
  // At the same time: refs, worktrees, status, remotes, stashes, and the notes of an operation.
  expect(calls()).toHaveLength(9);
  expect(orca()).toEqual(["host list --json"]);

  const missing = await worker.request("commit.details", { workspaceId: "w", hash: "0".repeat(40) });
  expect(missing).toMatchObject({ ok: false });
  await worker.request("repo.check", { workspaceId: "w", fingerprint: "" });
  expect(orca()).toHaveLength(2);
});

test("a workspace of a paired server is found there and opened through its SSH host", async () => {
  const repo = initRepo();
  const orca = fakeOrca({
    hosts: HOSTS,
    environments: [{ id: "e0", name: "off", orcadDeployment: null }, SERVER],
    worktrees: {
      e1: [
        { id: "other", path: "/x" },
        { id: "far", path: repo.path },
      ],
    },
  });
  fakeSsh();
  const worker = await mount({ id: "listed", path: repo.path, hostId: "runtime:e1" });
  for (const workspaceId of ["far", "listed"]) {
    const opened = await worker.request("repo.open", { workspaceId });
    expect(opened).toMatchObject({ ok: true, value: { host: "build-01", worktreePath: repo.path } });
    expect(said(opened, worker.logs)).not.toContain("s3cret");
  }
  expect(orca()).toContain("worktree list --environment e1 --json");
});

test("explains why a workspace of a paired server cannot be opened, without pairing data", async () => {
  const errorOf = async (workspaceId = "w") => {
    const worker = await mount({ id: "strange", path: "/x", hostId: "wsl:1" });
    const result = await worker.request("repo.open", { workspaceId });
    expect(said(result, worker.logs)).not.toContain("s3cret");
    expect(worker.logs).toHaveLength(1);
    return result.ok ? undefined : result.error;
  };
  const worktrees = { e1: [{ id: "w", path: "/srv/app" }] };

  fakeOrca({ environments: [{ ...SERVER, orcadDeployment: null }], worktrees });
  expect(await errorOf()).toMatchObject({ code: "host_unsupported", host: "studio" });
  expect(await errorOf("strange")).toMatchObject({ code: "host_unsupported" });

  fakeOrca({ environments: [SERVER], worktrees });
  expect(await errorOf()).toMatchObject({ code: "host_unsupported", message: expect.stringContaining("SSH host") });
  expect(await errorOf("nowhere")).toEqual({ code: "git_failed", message: "Orca does not list this workspace." });

  fakeOrca({ environments: [SERVER], hosts: [{ id: "t1" }], worktrees });
  expect(await errorOf()).toMatchObject({ code: "host_unsupported", message: expect.stringContaining("the name") });

  // The server is off.
  fakeOrca({ environments: [SERVER] });
  expect(await errorOf()).toMatchObject({ code: "host_unreachable", host: "studio" });

  for (const environments of [{ ...PAIRING }, [{ ...PAIRING }]]) {
    fakeOrca({ environments });
    expect(await errorOf()).toMatchObject({ code: "host_unsupported" });
  }
  fakeProgram("orca", `echo '{"pairingToken": s3cret'`);
  expect(await errorOf()).toMatchObject({ code: "host_unsupported" });
  fakeProgram("orca", "echo s3cret; echo s3cret >&2; exit 1");
  expect(await errorOf()).toMatchObject({ code: "host_unsupported" });
});

test("names the host and the command when the host does not answer", async () => {
  fakeOrca({ hosts: HOSTS });
  fakeSsh("echo 'ssh: connect to host build-01 port 22: Connection refused' >&2; exit 255");
  const worker = await mount({ id: "w", path: "/srv/app", hostId: "ssh:t1" });
  expect(await worker.request("repo.open", { workspaceId: "w" })).toEqual({
    ok: false,
    error: {
      code: "host_unreachable",
      message: "The server refused the connection.",
      detail: "ssh: connect to host build-01 port 22: Connection refused",
      host: "build-01",
      command: "ssh -o BatchMode=yes build-01 true",
    },
  });
});

test("finds the orca command outside of the PATH, or says that it is missing", async () => {
  await expect(readRows(["host", "list"], "hosts", undefined, [newPath(), "", "relative"])).rejects.toMatchObject({
    error: { code: "host_unsupported", message: expect.stringContaining("was not found") },
  });
});

test("a workspace that moves to another folder or host is read there once it is opened again", async () => {
  const [first, second, here] = ["first", "second", "here"].map((subject) => {
    const repo = initRepo();
    repo.commit(subject);
    return repo;
  });
  fakeOrca({ hosts: [...HOSTS, { id: "t2", name: "build-02" }] });
  fakeSsh();
  const row = { id: "w", path: first.path, hostId: "ssh:t1" };
  const worker = await mount(row);
  const read = async () => {
    const opened = await worker.request("repo.open", { workspaceId: "w" });
    const page = await worker.request("graph.page", { workspaceId: "w", skip: 0, limit: 10 });
    return [opened.ok && opened.value.host, page.ok && page.value.commits.map(({ subject }) => subject)];
  };
  expect(await read()).toEqual(["build-01", ["first"]]);
  row.path = second.path;
  expect(await read()).toEqual(["build-01", ["second"]]);
  Object.assign(row, { path: first.path, hostId: "ssh:t2" });
  expect(await read()).toEqual(["build-02", ["first"]]);
  Object.assign(row, { path: here.path, hostId: "local" });
  expect(await read()).toEqual([null, ["here"]]);
});

test("a worker that has just started answers two requests at once for a workspace on a host", async () => {
  const repo = initRepo();
  repo.commit("first");
  fakeOrca({ hosts: HOSTS });
  fakeSsh();
  const worker = await mount({ id: "w", path: repo.path, hostId: "ssh:t1" });
  const [state, page] = await Promise.all([
    worker.request("repo.state", { workspaceId: "w" }),
    worker.request("graph.page", { workspaceId: "w", skip: 0, limit: 10 }),
  ]);
  if (!state.ok || !page.ok) throw new Error(said(state, page));
  expect(page.value.tips).toBe(state.value.tips);
  expect(page.value.commits).toHaveLength(1);
});

test("an open workspace whose host is lost works again as soon as the host is back", async () => {
  const repo = initRepo();
  repo.commit("first");
  fakeOrca({ hosts: HOSTS });
  const down = newPath("down");
  fakeSsh(`[ -e ${down} ] && { echo "Connection refused" >&2; exit 255; }`);
  const worker = await mount({ id: "w", path: repo.path, hostId: "ssh:t1" });
  const check = () => worker.request("repo.check", { workspaceId: "w", fingerprint: "" });
  await worker.request("repo.open", { workspaceId: "w" });
  writeFileSync(down, "");
  // Once with what the worker remembers, and once after it has forgotten that.
  const failed = [await check(), await check()];
  for (const each of failed) expect(each).toMatchObject({ ok: false, error: { code: "host_unreachable" } });
  rmSync(down);
  expect(await check()).toEqual({ ok: true, value: { changed: true } });
});

test("names the host whose Git is missing or too old", async () => {
  fakeOrca({ hosts: HOSTS });
  const errorWith = async (git: string) => {
    fakeSsh();
    fakeProgram("git", git);
    const worker = await mount({ id: "w", path: "/srv/app", hostId: "ssh:t1" });
    const result = await worker.request("repo.open", { workspaceId: "w" });
    return result.ok ? undefined : result.error;
  };
  expect(await errorWith("echo git version 2.20.1")).toMatchObject({
    ...{ code: "git_missing", host: "build-01", gitVersion: "2.20.1" },
  });
  expect(await errorWith("exit 127")).toMatchObject({
    ...{ code: "git_missing", host: "build-01", message: expect.stringContaining("2.36") },
  });
});

test("a paired server that hangs does not hold up the workspaces of another one", async () => {
  const repo = initRepo();
  const late = newPath("late");
  fakeSsh();
  fakeProgram(
    "orca",
    `case "$*" in
"environment list --json") echo '[{"id": "off"}, {"id": "on", "orcadDeployment": {"sshTargetId": "t1"}}]';;
"host list --json") echo '[{"id": "t1", "name": "build-01"}]';;
*" on --json") echo '[{"id": "w", "path": "${repo.path}"}]';;
*) sleep 1; echo > ${late};;
esac`,
  );
  const worker = await mount();
  const opened = await worker.request("repo.open", { workspaceId: "w" });
  expect(opened).toMatchObject({ ok: true, value: { host: "build-01" } });
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(existsSync(late)).toBe(false);
});

test("a cancelled lookup on the paired servers is no failure of a server, and stops the orca command", async () => {
  const [started, late] = [newPath("started"), newPath("late")];
  fakeProgram(
    "orca",
    `[ "$1" = environment ] && { echo '[{"id": "e1", "name": "studio"}]'; exit; }
echo > ${started}; sleep 0.5; echo > ${late}`,
  );
  const call = async () => ({ workspaces: [], truncated: false });
  const workspaces = createWorkspaces({ host: { call } } as unknown as OrcaWorkerApi);
  const controller = new AbortController();
  const opening = workspaces.open("w", controller.signal);
  opening.catch(() => undefined);
  await vi.waitFor(() => expect(existsSync(started)).toBe(true));
  controller.abort();
  await expect(opening).rejects.toMatchObject({ code: "cancelled" });
  await new Promise((resolve) => setTimeout(resolve, 800));
  expect(existsSync(late)).toBe(false);
});
