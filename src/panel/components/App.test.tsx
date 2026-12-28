import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PluginRequestInput, PluginRequestOutput } from "orca";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AppError, GraphPage, RepoInfo, Result } from "../../protocol";
import {
  detachedOrdersApi,
  detailsOf,
  emptyOrdersApi,
  largeOrdersApi,
  ordersApi,
  originTags,
  searchCommits,
  type DevRepository,
} from "../host/devData";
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
    "graph.search": async ({ workspaceId, ...input }) => {
      const repository = repositories[workspaceId];
      return ok({ ...searchCommits(repository, input), tips: repository.tips });
    },
    "commit.details": async ({ workspaceId, hash }) => ok(detailsOf(repositories[workspaceId], hash)),
    "remote.fetch": async () => ok({ remoteTags: ok(originTags()) }),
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

test("a host that cannot be reached is tried less and less often, until it answers", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  const { answers, takeRequests } = await open(repository);
  const check = answers["repo.check"];
  answers["repo.check"] = async () => ({ ok: false, error: { code: "host_unreachable", message: "x" } });
  takeRequests();
  await wait(150_000);
  // After 10, 30, 70 and 150 seconds.
  expect(takeRequests()).toEqual(Array(4).fill("repo.check"));
  answers["repo.check"] = check;
  await wait(160_000);
  expect(screen.queryByRole("status")).toBeNull();
  takeRequests();
  await wait(10_000);
  expect(takeRequests()).toEqual(["repo.check"]);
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
  await openFailing({ code: "git_failed", message: "Orca does not list this workspace." });
  expect(title()).toBe("workspace a");
  expect(screen.getByText("Orca does not list this workspace.")).toBeTruthy();
  expect(screen.queryByText("This workspace is not a Git repository")).toBeNull();
});

