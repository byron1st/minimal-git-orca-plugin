import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { PluginRequestInput, PluginRequestOutput } from "orca";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AppError, GraphPage, RepoInfo, Result } from "../../protocol";
import { detachedOrdersApi, emptyOrdersApi, largeOrdersApi, ordersApi, type DevRepository } from "../host/devData";
import type { FocusedWorkspace, PanelHost, RequestName, ViewSettings } from "../host/types";
import App from "./App";

type Answers = { [K in RequestName]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>> };

/** A repository behind the fake host. A test changes it as Git would, with a new fingerprint and maybe new tips. */
type FakeRepository = DevRepository & { fingerprint: string; tips: string };

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom has no layout. This is the size of the design screens.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(380);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(660);
});
afterEach(() => void vi.useRealTimers());

function fakeRepository(repository: DevRepository, name = "orders-api"): FakeRepository {
  return { ...repository, repo: { ...repository.repo, name, key: `local:${name}` }, fingerprint: "f1", tips: "t1" };
}

/** A host with one repository for each workspace id. */
function fakeHost(repositories: Record<string, FakeRepository>) {
  const ok = <T,>(value: T): Result<T> => ({ ok: true, value });
  const answers: Answers = {
    "repo.open": async ({ workspaceId }) => ok(repositories[workspaceId].repo),
    "repo.state": async ({ workspaceId }) => {
      const { state, fingerprint, tips } = repositories[workspaceId];
      return ok({ ...state, fingerprint, tips });
    },
    "repo.check": async ({ workspaceId, fingerprint }) =>
      ok({ changed: fingerprint !== repositories[workspaceId].fingerprint }),
    "graph.page": async ({ workspaceId, skip, limit }) => {
      const { commits, tips } = repositories[workspaceId];
      return ok({ commits: commits.slice(skip, skip + limit), done: skip + limit >= commits.length, tips });
    },
  };
  const requests: { name: RequestName; input: unknown }[] = [];
  const settings: ViewSettings = { showRemoteBranches: true, showTags: true };
  let handler: (workspace: FocusedWorkspace | null) => void = () => undefined;
  const host: PanelHost = {
    request(name, input) {
      requests.push({ name, input });
      return answers[name](input);
    },
    onWorkspace(next) {
      handler = next;
      return () => {
        handler = () => undefined;
      };
    },
    readSettings: async () => ({ ...settings }),
    async writeSetting(key, value) {
      settings[key] = value;
    },
  };
  return {
    host,
    answers,
    /** The names of the requests since the last call. */
    takeRequests: () => requests.splice(0).map(({ name }) => name),
    async focus(id: string | null) {
      await act(async () => handler(id === null ? null : { id, name: `workspace ${id}` }));
      await settle();
    },
  };
}