test("an old Git shows both versions and can be tried again", async () => {
  const { recover } = await openFailing({ code: "git_missing", message: "x", gitVersion: "2.25.1" });
  expect(screen.getByText("Git 2.36 or later is needed on this machine")).toBeTruthy();
  expect(screen.getByText("It has Git 2.25.1. Update Git there, then try again.")).toBeTruthy();
  recover();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await settle();
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("a host that cannot be reached shows its name, the cause and a command to copy, and can be tried again", async () => {
  const command = "ssh -o BatchMode=yes build-01 true";
  const { recover } = await openFailing({
    code: "host_unreachable",
    message: "The server refused the connection.",
    host: "build-01",
    detail: "port 22: Connection refused",
    command,
  });
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  expect(screen.getByRole("banner").textContent).toBe("workspace abuild-01");
  expect(
    screen.getByText("The server refused the connection. Check that this command works in a terminal:"),
  ).toBeTruthy();
  expect(screen.getByText("port 22: Connection refused")).toBeTruthy();
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await click(button("Copy command"));
  expect(writeText).toHaveBeenCalledWith(command);
  Reflect.deleteProperty(navigator, "clipboard");
  recover();
  await click(button("Try again"));
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("a host that is lost after the repository was opened shows the same screen", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const open = fake.answers["repo.open"];
  fake.answers["repo.open"] = async (input) => {
    const opened = await open(input);
    return opened.ok ? { ok: true, value: { ...opened.value, host: "build-01" } } : opened;
  };
  fake.answers["repo.state"] = async () => ({ ok: false, error: { code: "host_unreachable", message: "Lost." } });
  render(<App host={fake.host} />);
  await fake.focus("a");
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  expect(screen.getByText("Lost.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
});

test("trying an unreachable host again can fail again, and then shows the new cause", async () => {
  const { answers, recover, takeRequests } = await openFailing({
    ...{ code: "host_unreachable", message: "The server refused the connection.", host: "build-01" },
  });
  takeRequests();
  const answer = deferred<Result<RepoInfo>>();
  answers["repo.open"] = () => answer.promise;
  await click(button("Try again"));
  expect(screen.queryByText("Could not reach build-01")).toBeNull();
  const error: AppError = { code: "host_unreachable", message: "The server did not answer in time.", host: "build-01" };
  answer.resolve({ ok: false, error });
  await settle();
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  expect(screen.getByText("The server did not answer in time.")).toBeTruthy();
  await wait(60_000);
  expect(takeRequests()).toEqual(["repo.open"]);
  recover();
  await click(button("Try again"));
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("a switch between this machine and a host changes the name in the header and the time between checks", async () => {
  const [a, b] = [fakeRepository(ordersApi()), fakeRepository(ordersApi())];
  Object.assign(b.repo, { host: "build-01", key: "ssh:t1:orders-api" });
  const { host, focus, takeRequests } = fakeHost({ a, b });
  render(<App host={host} />);
  for (const [id, name, interval] of [
    ["a", null, 3_000],
    ["b", "build-01", 10_000],
    ["a", null, 3_000],
  ] as const) {
    await focus(id);
    expect(screen.queryByText("build-01")?.textContent ?? null).toBe(name);
    takeRequests();
    await wait(interval - 1);
    expect(takeRequests()).toEqual([]);
    await wait(1);
    expect(takeRequests()).toEqual(["repo.check"]);
  }
});

test("a missing Git on a host points to the PATH there", async () => {
  await openFailing({ code: "git_missing", message: "x", host: "build-01", detail: "env: git: No such file" });
  expect(screen.getByText("Git 2.36 or later is needed on build-01")).toBeTruthy();
  expect(screen.getByText(/add its folder to the PATH/)).toBeTruthy();
});

test("any other failure shows the message and what Git printed", async () => {
  await openFailing({ ...offline, detail: "fatal: bad object" });
  expect(screen.getByText("Could not open this repository")).toBeTruthy();
  expect(screen.getByText(offline.message)).toBeTruthy();
  expect(screen.getByText("fatal: bad object")).toBeTruthy();
});

const button = (name: string) => screen.getByRole("button", { name });
const details = () => screen.getByRole("region", { name: "Commit details" });

async function click(element: HTMLElement) {
  fireEvent.click(element);
  await settle();
}

/** Moves the list to where the code scrolled it: jsdom sends no event for that. */
async function followScroll() {
  fireEvent.scroll(graph());
  await settle();
}

test("a click on a commit shows its details", async () => {
  await open(fakeRepository(ordersApi()));
  await click(rowOf("Return 409 on duplicate order keys").querySelector("button")!);
  const pane = within(details());
  expect(pane.getByRole("heading", { level: 2 }).textContent).toBe("Return 409 on duplicate order keys");
  expect(pane.getByText(/^The handler answered 500/)).toBeTruthy();
  expect(pane.getByText(/^Jonas Weber · \w{3}, \w{3} \d+/)).toBeTruthy();
  expect(pane.queryByText("Committer")).toBeNull();
  expect(pane.getByText("2e91c05".padEnd(40, "0"))).toBeTruthy();
  expect(pane.getByText("4 files changed").parentElement?.textContent).toContain("+73 −9");
  expect(pane.getByText("handler.go").closest("li")?.textContent).toBe("internal/order/handler.go+24 −6");
  expect(pane.getByText("errors.png").closest("li")?.textContent).toBe("docs/errors.pngbinary");
  expect(rowOf("Return 409 on duplicate order keys").querySelector("[aria-current]")).toBeTruthy();

  await click(button("a1160fe"));
  expect(within(details()).getByRole("heading", { level: 2 }).textContent).toBe("Page orders by cursor");
  await click(button("Close details"));
  expect(screen.queryByRole("region", { name: "Commit details" })).toBeNull();
});

test("the details name a different committer, renames, all labels, and what is not shown", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const read = answers["commit.details"];
  answers["commit.details"] = async (input) => {
    const answer = await read(input);
    if (!answer.ok) return answer;
    const files = [
      { oldPath: "a/old.ts", path: "b/new.ts", lines: { added: 1, deleted: 0 } },
      { path: "c.ts", lines: "unknown" as const },
    ];
    const committer = { name: "GitHub", email: "noreply@example.com", at: 1_700_000_000 };
    return {
      ok: true,
      value: { ...answer.value, committer, changes: { files, fileCount: 501, added: 0, deleted: 0 } },
    };
  };
  fireEvent.click(screen.getByRole("checkbox", { name: "Tags", hidden: true }));
  await click(rowOf("Release 2.3.1").querySelector("button")!);
  const pane = within(details());
  expect(pane.getByText("Committer").nextElementSibling?.textContent).toMatch(/^GitHub · .*2023/);
  expect(pane.getByText("new.ts").parentElement?.textContent).toBe("a/old.ts → b/new.ts");
  expect(pane.getByText("501 files changed")).toBeTruthy();
  expect(pane.getByText("The first 2 of 501 files are shown.")).toBeTruthy();
  expect(pane.getByText(/does not have the contents to count lines/)).toBeTruthy();
  // Tags are hidden in the graph only.
  expect(pane.getByText("v2.3.1")).toBeTruthy();
  expect(pane.getByText("Refresh to compare with origin")).toBeTruthy();
});

test("the full hash can be copied, and stays selected when the clipboard refuses", async () => {
  await open(fakeRepository(ordersApi()));
  await click(rowOf("Release 2.3.1").querySelector("button")!);
  const hash = "e64f7d8".padEnd(40, "0");
  const writeText = vi.fn(async () => undefined);
  const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });
  setClipboard({ writeText });
  await click(button("Copy full hash"));
  expect(writeText).toHaveBeenCalledWith(hash);
  expect(screen.getByText("Copied")).toBeTruthy();

  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const clipboard of [{ writeText: () => Promise.reject(new Error("denied")) }, undefined]) {
    window.getSelection()?.removeAllRanges();
    setClipboard(clipboard);
    await click(button("Copy full hash"));
    expect(window.getSelection()?.toString()).toBe(hash);
    expect(screen.getByText(/The hash is selected/)).toBeTruthy();
  }
  Reflect.deleteProperty(navigator, "clipboard");
});

test("late details of another commit are dropped, and failed ones can be read again", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const read = answers["commit.details"];
  const slow = deferred<void>();
  answers["commit.details"] = async (input) => {
    await slow.promise;
    return read(input);
  };
  await click(rowOf("Return 409 on duplicate order keys").querySelector("button")!);
  answers["commit.details"] = async () => ({ ok: false, error: { ...offline, detail: "fatal: bad object" } });
  await click(rowOf("Release 2.3.1").querySelector("button")!);
  slow.resolve();
  await settle();
  expect(within(details()).queryByText("4 files changed")).toBeNull();
  expect(within(details()).getByRole("alert").textContent).toContain(offline.message);
  expect(within(details()).getByText("fatal: bad object")).toBeTruthy();
  answers["commit.details"] = read;
  await click(button("Try again"));
  expect(within(details()).getByText("1 file changed")).toBeTruthy();
});

const searchBox = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find commits" });

async function searchFor(text: string) {
  if (!screen.queryByRole("textbox")) await click(button("Find commits"));
  fireEvent.change(searchBox(), { target: { value: text } });
  await wait(200);
}

const currentRow = () => graph().querySelector(".row-selected")?.textContent;

test("search marks the matches, counts them and goes from one to the next", async () => {
  await open(fakeRepository(ordersApi()));
  await searchFor("ORDER");
  expect(screen.getByText("1 of 5")).toBeTruthy();
  expect(currentRow()).toContain("Merge branch");
  expect([...graph().querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(Array(5).fill("order"));
  expect(rowOf("Release 2.3.1").className).toContain("row-faded");

  fireEvent.keyDown(searchBox(), { key: "Enter" });
  expect(screen.getByText("2 of 5")).toBeTruthy();
  expect(currentRow()).toContain("Round order totals");
  fireEvent.keyDown(searchBox(), { key: "Enter", shiftKey: true });
  await click(button("Previous match"));
  expect(screen.getByText("5 of 5")).toBeTruthy();
  await click(button("Next match"));
  expect(screen.getByText("1 of 5")).toBeTruthy();

  await searchFor("(order");
  expect(screen.getByText("No matches")).toBeTruthy();
  fireEvent.keyDown(searchBox(), { key: "Escape" });
  await settle();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(rowOf("Release 2.3.1").className).not.toContain("row-faded");
});

test("search finds commits by the name of a branch or a tag, also a hidden one", async () => {
  await open(fakeRepository(ordersApi()));
  fireEvent.click(screen.getByRole("checkbox", { name: "Tags", hidden: true }));
  await searchFor("v2.3.0");
  expect(screen.getByText("1 of 1")).toBeTruthy();
  expect(currentRow()).toContain("Cache product lookups");
  await searchFor("spike");
  expect(currentRow()).toContain("Close idle database connections");
});

test("search goes to a commit that is not loaded yet", async () => {
  const { takeRequests } = await open(fakeRepository(largeOrdersApi(2_500)));
  takeRequests();
  await searchFor("Older change 1900");
  expect(screen.getByText("1 of 1")).toBeTruthy();
  await followScroll();
  expect(rowOf("Older change 1900").className).toContain("row-selected");
  expect(takeRequests()).toEqual(["graph.search", "graph.page", "graph.page"]);
});

test("a parent that is not loaded yet is loaded and shown", async () => {
  await open(fakeRepository(largeOrdersApi(900)));
  fireEvent.scroll(graph(), { target: { scrollTop: 120 * 44 } });
  await settle();
  const { commits } = largeOrdersApi(900);
  const child = commits.find(({ subject }) => subject === "Older change 120")!;
  const far = commits[800];
  child.parents = [far.hash];
  cleanup();

  const repository = fakeRepository({ ...largeOrdersApi(900), commits });
  await open(repository);
  fireEvent.scroll(graph(), { target: { scrollTop: 120 * 44 } });
  await settle();
  await click(rowOf("Older change 120").querySelector("button")!);
  await click(button(far.hash.slice(0, 7)));
  await followScroll();
  expect(rowOf(far.subject).className).toContain("row-selected");
});

test("search shows its progress, and drops the answers for an earlier text", async () => {
  const { answers } = await open(fakeRepository(largeOrdersApi(6_000)));
  const search = answers["graph.search"];
  const slow = deferred<void>();
  answers["graph.search"] = async (input) => {
    if (input.skip > 0) await slow.promise;
    return search(input);
  };
  await searchFor("Older change 59");
  expect(screen.getByText(/^Searching older commits/).textContent).toBe(
    "Searching older commits. 5,000 of 6,000 checked.",
  );
  answers["graph.search"] = search;
  await searchFor("order");
  expect(screen.getByText("1 of 5")).toBeTruthy();
  slow.resolve();
  await settle();
  expect(screen.getByText("1 of 5")).toBeTruthy();
  expect(screen.queryByText(/^Searching/)).toBeNull();
});

test("a search that fails says so and can be tried again", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const search = answers["graph.search"];
  answers["graph.search"] = async () => ({ ok: false, error: offline });
  await searchFor("order");
  expect(screen.getByText(/^The search stopped/).textContent).toContain(offline.message);
  answers["graph.search"] = search;
  fireEvent.click(button("Try again"));
  await wait(200);
  expect(screen.getByText("1 of 5")).toBeTruthy();
});

test("search starts again when the history changes, but not when a file does", async () => {
  const repository = fakeRepository(ordersApi());
  const { takeRequests } = await open(repository);
  await searchFor("order");
  fireEvent.keyDown(searchBox(), { key: "Enter" });
  Object.assign(repository, { state: { ...repository.state, changedFiles: 5 }, fingerprint: "f2" });
  takeRequests();
  await wait(3_000);
  expect(takeRequests()).not.toContain("graph.search");

  const commit = { ...repository.commits[0], hash: "new", parents: [], subject: "Another order" };
  Object.assign(repository, { commits: [commit, ...repository.commits], fingerprint: "f3", tips: "t2" });
  await wait(3_000);
  await wait(200);
  // The same commit stays the current one.
  expect(screen.getByText("3 of 6")).toBeTruthy();
  expect(currentRow()).toContain("Round order totals");
});

test("a switch to another repository closes the search and the details, and drops their answers", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(detachedOrdersApi(), "second"), tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await searchFor("order");
  const { "graph.search": search, "commit.details": read } = fake.answers;
  const slow = deferred<void>();
  fake.answers["graph.search"] = async (input) => slow.promise.then(() => search(input));
  fake.answers["commit.details"] = async (input) => slow.promise.then(() => read(input));
  await searchFor("page");
  await click(rowOf("Release 2.3.1").querySelector("button")!);
  await fake.focus("b");
  slow.resolve();
  await settle();
  expect(title()).toBe("second");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("region", { name: "Commit details" })).toBeNull();
  expect(graph().querySelector(".row-faded")).toBeNull();
});

const tagTexts = () =>
  [...graph().querySelectorAll(".label-tag")].map((label) => label.lastElementChild?.parentElement?.textContent);

test("a refresh fetches, compares the tags and says that it is done", async () => {
  const { takeRequests } = await open(fakeRepository(ordersApi()));
  expect(tagTexts()).toEqual([
    "Tag, remote not read yet: v2.4.0-rc.1?",
    "Tag, remote not read yet: v2.3.1?",
    "Tag, remote not read yet: v2.3.0?",
  ]);
  takeRequests();
  await click(button("Fetch all remotes"));
  expect(takeRequests()).toEqual(["remote.fetch", "repo.check"]);
  expect(tagTexts()).toEqual([
    "Tag, only on this machine: v2.4.0-rc.1local",
    "Tag, same on the remote: v2.3.1",
    "Tag, different on the remote: v2.3.0differs",
  ]);
  expect(screen.getByText("Fetched origin")).toBeTruthy();
  await wait(2_600);
  expect(screen.queryByText("Fetched origin")).toBeNull();
});

test("a refresh goes on after a remote that fails, and names only that one", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state.remotes = ["mirror", "origin"];
  const { answers } = await open(repository);
  const fetchNow = answers["remote.fetch"];
  answers["remote.fetch"] = async (input) =>
    input.remote === "mirror"
      ? { ok: false, error: { ...offline, code: "auth_failed", detail: "denied" } }
      : fetchNow(input);
  await click(button("Fetch all remotes"));
  const toast = screen.getByText("Could not fetch mirror").closest<HTMLElement>("[role=status]")!;
  expect(toast.textContent).toContain("origin is up to date. mirror refused the sign-in on this machine.");
  expect(within(toast).getByText("denied")).toBeTruthy();
  expect(tagTexts()).toContain("Tag, same on the remote: v2.3.1");
  await wait(60_000);
  await click(button("Dismiss"));
  expect(screen.queryByText("Could not fetch mirror")).toBeNull();
});

test("a refresh looks for changes again when a check was already running, and does not start twice", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers, takeRequests } = await open(repository);
  const { "repo.check": check, "remote.fetch": fetchNow } = answers;
  const slowFetch = deferred<void>();
  answers["remote.fetch"] = async (input) => slowFetch.promise.then(() => fetchNow(input));
  takeRequests();
  await click(button("Fetch all remotes"));
  await click(button("Fetch all remotes"));
  expect(takeRequests()).toEqual(["remote.fetch"]);

  // This check looked before the fetch changed anything.
  const slowCheck = deferred<void>();
  answers["repo.check"] = async () => slowCheck.promise.then(() => ({ ok: true, value: { changed: false } }));
  await wait(3_000);
  answers["repo.check"] = check;
  const commits = repository.commits.map((commit) => ({ ...commit, author: "Someone else" }));
  Object.assign(repository, { commits, fingerprint: "f2", tips: "t2" });
  slowFetch.resolve();
  await settle();
  slowCheck.resolve();
  await settle();
  expect(rowOf("Release 2.3.1").textContent).toContain("Someone else");
});

test("a refresh that ends after a switch belongs to its own repository", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(ordersApi(), "second"), tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const fetchNow = fake.answers["remote.fetch"];
  const slow = deferred<void>();
  fake.answers["remote.fetch"] = async (input) => slow.promise.then(() => fetchNow(input));
  await click(button("Fetch all remotes"));
  await fake.focus("b");
  slow.resolve();
  await settle();
  expect(screen.queryByText("Fetched origin")).toBeNull();
  expect(tagTexts()).toContain("Tag, remote not read yet: v2.3.1?");
  await fake.focus("a");
  expect(tagTexts()).toContain("Tag, same on the remote: v2.3.1");
});