/** Lets answers arrive without moving to the next check. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const wait = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

async function open(repository: FakeRepository) {
  const fake = fakeHost({ a: repository });
  const view = render(<App host={fake.host} />);
  await fake.focus("a");
  return { ...fake, ...view };
}

const graph = () => screen.getByRole("main", { name: "Commit graph" });
const rowOf = (subject: string) => within(graph()).getByText(subject).closest("li")!;
const title = () => screen.getByRole("heading", { level: 1 }).textContent;

const offline: AppError = { code: "git_failed", message: "Git could not complete the request." };

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

test("shows the repository, the branch, its distance to the remote, and the graph", async () => {
  await open(fakeRepository(ordersApi()));
  expect(title()).toBe("orders-api");
  expect(screen.getByText("2 to push, up to date with origin")).toBeTruthy();
  expect(within(graph()).getAllByRole("listitem")[0].textContent).toBe("Uncommitted changes (3)");
  expect(rowOf("Retry webhook delivery with backoff").textContent).toContain("4 min");
});

test.each([
  [0, 0, "Up to date with origin"],
  [0, 3, "3 behind origin"],
  [2, 1, "2 to push, 1 behind origin"],
])("%i ahead and %i behind reads %s", async (ahead, behind, text) => {
  const repository = fakeRepository(ordersApi());
  Object.assign(repository.state.branches[0].upstream!, { ahead, behind });
  await open(repository);
  expect(screen.getByText(text)).toBeTruthy();
});

test.each([
  [undefined, "No upstream branch"],
  [{ remote: "origin", branch: "x", gone: true }, "The upstream branch is gone from origin"],
  [{ remote: ".", branch: "develop", gone: false, behind: 1 }, "1 behind develop"],
])("the upstream %o reads %s", async (upstream, text) => {
  const repository = fakeRepository(ordersApi());
  const branch = repository.state.branches[0];
  branch.upstream = upstream && { ref: "refs/x", ahead: 0, behind: 0, ...upstream };
  await open(repository);
  expect(screen.getByText(text)).toBeTruthy();
});

test("a current branch that the list leaves out shows its commit", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state.branches.shift();
  await open(repository);
  expect(screen.getByText("At 9f3c1e2")).toBeTruthy();
});

test("names a detached commit and marks it with HEAD", async () => {
  await open(fakeRepository(detachedOrdersApi()));
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
  expect(screen.getByText("No branch is current")).toBeTruthy();
  expect(within(rowOf("Return 409 on duplicate order keys")).getByText("HEAD")).toBeTruthy();
  expect(screen.queryByText(/Uncommitted/)).toBeNull();
});

test("follows the focused workspace and drops late answers of the one before", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: fakeRepository(detachedOrdersApi(), "second"),
  });
  const late = deferred<Result<RepoInfo>>();
  const openNow = fake.answers["repo.open"];
  fake.answers["repo.open"] = (input) => (input.workspaceId === "a" ? late.promise : openNow(input));
  render(<App host={fake.host} />);

  await fake.focus("a");
  expect(screen.getByRole("main", { name: "Loading commits" })).toBeTruthy();
  await fake.focus("b");
  expect(title()).toBe("second");
  late.resolve(await openNow({ workspaceId: "a" }));
  await settle();
  expect(title()).toBe("second");
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();

  await fake.focus(null);
  expect(screen.getByText("This workspace is not a Git repository")).toBeTruthy();
});

test("a page that arrives after a switch does not join the graph of the next repository", async () => {
  const fake = fakeHost({
    a: fakeRepository(largeOrdersApi(1_000), "first"),
    b: fakeRepository(largeOrdersApi(1_000), "second"),
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const page = fake.answers["graph.page"];
  const late = deferred<Result<GraphPage>>();
  fake.answers["graph.page"] = () => late.promise;
  fireEvent.scroll(graph(), { target: { scrollTop: 200 * 44 } });
  fake.answers["graph.page"] = page;
  await fake.focus("b");
  fake.takeRequests();

  late.resolve(await page({ workspaceId: "a", skip: 300, limit: 300 }));
  await settle();
  expect(title()).toBe("second");
  expect(fake.takeRequests()).toEqual([]);
  // The next repository still reads its own second page.
  fireEvent.scroll(graph(), { target: { scrollTop: 200 * 44 } });
  await settle();
  expect(fake.takeRequests()).toEqual(["graph.page"]);
});

test("trying again while another repository opens does not mix the two", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(detachedOrdersApi(), "second"), fingerprint: "f2", tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const { "repo.check": check, "repo.open": openNow } = fake.answers;
  fake.answers["repo.check"] = async () => ({ ok: false, error: offline });
  await wait(3_000);

  const slowOpen = deferred<Result<RepoInfo>>();
  fake.answers["repo.open"] = () => slowOpen.promise;
  const slowCheck = deferred<void>();
  fake.answers["repo.check"] = async (input) => {
    await slowCheck.promise;
    return check(input);
  };
  await fake.focus("b");
  const retry = screen.queryByRole("button", { name: "Try again" });
  if (retry) fireEvent.click(retry);
  slowOpen.resolve(await openNow({ workspaceId: "b" }));
  await settle();
  expect(title()).toBe("second");
  slowCheck.resolve();
  await settle();
  expect(title()).toBe("second");
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
});

test("another worktree of the same repository keeps the graph and the scroll position", async () => {
  const main = fakeRepository(largeOrdersApi(250));
  const other = { ...main, state: { ...detachedOrdersApi().state } };
  const fake = fakeHost({ a: main, b: other });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const scroller = graph();
  fireEvent.scroll(scroller, { target: { scrollTop: 440 } });
  fake.takeRequests();

  await fake.focus("b");
  expect(fake.takeRequests()).toEqual(["repo.open", "repo.state"]);
  expect(graph()).toBe(scroller);
  expect(scroller.scrollTop).toBe(440);
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
  expect(within(rowOf("Return 409 on duplicate order keys")).getByText("HEAD")).toBeTruthy();
});

test("ignores workspace events that only concern terminals", async () => {
  const { focus, takeRequests } = await open(fakeRepository(ordersApi()));
  takeRequests();
  await focus("a");
  expect(takeRequests()).toEqual([]);
});

test("draws the labels of every kind", async () => {
  await open(fakeRepository(ordersApi()));
  const titles = (subject: string) => [...rowOf(subject).querySelectorAll(".label")].map((label) => label.className);
  expect(titles("Retry webhook delivery with backoff")).toEqual(["label label-current"]);
  expect(titles("Release 2.3.1")).toEqual(["label label-branch", "label label-remote", "label label-tag"]);
  expect(titles("Round order totals once, at the end")).toEqual(["label label-worktree"]);
  expect(rowOf("Retry webhook delivery with backoff").textContent).toContain("feature/webhook-retry↑2");
});

test("dashes join the uncommitted changes to HEAD only where no other line runs", async () => {
  const repository = fakeRepository(ordersApi());
  const { container } = await open(repository);
  const dashes = () => container.querySelectorAll(".graph-line-uncommitted").length;
  expect(dashes()).toBe(1);
  // One commit further down, the line of the first commit is in the way.
  const head = { kind: "branch" as const, name: "old", commit: repository.commits[1].hash };
  Object.assign(repository, { state: { ...repository.state, head }, fingerprint: "f2" });
  await wait(3_000);
  expect(screen.getByText("Uncommitted changes (3)")).toBeTruthy();
  expect(dashes()).toBe(0);
});

test("detached worktrees in folders of the same name keep one label each", async () => {
  const repository = fakeRepository(detachedOrdersApi());
  const { commits, state } = repository;
  const [target, elsewhere] = [commits[14].hash, commits[15].hash];
  const probe = { branch: null, commit: target, current: false, prunable: false };
  state.worktrees = [
    { ...probe, path: "/worktrees/1/probe" },
    { ...probe, path: "/worktrees/2/probe" },
  ];
  state.head = { kind: "detached", commit: target };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await open(repository);
  const probes = () => within(rowOf(commits[14].subject)).queryAllByText("probe").length;
  expect(probes()).toBe(2);
  const head = { kind: "detached" as const, commit: elsewhere };
  Object.assign(repository, { state: { ...state, head }, fingerprint: "f2" });
  await wait(3_000);
  expect(within(rowOf(commits[15].subject)).getByText("HEAD")).toBeTruthy();
  expect(probes()).toBe(2);
});

test("shows names and messages as text, not as HTML", async () => {
  const repository = fakeRepository(ordersApi());
  repository.commits[0] = { ...repository.commits[0], subject: "<img src=x>", author: "<b>Mina</b>" };
  await open(repository);
  expect(rowOf("<img src=x>").textContent).toContain("<b>Mina</b>");
});

test("the hidden labels stay hidden when the panel opens again", async () => {
  const repository = fakeRepository(ordersApi());
  const { host, focus, unmount } = await open(repository);
  const checkbox = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name, hidden: true });
  fireEvent.click(checkbox("Remote branches"));
  expect(screen.queryByText("origin/main")).toBeNull();
  expect(screen.getByText("v2.3.1")).toBeTruthy();
  await settle();
  unmount();

  render(<App host={host} />);
  await focus("a");
  expect(checkbox("Remote branches").checked).toBe(false);
  expect(checkbox("Tags").checked).toBe(true);
  expect(screen.queryByText("origin/main")).toBeNull();
  fireEvent.click(checkbox("Tags"));
  expect(screen.queryByText("v2.3.1")).toBeNull();
});

test("a click before the settings arrive keeps the other saved setting", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const saved = deferred<ViewSettings>();
  render(<App host={{ ...fake.host, readSettings: () => saved.promise }} />);
  await fake.focus("a");
  fireEvent.click(screen.getByRole("checkbox", { name: "Tags", hidden: true }));
  saved.resolve({ showRemoteBranches: false, showTags: true });
  await settle();
  expect(screen.queryByText("v2.3.1")).toBeNull();
  expect(screen.queryByText("origin/main")).toBeNull();
});

test("checks every 3 seconds and reads again only what changed", async () => {
  const repository = fakeRepository(ordersApi());
  const { takeRequests } = await open(repository);
  expect(takeRequests()).toEqual(["repo.open", "repo.state", "graph.page"]);

  await wait(2_999);
  expect(takeRequests()).toEqual([]);
  await wait(1);
  expect(takeRequests()).toEqual(["repo.check"]);

  // The same commits, so the graph stays.
  Object.assign(repository, { state: { ...repository.state, changedFiles: 5 }, fingerprint: "f2" });
  await wait(3_000);
  expect(takeRequests()).toEqual(["repo.check", "repo.state"]);
  expect(screen.getByText("Uncommitted changes (5)")).toBeTruthy();

  const commit = { ...repository.commits[0], hash: "new", parents: [repository.commits[0].hash], subject: "Newest" };
  Object.assign(repository, { commits: [commit, ...repository.commits], fingerprint: "f3", tips: "t2" });
  await wait(3_000);
  expect(takeRequests()).toEqual(["repo.check", "repo.state", "graph.page"]);
  expect(rowOf("Newest")).toBeTruthy();
  await wait(3_000);
  expect(takeRequests()).toEqual(["repo.check"]);
});

test("a check starts only after the one before has ended", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const slow = deferred<Result<{ changed: boolean }>>();
  answers["repo.check"] = () => slow.promise;
  takeRequests();
  await wait(20_000);
  expect(takeRequests()).toEqual(["repo.check"]);
  slow.resolve({ ok: true, value: { changed: false } });
  await wait(2_999);
  expect(takeRequests()).toEqual([]);
  await wait(1);
  expect(takeRequests()).toEqual(["repo.check"]);
});

test("does not check while the page is hidden, and checks a remote host every 10 seconds", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  const { takeRequests } = await open(repository);
  takeRequests();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await wait(30_000);
  expect(takeRequests()).toEqual([]);
  visibility.mockReturnValue("visible");
  await wait(9_999);
  expect(takeRequests()).toEqual([]);
  await wait(1);
  expect(takeRequests()).toEqual(["repo.check"]);
});

test("a failed check keeps the graph under a strip until a check works again", async () => {
  vi.setSystemTime(new Date(2026, 0, 5, 14, 7, 0));
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const works = answers["repo.check"];
  answers["repo.check"] = async () => ({ ok: false, error: offline });
  await wait(3_000);
  const strip = screen.getByRole("status");
  expect(strip.textContent).toContain("Last checked 14:07. Git could not complete the request.");
  expect(rowOf("Release 2.3.1")).toBeTruthy();

  await wait(120_000);
  expect(screen.getAllByRole("status")).toEqual([strip]);
  expect(strip.textContent).toContain("Last checked 14:07.");

  answers["repo.check"] = works;
  takeRequests();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await settle();
  expect(takeRequests()).toEqual(["repo.check"]);
  expect(screen.queryByRole("status")).toBeNull();
});

test("a failed reload keeps the old graph, and the next check brings the new one", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const works = answers["repo.state"];
  answers["repo.state"] = async () => ({ ok: false, error: offline });
  const commits = repository.commits.map((commit) => ({ ...commit, author: "Someone else" }));
  Object.assign(repository, { commits, fingerprint: "f2", tips: "t2" });
  await wait(3_000);
  expect(screen.getByRole("status")).toBeTruthy();
  expect(rowOf("Release 2.3.1").textContent).toContain("Jonas Weber");
  answers["repo.state"] = works;
  await wait(3_000);
  expect(screen.queryByRole("status")).toBeNull();
  expect(rowOf("Release 2.3.1").textContent).toContain("Someone else");
});

test("a page that fails is not asked for again until a check works", async () => {
  const { answers, takeRequests } = await open(fakeRepository(largeOrdersApi(450)));
  const { "graph.page": page, "repo.check": check } = answers;
  answers["graph.page"] = answers["repo.check"] = async () => ({ ok: false, error: offline });
  takeRequests();
  fireEvent.scroll(graph(), { target: { scrollTop: 290 * 44 } });
  await settle();
  expect(screen.getByRole("status")).toBeTruthy();
  await wait(6_000);
  expect(takeRequests()).toEqual(["graph.page", "repo.check", "repo.check"]);
  Object.assign(answers, { "graph.page": page, "repo.check": check });
  await wait(3_000);
  expect(screen.queryByRole("status")).toBeNull();
  expect(rowOf("Older change 290")).toBeTruthy();
});

test("closing the panel stops the checks", async () => {
  const { takeRequests, unmount } = await open(fakeRepository(ordersApi()));
  takeRequests();
  unmount();
  await wait(30_000);
  expect(takeRequests()).toEqual([]);
});

test("the strip names a remote host that does not answer", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  const { answers } = await open(repository);
  answers["repo.check"] = async () => ({ ok: false, error: { code: "host_unreachable", message: "x" } });
  await wait(10_000);
  expect(screen.getByRole("status").textContent).toContain("build-01 is not answering.");
});

test("a worker that does not answer is a failure like any other", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { answers } = await open(fakeRepository(ordersApi()));
  const cause = new Error("unavailable");
  answers["repo.check"] = () => Promise.reject(cause);
  await wait(3_000);
  expect(screen.getByRole("status").textContent).toContain("The plugin worker did not answer.");
  expect(log).toHaveBeenCalledWith(expect.any(String), cause);
});

test("reads further pages near the end and continues after a short one", async () => {
  const repository = fakeRepository(largeOrdersApi(650));
  const { answers } = await open(repository);
  const page = answers["graph.page"];
  const inputs: { skip: number; limit: number }[] = [];
  answers["graph.page"] = async (input) => {
    inputs.push({ skip: input.skip, limit: input.limit });
    // The worker cuts pages that are too large for one response.
    return page({ ...input, limit: Math.min(input.limit, 200) });
  };
  for (const scrollTop of [200 * 44, 400 * 44, 600 * 44]) {
    fireEvent.scroll(graph(), { target: { scrollTop } });
    await settle();
  }
  expect(inputs).toEqual([
    { skip: 300, limit: 300 },
    { skip: 500, limit: 300 },
  ]);
  expect(rowOf("Older change 590")).toBeTruthy();
});

test("scrolling to the end while another worktree opens still brings the next page", async () => {
  const main = fakeRepository(largeOrdersApi(1_000));
  const fake = fakeHost({ a: main, b: { ...main } });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const openNow = fake.answers["repo.open"];
  const slowOpen = deferred<void>();
  fake.answers["repo.open"] = async (input) => {
    await slowOpen.promise;
    return openNow(input);
  };
  await fake.focus("b");
  fireEvent.scroll(graph(), { target: { scrollTop: 250 * 44 } });
  await settle();
  slowOpen.resolve();
  await settle();
  fireEvent.scroll(graph(), { target: { scrollTop: 450 * 44 } });
  expect(rowOf("Older change 440")).toBeTruthy();
});

test("a page of another history is dropped and the loaded part is read again", async () => {
  const repository = fakeRepository(largeOrdersApi(1_000));
  const { takeRequests } = await open(repository);
  takeRequests();
  Object.assign(repository, { fingerprint: "f2", tips: "t2" });
  repository.commits = repository.commits.map((commit) => ({ ...commit, author: "Someone else" }));
  fireEvent.scroll(graph(), { target: { scrollTop: 200 * 44 } });
  await settle();
  expect(takeRequests().slice(0, 4)).toEqual(["graph.page", "repo.check", "repo.state", "graph.page"]);
  expect(rowOf("Older change 190").textContent).toContain("Someone else");
});

test("a reload reads at least the page that arrived while it ran", async () => {
  const repository = fakeRepository(largeOrdersApi(1_000));
  const { answers } = await open(repository);
  const { "graph.page": page, "repo.state": state } = answers;
  const nextPage = await page({ workspaceId: "a", skip: 300, limit: 300 });

  const slowState = deferred<void>();
  answers["repo.state"] = async (input) => {
    await slowState.promise;
    return state(input);
  };
  Object.assign(repository, { fingerprint: "f2", tips: "t2" });
  await wait(3_000);
  // This page was read before the change.
  answers["graph.page"] = async () => nextPage;
  fireEvent.scroll(graph(), { target: { scrollTop: 200 * 44 } });
  await settle();
  fireEvent.scroll(graph(), { target: { scrollTop: 450 * 44 } });
  expect(rowOf("Older change 440")).toBeTruthy();

  // A browser moves the scroll position up as soon as the graph gets shorter, even for a moment.
  const rows = graph().querySelector<HTMLElement>(".graph-rows")!;
  const heights: number[] = [];
  const observer = new MutationObserver(() => heights.push(parseInt(rows.style.height)));
  observer.observe(rows, { attributes: true });
  answers["graph.page"] = page;
  repository.commits = repository.commits.map((commit) => ({ ...commit, author: "Someone else" }));
  slowState.resolve();
  await settle();
  observer.disconnect();
  expect(rowOf("Older change 440").textContent).toContain("Someone else");
  expect(Math.min(...heights, 600 * 44)).toBe(600 * 44);
});

test("starts again when the history changes between two pages", async () => {
  const repository = fakeRepository(largeOrdersApi(1_000));
  const fake = fakeHost({ a: repository });
  const page = fake.answers["graph.page"];
  let calls = 0;
  fake.answers["graph.page"] = async (input) => {
    const answer = await page({ ...input, limit: Math.min(input.limit, 200) });
    const tips = calls++ === 0 ? "old" : "t1";
    return answer.ok ? { ok: true, value: { ...answer.value, tips } satisfies GraphPage } : answer;
  };
  render(<App host={fake.host} />);
  await fake.focus("a");
  expect(fake.takeRequests().filter((name) => name === "graph.page").length).toBeGreaterThanOrEqual(4);
  expect(rowOf("Retry webhook delivery with backoff")).toBeTruthy();
});

test("a repository without commits waits for the first one", async () => {
  const repository = fakeRepository(emptyOrdersApi());
  await open(repository);
  expect(title()).toBe("orders-api");
  expect(screen.getByText("No commits yet")).toBeTruthy();
  expect(screen.getByText("The graph starts with the first commit on main.")).toBeTruthy();
  Object.assign(repository, fakeRepository(ordersApi()), { fingerprint: "f2", tips: "t2" });
  await wait(3_000);
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

async function openFailing(error: AppError) {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const works = fake.answers["repo.open"];
  fake.answers["repo.open"] = async () => ({ ok: false, error });
  render(<App host={fake.host} />);
  await fake.focus("a");
  return { ...fake, recover: () => (fake.answers["repo.open"] = works) };
}

test("a folder without Git shows its own screen, and is looked at again on the next event", async () => {
  const { recover, focus } = await openFailing({
    code: "not_a_repo",
    message: "This workspace is not in a Git repository.",
    detail: "fatal: not a git repository",
  });
  expect(screen.getByText("This workspace is not a Git repository")).toBeTruthy();
  expect(screen.getByText("Open a workspace that holds one and its graph appears here.")).toBeTruthy();
  recover();
  await focus("a");
  expect(title()).toBe("orders-api");
});

test("a workspace that Orca does not list is not called a folder without Git", async () => {
  await openFailing({ code: "not_a_repo", message: "Orca does not list this workspace." });
  expect(title()).toBe("workspace a");
  expect(screen.getByText("Orca does not list this workspace.")).toBeTruthy();
  expect(screen.queryByText("This workspace is not a Git repository")).toBeNull();
});

test("an old Git shows both versions and can be tried again", async () => {
  const { recover } = await openFailing({ code: "git_missing", message: "x", detail: "git version 2.25.1" });
  expect(screen.getByText("Git 2.36 or later is needed on this machine")).toBeTruthy();
  expect(screen.getByText("It has Git 2.25.1. Update Git there, then try again.")).toBeTruthy();
  recover();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await settle();
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("any other failure shows the message and what Git printed", async () => {
  await openFailing({ ...offline, detail: "fatal: bad object" });
  expect(screen.getByText("Could not open this repository")).toBeTruthy();
  expect(screen.getByText(offline.message)).toBeTruthy();
  expect(screen.getByText("fatal: bad object")).toBeTruthy();
});