test("the strip of a page that keeps failing stays while the checks work", async () => {
  const { answers } = await open(fakeRepository(largeOrdersApi(450)));
  const page = answers["graph.page"];
  answers["graph.page"] = async () => ({ ok: false, error: offline });
  fireEvent.scroll(graph(), { target: { scrollTop: 290 * 44 } });
  await settle();
  const strip = screen.getByRole("status");
  expect(strip.textContent).toContain("Could not read older commits.");
  const parent = strip.parentElement!;
  let removed = 0;
  const observer = new MutationObserver(
    (records) => (removed += records.flatMap((each) => [...each.removedNodes]).length),
  );
  observer.observe(parent, { childList: true });
  await wait(9_000);
  observer.disconnect();
  expect(removed).toBe(0);
  expect(screen.getByRole("status")).toBe(strip);
  answers["graph.page"] = page;
  await wait(3_000);
  expect(screen.queryByRole("status")).toBeNull();
  expect(rowOf("Older change 290")).toBeTruthy();
});

/** Runs `change` after the first part of the search has been read and before the next one is. */
function betweenParts(answers: Answers, change: () => void) {
  const search = answers["graph.search"];
  answers["graph.search"] = async (input) => {
    if (input.skip > 0) {
      answers["graph.search"] = search;
      change();
    }
    return search(input);
  };
}

test("a search starts again when the history changes between two parts", async () => {
  const repository = fakeRepository(largeOrdersApi(6_000));
  const { answers } = await open(repository);
  const [first] = repository.commits;
  betweenParts(answers, () => {
    const commit = { ...first, hash: "new", parents: [first.hash], subject: "Older change 5900 again" };
    Object.assign(repository, { commits: [commit, ...repository.commits], fingerprint: "f2", tips: "t2" });
  });
  await searchFor("Older change 5900");
  await wait(200);
  expect(screen.getByText("1 of 2")).toBeTruthy();
  expect(currentRow()).toContain("Older change 5900 again");
  expect(screen.queryByText(/^Searching/)).toBeNull();
});

test("a search ends also when the history changes between two parts and then changes back", async () => {
  const repository = fakeRepository(largeOrdersApi(6_000));
  const { answers } = await open(repository);
  const check = answers["repo.check"];
  answers["repo.check"] = async (input) => {
    Object.assign(repository, { fingerprint: "f1", tips: "t1" });
    return check(input);
  };
  betweenParts(answers, () => Object.assign(repository, { fingerprint: "f2", tips: "t2" }));
  await searchFor("Older change 5900");
  await wait(10_000);
  expect(screen.queryByText(/^Searching/)).toBeNull();
  expect(screen.getByText("1 of 1")).toBeTruthy();
});

test("closing the search stops it before the next part", async () => {
  const { answers, takeRequests } = await open(fakeRepository(largeOrdersApi(12_000)));
  const search = answers["graph.search"];
  const slow = deferred<void>();
  answers["graph.search"] = async (input) => {
    if (input.skip > 0) await slow.promise;
    return search(input);
  };
  takeRequests();
  await searchFor("order");
  expect(takeRequests()).toEqual(["graph.search", "graph.search"]);
  await click(button("Close search"));
  slow.resolve();
  await settle();
  expect(takeRequests()).toEqual([]);
  expect(screen.queryByText(/^Searching/)).toBeNull();
});

test("a search that fails in a later part keeps what it has found", async () => {
  const { answers } = await open(fakeRepository(largeOrdersApi(6_000)));
  const search = answers["graph.search"];
  answers["graph.search"] = async (input) => (input.skip > 0 ? { ok: false, error: offline } : search(input));
  await searchFor("order");
  expect(screen.getByText("1 of 5")).toBeTruthy();
  expect(screen.getByText(/^The search stopped/)).toBeTruthy();
});

test("search marks characters that mean something in a pattern as they are", async () => {
  const repository = fakeRepository(ordersApi());
  const subject = "Fix a.c (x|y) [1-2] $HOME\\n */ {3}^?+";
  repository.commits[0] = { ...repository.commits[0], subject };
  await open(repository);
  for (const query of [subject, "a.c", "(x|y)", "[1-2]", "\\n", "*/", "{3}^?+"]) {
    await searchFor(query);
    expect([...graph().querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([query]);
  }
  await searchFor("a-c");
  expect(graph().querySelector("mark")).toBeNull();
});

test("Enter that ends the composition of a character does not go to the next match", async () => {
  await open(fakeRepository(ordersApi()));
  await searchFor("order");
  fireEvent.keyDown(searchBox(), { key: "Enter", isComposing: true });
  expect(screen.getByText("1 of 5")).toBeTruthy();
  fireEvent.keyDown(searchBox(), { key: "Enter" });
  expect(screen.getByText("2 of 5")).toBeTruthy();
});

test("details that arrive after the history has changed are shown", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const read = answers["commit.details"];
  const slow = deferred<void>();
  answers["commit.details"] = async (input) => slow.promise.then(() => read(input));
  await click(rowOf("Release 2.3.1").querySelector("button")!);
  const commit = { ...repository.commits[0], hash: "new", parents: [], subject: "Newest" };
  Object.assign(repository, { commits: [commit, ...repository.commits], fingerprint: "f2", tips: "t2" });
  await wait(3_000);
  expect(rowOf("Newest")).toBeTruthy();
  slow.resolve();
  await settle();
  expect(within(details()).getByRole("heading", { level: 2 }).textContent).toBe("Release 2.3.1");
  expect(within(details()).getByText("1 file changed")).toBeTruthy();
});

test("tags are compared with the remote that the current branch follows now", async () => {
  const repository = fakeRepository(ordersApi());
  const { state } = repository;
  state.remotes = ["origin", "team"];
  const { answers } = await open(repository);
  const fetchNow = answers["remote.fetch"];
  answers["remote.fetch"] = async (input) =>
    input.remote === "team"
      ? { ok: true, value: { remoteTags: { ok: true, value: { tags: [], truncated: false } } } }
      : fetchNow(input);
  await click(button("Fetch all remotes"));
  expect(tagTexts()).toContain("Tag, same on the remote: v2.3.1");

  const [current, ...others] = state.branches;
  const branches = [{ ...current, upstream: { ...current.upstream!, remote: "team" } }, ...others];
  Object.assign(repository, { state: { ...state, branches }, fingerprint: "f2" });
  await wait(3_000);
  expect(tagTexts()).toContain("Tag, only on this machine: v2.3.1local");

  Object.assign(repository, { state: { ...state, remotes: [] }, fingerprint: "f3" });
  await wait(3_000);
  expect(tagTexts()).toContain("Tag: v2.3.1");
});

test("a refresh that fails for every remote says why and keeps the tags of the one before", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state.remotes = ["mirror", "origin"];
  const { answers } = await open(repository);
  await click(button("Fetch all remotes"));
  answers["remote.fetch"] = async ({ remote }) => ({
    ok: false,
    error: remote === "mirror" ? { code: "timeout", message: "x" } : offline,
  });
  await click(button("Fetch all remotes"));
  const toast = screen.getByText("Could not fetch mirror and origin").closest("[role=status]")!;
  expect(toast.textContent).toContain(`mirror did not answer in time. origin: ${offline.message}`);
  expect(toast.textContent).not.toContain("up to date");
  expect(tagTexts()).toContain("Tag, same on the remote: v2.3.1");
});

test("a refresh that only fails to read the tags does not say that the fetch failed", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const unread = { ok: true as const, value: { remoteTags: { ok: false as const, error: offline } } };
  answers["remote.fetch"] = async () => unread;
  await click(button("Fetch all remotes"));
  const toast = screen.getByText("Could not read the tags of origin").closest("[role=status]")!;
  expect(toast.textContent).toContain(`origin is up to date. ${offline.message}`);

  repository.state.remotes = ["mirror", "origin"];
  repository.fingerprint = "f2";
  await wait(3_000);
  answers["remote.fetch"] = async ({ remote }) => (remote === "mirror" ? { ok: false, error: offline } : unread);
  await click(button("Fetch all remotes"));
  const both = screen.getByText("Could not fetch mirror").closest("[role=status]")!;
  expect(both.textContent).toContain(`mirror: ${offline.message} The tags of origin: ${offline.message}`);
});

test("a refresh on a host names that host", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  const { answers } = await open(repository);
  answers["remote.fetch"] = async () => ({ ok: false, error: { ...offline, code: "auth_failed" } });
  await click(button("Fetch all remotes"));
  expect(screen.getByText("origin refused the sign-in on build-01.")).toBeTruthy();
});

test("a refresh that loses the host says so once and does not try the other remotes", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  repository.state.remotes = ["mirror", "origin"];
  const { answers, takeRequests } = await open(repository);
  answers["remote.fetch"] = async () => ({ ok: false, error: { ...offline, code: "host_unreachable" } });
  takeRequests();
  await click(button("Fetch all remotes"));
  expect(takeRequests().filter((name) => name === "remote.fetch")).toHaveLength(1);
  const toast = screen.getByText("Could not fetch mirror and origin").closest("[role=status]")!;
  expect(toast.textContent!.split("build-01 could not be reached.")).toHaveLength(2);
});

test("search starts again when a branch gets another name", async () => {
  const repository = fakeRepository(ordersApi());
  await open(repository);
  await searchFor("spike");
  expect(screen.getByText("1 of 1")).toBeTruthy();
  const branches = repository.state.branches.map((each) => ({ ...each, name: each.name.replace("spike", "trial") }));
  Object.assign(repository, { state: { ...repository.state, branches }, fingerprint: "f2" });
  await wait(3_000);
  await wait(200);
  expect(screen.getByText("No matches")).toBeTruthy();
});

test("a refresh without a remote says so and still looks for changes", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state.remotes = [];
  const { takeRequests } = await open(repository);
  takeRequests();
  await click(button("Fetch all remotes"));
  expect(takeRequests()).toEqual(["repo.check"]);
  expect(screen.getByText("There is no remote to fetch")).toBeTruthy();
});
