import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PluginRequestInput, PluginRequestOutput } from "orca";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  type AppError,
  type GraphPage,
  type HistoryParent,
  type HistoryRefusal,
  type HistoryResult,
  type HistoryReview,
  type OperationRead,
  type OperationStep,
  type OperationSummary,
  type RepoInfo,
  type Result,
  type StashResult,
} from "../../protocol";
import {
  behindOrdersApi,
  detachedOrdersApi,
  detailsOf,
  emptyOrdersApi,
  largeOrdersApi,
  ordersApi,
  originTags,
  refAnswers,
  refsOrdersApi,
  searchCommits,
  type DevRepository,
  type ServedRepository,
} from "../host/devData";
import { historyAnswers } from "../host/devHistory";
import { designSettings, readOnlySettings, settingsAnswers, type DevSettings } from "../host/devSettings";
import type { FocusedWorkspace, PanelHost, RequestName, ViewSettings } from "../host/types";
import App from "./App";

type Answers = { [K in RequestName]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>> };

/** A repository behind the fake host. A test changes it as Git would, with a new fingerprint and maybe new tips. */
type FakeRepository = ServedRepository;

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = () => undefined;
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
    "workspace.focused": async () => ok({ id: "a", name: "workspace a" }),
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
    // Only the first repository can be changed.
    ...refAnswers(Object.values(repositories)[0]),
    ...settingsAnswers(Object.values(repositories)[0]),
    ...historyAnswers(Object.values(repositories)[0]),
  };
  const requests: { name: RequestName; input: unknown }[] = [];
  const settings: ViewSettings = { showRemoteBranches: true, showTags: true };
  let handler: (workspace: FocusedWorkspace | null) => void = () => undefined;
  let onSettings: () => void = () => undefined;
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
    onSettings(next) {
      onSettings = next;
      return () => {
        onSettings = () => undefined;
      };
    },
    async writeSetting(key, value) {
      settings[key] = value;
      onSettings();
    },
  };
  return {
    host,
    answers,
    /** The names of the requests since the last call. */
    takeRequests: () => requests.splice(0).map(({ name }) => name),
    /** What the requests with this name asked for. */
    inputsOf: (wanted: RequestName) => requests.filter(({ name }) => name === wanted).map(({ input }) => input),
    /** Changes a view setting as the settings screen of Orca does. */
    async setElsewhere(key: keyof ViewSettings, value: boolean) {
      await act(() => host.writeSetting(key, value));
      await settle();
    },
    async focus(id: string | null) {
      await act(async () => handler(id === null ? null : { id, name: `workspace ${id}` }));
      await settle();
    },
    /** Focuses a workspace whose id Orca keeps from the panel. `workspace.focused` answers with it. */
    async focusWithoutId(name: string) {
      await act(async () => handler({ id: null, name }));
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
  expect(within(graph()).getAllByRole("listitem")[0].textContent).toBe("Uncommitted changes (3)Stash…");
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
  expect(screen.getByText("No workspace to show")).toBeTruthy();
});

test("without a workspace from Orca, says so and does not claim that there is no Git repository", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  render(<App host={fake.host} />);
  await fake.focus(null);
  expect(screen.getByText("No workspace to show")).toBeTruthy();
  expect(screen.getByText(/wait until Orca is connected to it, then switch to it again\.$/)).toBeTruthy();
  expect(screen.queryByText(/not a Git repository/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(fake.takeRequests()).toEqual([]);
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

/** What the worker says about the focused workspace. */
const focusedOn = (id: string): PluginRequestOutput<"workspace.focused"> => ({
  ok: true,
  value: { id, name: `workspace ${id}` },
});

test("follows workspaces whose ids only the worker knows, and stays when only a terminal changed", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: fakeRepository(detachedOrdersApi(), "second"),
  });
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  expect(title()).toBe("first");

  fake.takeRequests();
  await fake.focusWithoutId("workspace a");
  expect(fake.takeRequests()).toEqual(["workspace.focused"]);
  expect(title()).toBe("first");

  fake.answers["workspace.focused"] = async () => focusedOn("b");
  await fake.focusWithoutId("workspace b");
  expect(title()).toBe("second");
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
});

test("a terminal that opens during the first load of a workspace without an id does not start it again", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const slow = deferred<Result<RepoInfo>>();
  const openNow = fake.answers["repo.open"];
  fake.answers["repo.open"] = () => slow.promise;
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  await fake.focusWithoutId("workspace a");
  expect(fake.inputsOf("repo.open")).toEqual([{ workspaceId: "a" }]);

  slow.resolve(await openNow({ workspaceId: "a" }));
  await settle();
  expect(title()).toBe("orders-api");
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

type Fake = ReturnType<typeof fakeHost>;
test.each([
  ["a workspace with an id", (fake: Fake) => fake.focus("b"), "Detached at 2e91c05"],
  [
    "another one without an id",
    (fake: Fake) => {
      fake.answers["workspace.focused"] = async () => focusedOn("b");
      return fake.focusWithoutId("workspace b");
    },
    "Detached at 2e91c05",
  ],
  ["none", (fake: Fake) => fake.focus(null), "No workspace to show"],
])("drops the late id of a workspace when the focus has moved to %s", async (_to, move, text) => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: fakeRepository(detachedOrdersApi(), "second"),
  });
  const late = deferred<PluginRequestOutput<"workspace.focused">>();
  fake.answers["workspace.focused"] = () => late.promise;
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  await move(fake);
  expect(screen.getByText(text)).toBeTruthy();

  late.resolve(focusedOn("a"));
  await settle();
  expect(screen.getByText(text)).toBeTruthy();
  expect(fake.inputsOf("repo.open")).not.toContainEqual({ workspaceId: "a" });
});

test.each([
  ["trying again", () => click(button("Try again"))],
  ["the next event", (fake: Fake) => fake.focusWithoutId("workspace a")],
])("a workspace whose id cannot be found out shows the error until %s finds it", async (_how, again) => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: fakeRepository(detachedOrdersApi(), "second"),
  });
  render(<App host={fake.host} />);
  await fake.focus("b");
  const lookUp = fake.answers["workspace.focused"];
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("workspace a");
  expect(screen.getByText(offline.message)).toBeTruthy();
  expect(title()).toBe("workspace a");
  expect(screen.queryByText("This workspace is not a Git repository")).toBeNull();
  // The workspace before is not looked at any more.
  fake.takeRequests();
  await wait(30_000);
  expect(fake.takeRequests()).toEqual([]);

  fake.answers["workspace.focused"] = lookUp;
  await again(fake);
  expect(title()).toBe("first");
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("events during a slow retry after a failure do not start it again, and keep the failure on screen", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const openNow = fake.answers["repo.open"];
  fake.answers["repo.open"] = async () => ({ ok: false, error: offline });
  render(<App host={fake.host} />);
  await fake.focus("a");
  expect(screen.getByText(offline.message)).toBeTruthy();

  const slow = deferred<Result<RepoInfo>>();
  fake.answers["repo.open"] = () => slow.promise;
  fake.takeRequests();
  await fake.focus("a");
  await fake.focus("a");
  expect(fake.takeRequests()).toEqual(["repo.open"]);
  expect(screen.getByText(offline.message)).toBeTruthy();

  // The next event may try again once this one has failed too, here only after the repository was found.
  const slowState = deferred<PluginRequestOutput<"repo.state">>();
  const stateNow = fake.answers["repo.state"];
  fake.answers["repo.state"] = () => slowState.promise;
  slow.resolve(await openNow({ workspaceId: "a" }));
  await settle();
  expect(screen.getByText(offline.message)).toBeTruthy();
  slowState.resolve({ ok: false, error: offline });
  await settle();
  Object.assign(fake.answers, { "repo.open": openNow, "repo.state": stateNow });
  await fake.focus("a");
  expect(title()).toBe("orders-api");
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("a failed id lookup for the open workspace keeps the screen and its checks, and says so", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  const scroller = graph();

  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("workspace a");
  expect(graph()).toBe(scroller);
  expect(screen.getByRole("status").textContent).toContain(offline.message);

  fake.takeRequests();
  await wait(3_000);
  expect(fake.takeRequests()).toEqual(["repo.check"]);
  expect(graph()).toBe(scroller);
  expect(screen.queryByText(offline.message, { exact: false })).toBeNull();
});

test("a renamed workspace is still the open one when a later id lookup fails", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  const scroller = graph();
  fake.answers["workspace.focused"] = async () => ({ ok: true, value: { id: "a", name: "renamed" } });
  await fake.focusWithoutId("renamed");

  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("renamed");
  expect(graph()).toBe(scroller);
  expect(screen.getByRole("status").textContent).toContain(offline.message);
});

test.each([
  ["the first load", null, () => screen.getByRole("main", { name: "Loading commits" })],
  ["a retry after a failure", offline, () => screen.getByText(offline.message)],
])("a failed id lookup during %s does not stop that", async (_when, failure, before) => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const openNow = fake.answers["repo.open"];
  render(<App host={fake.host} />);
  if (failure) {
    fake.answers["repo.open"] = async () => ({ ok: false, error: failure });
    await fake.focusWithoutId("workspace a");
  }
  const slow = deferred<Result<RepoInfo>>();
  fake.answers["repo.open"] = () => slow.promise;
  await fake.focusWithoutId("workspace a");

  const lookupError: AppError = { code: "git_failed", message: "Orca did not say which workspace is focused." };
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: lookupError });
  await fake.focusWithoutId("workspace a");
  expect(before()).toBeTruthy();
  expect(screen.queryByText(lookupError.message)).toBeNull();

  slow.resolve(await openNow({ workspaceId: "a" }));
  await settle();
  expect(title()).toBe("orders-api");
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("a workspace without an id that follows none shows that it loads while its id is looked up", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const slow = deferred<PluginRequestOutput<"workspace.focused">>();
  fake.answers["workspace.focused"] = () => slow.promise;
  render(<App host={fake.host} />);
  await fake.focus(null);
  expect(screen.getByText("No workspace to show")).toBeTruthy();

  await fake.focusWithoutId("workspace a");
  expect(screen.queryByText("No workspace to show")).toBeNull();
  expect(screen.getByRole("main", { name: "Loading commits" })).toBeTruthy();
  slow.resolve(focusedOn("a"));
  await settle();
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test("closing the panel while an id is looked up opens nothing", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const late = deferred<PluginRequestOutput<"workspace.focused">>();
  fake.answers["workspace.focused"] = () => late.promise;
  const { unmount } = render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  expect(fake.takeRequests()).toEqual(["workspace.focused"]);

  unmount();
  late.resolve(focusedOn("a"));
  await wait(30_000);
  expect(fake.takeRequests()).toEqual([]);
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
  expect(within(graph()).getAllByRole("listitem")[0].textContent).toContain("Uncommitted changes (3)");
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
  expect(within(graph()).getAllByRole("listitem")[0].textContent).toContain("Uncommitted changes (5)");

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
  expect(screen.getByText("The graph starts with the first commit on main. Settings are ready to use.")).toBeTruthy();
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

const unreachable: AppError = { code: "host_unreachable", message: "The server did not answer.", host: "build-01" };

test("events after a host could not be reached try it again as rarely as the checks do", async () => {
  const { focus, inputsOf } = await openFailing(unreachable);
  const tries = [0];
  for (let second = 1; second <= 150; second++) {
    await wait(1_000);
    await focus("a");
    if (inputsOf("repo.open").length > tries.length) tries.push(second);
  }
  expect(tries).toEqual([0, 20, 60, 140]);
  expect(inputsOf("repo.open")).toHaveLength(4);
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
});

test("an event that came too early is made up for, until the host answers", async () => {
  const { focus, recover, takeRequests } = await openFailing(unreachable);
  await wait(5_000);
  takeRequests();
  await focus("a");
  await wait(14_999);
  expect(takeRequests()).toEqual([]);
  await wait(1);
  expect(takeRequests()).toEqual(["repo.open"]);
  // No other event comes.
  recover();
  await wait(39_999);
  expect(takeRequests()).toEqual([]);
  await wait(1);
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

/** Two workspaces. Opening `a` answers whatever `answerA` holds, and `b` always opens. */
function fakeHostWithFailing(answerA: () => Promise<Result<RepoInfo>>) {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: fakeRepository(detachedOrdersApi(), "second"),
  });
  const openNow = fake.answers["repo.open"];
  const setAnswer = (answer: () => Promise<Result<RepoInfo>>) => {
    fake.answers["repo.open"] = (input) => (input.workspaceId === "a" ? answer() : openNow(input));
  };
  setAnswer(answerA);
  render(<App host={fake.host} />);
  return {
    ...fake,
    setAnswer,
    openA: () => openNow({ workspaceId: "a" }),
    /** How often `a` was opened so far. */
    triesOfA: () => fake.inputsOf("repo.open").filter((input) => JSON.stringify(input).includes('"a"')).length,
  };
}
const failUnreachable = async (): Promise<Result<RepoInfo>> => ({ ok: false, error: unreachable });

test("a way to another workspace and back does not try an unreachable host again too early", async () => {
  const { focus, openA, setAnswer, triesOfA } = fakeHostWithFailing(failUnreachable);
  await focus("a");
  for (let round = 0; round < 3; round++) {
    await focus("b");
    expect(title()).toBe("second");
    await focus("a");
    expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  }
  expect(triesOfA()).toBe(1);

  setAnswer(openA);
  await wait(20_000);
  expect(triesOfA()).toBe(2);
  expect(title()).toBe("first");
});

test("an event while the host is being tried is made up for, again and again, at most 5 minutes apart", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const slow = deferred<Result<RepoInfo>>();
  fake.answers["repo.open"] = () => slow.promise;
  render(<App host={fake.host} />);
  await fake.focus("a");
  await fake.focus("a");
  fake.answers["repo.open"] = async () => ({ ok: false, error: unreachable });
  slow.resolve({ ok: false, error: unreachable });
  await settle();

  // No other event comes.
  const pauses: number[] = [];
  for (let pause = 10; pauses.length < 6 && pause <= 400; pause += 10) {
    const before = fake.inputsOf("repo.open").length;
    await wait(10_000);
    if (fake.inputsOf("repo.open").length === before) continue;
    pauses.push(pause);
    pause = 0;
  }
  expect(pauses).toEqual([20, 40, 80, 160, 300, 300]);
});

test("overlapping tries that fail after the focus has moved on count as one failure", async () => {
  const tries = [deferred<Result<RepoInfo>>(), deferred<Result<RepoInfo>>()];
  const { focus, setAnswer, triesOfA } = fakeHostWithFailing(() => tries[0].promise);
  await focus("a");
  await focus("b");
  setAnswer(() => tries[1].promise);
  await focus("a");
  await focus("b");
  expect(triesOfA()).toBe(2);
  for (const slow of tries) slow.resolve({ ok: false, error: unreachable });
  await settle();
  expect(title()).toBe("second");

  setAnswer(failUnreachable);
  await focus("a");
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  await wait(19_999);
  expect(triesOfA()).toBe(2);
  await wait(1);
  expect(triesOfA()).toBe(3);
});

test.each<[string, AppError | null]>([
  ["a success", null],
  ["a folder without Git", { code: "not_a_repo", message: "This workspace is not in a Git repository." }],
  ["a failure of Git", offline],
])("%s ends the pending try of an unreachable host and forgets its failures", async (_what, error) => {
  const { focus, openA, setAnswer, triesOfA } = fakeHostWithFailing(failUnreachable);
  await focus("a");
  await focus("a");
  await wait(20_000);
  expect(triesOfA()).toBe(2);
  // The next try is now 40 seconds away, but the user does not have to wait.
  setAnswer(error ? async () => ({ ok: false, error }) : openA);
  await click(button("Try again"));
  expect(triesOfA()).toBe(3);
  expect(screen.queryByText("Could not reach build-01")).toBeNull();
  await wait(60_000);
  expect(triesOfA()).toBe(3);

  setAnswer(failUnreachable);
  await focus("b");
  await focus("a");
  expect(triesOfA()).toBe(4);
  await focus("a");
  await wait(19_999);
  expect(triesOfA()).toBe(4);
  await wait(1);
  expect(triesOfA()).toBe(5);
});

test("a workspace without an id waits for its unreachable host too, also when its id lookup fails", async () => {
  const fake = fakeHostWithFailing(failUnreachable);
  await fake.focusWithoutId("workspace a");
  fake.takeRequests();
  await fake.focusWithoutId("workspace a");
  await wait(5_000);
  const lookUp = fake.answers["workspace.focused"];
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("workspace a");
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  expect(screen.queryByText(offline.message)).toBeNull();
  await wait(14_999);
  expect(fake.takeRequests()).toEqual(["workspace.focused", "workspace.focused"]);
  // The interval is over, but which workspace is focused is still not known.
  await wait(1);
  expect(fake.takeRequests()).toEqual(["workspace.focused"]);
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  fake.answers["workspace.focused"] = lookUp;
  await wait(20_000);
  expect(fake.takeRequests()).toEqual(["workspace.focused", "repo.open"]);
});

test("an event while trying again looks up the id does not take the try away", async () => {
  const fake = fakeHostWithFailing(failUnreachable);
  await fake.focusWithoutId("workspace a");
  const slow = deferred<PluginRequestOutput<"workspace.focused">>();
  fake.answers["workspace.focused"] = () => slow.promise;
  await click(button("Try again"));
  await fake.focusWithoutId("workspace a");
  slow.resolve(focusedOn("a"));
  await settle();
  expect(fake.triesOfA()).toBe(2);
});

test("trying again without an answer to the id lookup does not start tries of its own", async () => {
  const fake = fakeHostWithFailing(failUnreachable);
  await fake.focusWithoutId("workspace a");
  const lookUp = fake.answers["workspace.focused"];
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await click(button("Try again"));
  fake.answers["workspace.focused"] = lookUp;
  await wait(60_000);
  expect(fake.triesOfA()).toBe(1);
});

test.each([
  ["the pending try", () => wait(20_000)],
  ["trying again", () => click(button("Try again"))],
])("%s never opens a workspace that only has the name of the focused one", async (_how, again) => {
  const fake = fakeHostWithFailing(failUnreachable);
  await fake.focus("a");
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  // This is `b`, which has the same name.
  await fake.focusWithoutId("workspace a");
  await again();
  expect(fake.triesOfA()).toBe(1);
  expect(fake.inputsOf("workspace.focused")).toHaveLength(2);
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();

  fake.answers["workspace.focused"] = async () => ({ ok: true, value: { id: "b", name: "workspace a" } });
  await again();
  expect(title()).toBe("second");
  expect(fake.triesOfA()).toBe(1);
});

test("trying again after a failed id lookup does not wait for the unreachable host, and counts as a try", async () => {
  const fake = fakeHostWithFailing(failUnreachable);
  await fake.focusWithoutId("workspace a");
  await fake.focus("b");
  const lookUp = fake.answers["workspace.focused"];
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("workspace a");
  expect(screen.getByText(offline.message)).toBeTruthy();
  expect(fake.triesOfA()).toBe(1);

  fake.answers["workspace.focused"] = lookUp;
  await click(button("Try again"));
  expect(fake.triesOfA()).toBe(2);
  expect(screen.getByText("Could not reach build-01")).toBeTruthy();
  await fake.focusWithoutId("workspace a");
  await wait(39_999);
  expect(fake.triesOfA()).toBe(2);
  await wait(1);
  expect(fake.triesOfA()).toBe(3);
});

test("the pending try of an unreachable host waits until the page is visible", async () => {
  const { focus, recover, takeRequests } = await openFailing(unreachable);
  await focus("a");
  takeRequests();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await wait(120_000);
  expect(takeRequests()).toEqual([]);
  visibility.mockReturnValue("visible");
  recover();
  await wait(20_000);
  expect(rowOf("Release 2.3.1")).toBeTruthy();
});

test.each([
  ["before the pending try of an unreachable host", true],
  ["while an unreachable host is being tried", false],
])("closing the panel %s ends the tries", async (_when, failsBefore) => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  const slow = deferred<Result<RepoInfo>>();
  fake.answers["repo.open"] = () => slow.promise;
  const { unmount } = render(<App host={fake.host} />);
  await fake.focus("a");
  await fake.focus("a");
  const fail = async () => {
    slow.resolve({ ok: false, error: unreachable });
    await settle();
  };
  if (failsBefore) await fail();
  unmount();
  if (!failsBefore) await fail();
  await wait(60_000);
  expect(fake.takeRequests()).toEqual(["repo.open"]);
});

test("a try that fails after a way to another workspace and back moves the pending one", async () => {
  const { focus, setAnswer, triesOfA } = fakeHostWithFailing(failUnreachable);
  await focus("a");
  await wait(15_000);
  const slow = deferred<Result<RepoInfo>>();
  setAnswer(() => slow.promise);
  await click(button("Try again"));
  await focus("b");
  await focus("a");
  await wait(4_000);
  slow.resolve({ ok: false, error: unreachable });
  await settle();
  setAnswer(failUnreachable);
  // The second failure in a row, so the next try is 40 seconds away.
  await wait(39_999);
  expect(triesOfA()).toBe(2);
  await wait(1);
  expect(triesOfA()).toBe(3);
});

test("a try that fails after a later one has worked does not count", async () => {
  const slow = deferred<Result<RepoInfo>>();
  const { focus, openA, setAnswer } = fakeHostWithFailing(() => slow.promise);
  await focus("a");
  await focus("b");
  setAnswer(openA);
  await focus("a");
  expect(title()).toBe("first");
  slow.resolve({ ok: false, error: unreachable });
  await settle();
  await focus("b");
  await focus("a");
  expect(screen.queryByText("Could not reach build-01")).toBeNull();
  expect(title()).toBe("first");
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

// Branches and tags

const labelOf = (name: string) => within(graph()).getByText(name).closest<HTMLElement>(".label")!;
const menuTexts = () => screen.getAllByRole("menuitem").map(({ textContent }) => textContent);
const dialog = () => screen.getByRole("dialog");
const heading = () => within(dialog()).getByRole("heading", { level: 2 }).textContent;
const full = (short: string) => short.padEnd(40, "0");

function type(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

/** Opens the menu of a label or a row, and chooses `item` in it. */
async function choose(element: HTMLElement, item: string | RegExp): Promise<void> {
  fireEvent.contextMenu(element);
  await click(screen.getByRole("menuitem", { name: item }));
}

/** Answers the next request `name` with `error`, and later ones as before. Collects the inputs. */
function failOnce(
  answers: Answers,
  name:
    | "ref.delete"
    | "branch.create"
    | "branch.rename"
    | "branch.update"
    | "head.switch"
    | "worktree.open"
    | "tag.create"
    | "ref.push"
    | "branch.forcePush"
    | "settings.read",
  error: AppError | null,
): unknown[] {
  const inputs: unknown[] = [];
  const target: Record<string, (input: never) => Promise<unknown>> = answers;
  const answer = target[name];
  let isFirst = true;
  target[name] = async (input: never) => {
    inputs.push(input);
    const fails = isFirst && error;
    isFirst = false;
    return fails ? { ok: false, error } : answer(input);
  };
  return inputs;
}

test("a right click opens the menu of a commit, a branch, a remote branch and a tag", async () => {
  await open(fakeRepository(ordersApi()));
  fireEvent.contextMenu(rowOf("Add delivery attempt table").querySelector("button")!);
  expect(screen.getByRole("menu", { name: "Actions for 41d0b7a" })).toBeTruthy();
  expect(menuTexts()).toEqual([
    "Create branch…",
    "Create tag…",
    "Check out commit…",
    "Cherry-pick…",
    "Revert…",
    "Merge into current branchAlready in it",
    "Rebase current branch onto thisAlready on top of it",
    "Copy hash",
  ]);
  fireEvent.contextMenu(labelOf("fix/order-total"));
  expect(screen.getByRole("menu", { name: "Actions for fix/order-total" })).toBeTruthy();
  expect(menuTexts()).toEqual([
    "Push to originNo checkout needed",
    "UpdateIt has no upstream branch",
    "Set upstream…",
    "Switch to this branchOpen in another worktree",
    "Merge into current branch…",
    "Rebase current branch onto this…",
    "Create branch from here…",
    "Rename…",
    "Delete…",
  ]);
  fireEvent.contextMenu(labelOf("origin/main"));
  expect(menuTexts()).toEqual([
    "Switch to this branchCreates a local branch if there is none",
    "Merge into current branchAlready in it",
    "Rebase current branch onto thisAlready on top of it",
    "Create branch from here…",
    "Delete from origin…",
  ]);
  fireEvent.contextMenu(labelOf("v2.3.1"));
  expect(menuTexts()).toEqual([
    "Push to originOnly this tag",
    "Check out tag…",
    "Merge into current branchAlready in it",
    "Rebase current branch onto thisAlready on top of it",
    "Create branch from here…",
    "Delete…",
  ]);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
});

test("the label of a detached HEAD has the menu of its commit, and no button in the details", async () => {
  await open(fakeRepository(detachedOrdersApi()));
  fireEvent.contextMenu(labelOf("HEAD"));
  expect(screen.getByRole("menu", { name: "Actions for 2e91c05" })).toBeTruthy();
  await click(rowOf("Return 409 on duplicate order keys").querySelector("button")!);
  expect(screen.queryByRole("button", { name: "More actions for HEAD" })).toBeNull();
  expect(button("More actions for v2.4.0-rc.1")).toBeTruthy();
});

test("the menu works with the keyboard and gives the focus back", async () => {
  await open(fakeRepository(ordersApi()));
  const row = rowOf("Add delivery attempt table").querySelector("button")!;
  row.focus();
  fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  const focused = () => document.activeElement?.textContent;
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  expect(focused()).toBe("Create branch…");
  press("ArrowUp");
  expect(focused()).toBe("Copy hash");
  press("ArrowDown");
  press("ArrowDown");
  expect(focused()).toBe("Create tag…");
  press("End");
  press("Home");
  expect(focused()).toBe("Create branch…");
  press("Escape");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(row);
});

test("creating a branch tells about taken and refused names in place, then shows the new label", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "branch.create", null);
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create branch…");
  expect(within(dialog()).getByText("Page orders by cursor")).toBeTruthy();
  const create = within(dialog()).getByRole("button", { name: "Create" });
  await click(create);
  type("Name", "develop");
  expect(screen.getByText("A branch named develop already exists.")).toBeTruthy();
  await click(create);
  expect(inputs).toEqual([]);

  type("Name", "a b");
  await click(create);
  expect(screen.getByText("Git does not allow this name for a branch.")).toBeTruthy();
  expect(create.getAttribute("aria-disabled")).toBe("true");
  type("Name", " cursor ");
  await click(create);
  expect(inputs.at(-1)).toEqual({ workspaceId: "a", name: "cursor", commit: full("a1160fe") });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Created branch cursor")).toBeTruthy();
  expect(within(rowOf("Page orders by cursor")).getByText("cursor")).toBeTruthy();
});

test("the details create a tag with a message, and Git's refusal is shown with its output", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const error = { ...offline, message: "Git could not sign the tag.", detail: "error: gpg failed" };
  const inputs = failOnce(answers, "tag.create", error);
  await click(rowOf("Page orders by cursor").querySelector("button")!);
  await click(within(details()).getByRole("button", { name: "Tag…" }));
  type("Name", "v3");
  type("Message (optional)", "Third\n");
  await click(within(dialog()).getByRole("button", { name: "Create" }));
  expect(inputs).toEqual([{ workspaceId: "a", name: "v3", commit: full("a1160fe"), message: "Third" }]);
  expect(heading()).toBe("Could not create v3");
  expect(within(dialog()).getByText("Git could not sign the tag.")).toBeTruthy();
  expect(within(dialog()).getByText("error: gpg failed")).toBeTruthy();
  await click(button("Close"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("renaming says that the remote branch keeps its name", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "branch.rename", null);
  await choose(labelOf("hotfix/mask-tokens"), "Rename…");
  expect(within(dialog()).getByText(/^origin\/hotfix\/mask-tokens keeps its name/)).toBeTruthy();
  await click(within(dialog()).getByRole("button", { name: "Rename" }));
  expect(inputs).toEqual([]);
  type("New name", "hotfix/redact");
  await click(within(dialog()).getByRole("button", { name: "Rename" }));
  expect(inputs).toEqual([{ workspaceId: "a", name: "hotfix/mask-tokens", newName: "hotfix/redact" }]);
  expect(labelOf("hotfix/redact")).toBeTruthy();
});

test("a branch with commits of its own is deleted only after they were shown", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("hotfix/mask-tokens"), "Delete…");
  await click(button("Delete…"));
  expect(heading()).toBe("1 commit is only on this branch");
  expect(within(dialog()).getByText("Mask tokens in request logs")).toBeTruthy();
  expect(document.activeElement).toBe(button("Cancel"));
  expect(inputs).toEqual([]);
  await click(button("Delete branch and commit"));
  const local = { name: "hotfix/mask-tokens", objectId: full("3bb7d29") };
  expect(inputs).toEqual([{ workspaceId: "a", kind: "branch", local, remote: null }]);
  expect(screen.getByText("Deleted hotfix/mask-tokens")).toBeTruthy();
  expect(within(graph()).queryByText("Mask tokens in request logs")).toBeNull();
});

test("a branch without commits of its own goes at once, and more than 100 are counted", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  await choose(labelOf("main"), "Delete…");
  await click(button("Delete…"));
  expect(screen.getByText("Deleted main")).toBeTruthy();

  const commit = { hash: "1", subject: "One", author: "Ada" };
  answers["branch.lost"] = async () => ({ ok: true, value: { commits: [commit], total: 1_201 } });
  await choose(labelOf("develop"), "Delete…");
  await click(button("Delete…"));
  expect(heading()).toBe("1,201 commits are only on this branch");
  expect(screen.getByText("and 1,200 more")).toBeTruthy();
});

test("cancelling while the commits are being read deletes nothing", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const late = deferred<PluginRequestOutput<"branch.lost">>();
  answers["branch.lost"] = () => late.promise;
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("main"), "Delete…");
  await click(button("Delete…"));
  await click(button("Cancel"));
  expect(screen.queryByRole("dialog")).toBeNull();
  late.resolve({ ok: true, value: { commits: [], total: 0 } });
  await settle();
  expect(inputs).toEqual([]);
});

test("a branch in use can only be deleted from the remote", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("fix/order-total"), "Delete…");
  expect(within(dialog()).getByText(/^Checked out in \/code\/orders-api-totals\./)).toBeTruthy();
  await click(button("Close"));

  await choose(labelOf("feature/webhook-retry"), "Delete…");
  const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>("radio", { name });
  expect(radio(/^This machine only/).disabled).toBe(true);
  expect(radio(/^Both/).disabled).toBe(true);
  expect(radio(/^origin only/).checked).toBe(true);
  await click(button("Delete…"));
  expect(heading()).toBe("Delete this branch from origin?");
  expect(within(dialog()).getByText("Extract the webhook sender")).toBeTruthy();
  expect(inputs).toEqual([]);
  await click(button("Delete from origin"));
  const remote = { remote: "origin", name: "feature/webhook-retry", objectId: full("7ac4410") };
  expect(inputs).toEqual([{ workspaceId: "a", kind: "branch", local: null, remote }]);
});

test("a remote that changed is reviewed again, and then the new commit is the one to delete", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers, takeRequests } = await open(repository);
  const stale: AppError = { code: "lease_stale", message: "develop has changed on origin. Nothing was deleted." };
  const inputs = failOnce(answers, "ref.delete", stale);
  await choose(labelOf("develop"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete…"));
  await click(button("Delete from origin and here"));
  expect(heading()).toBe("develop changed while you were reviewing");

  const pushed = full("41d0b7a");
  const remoteBranches = repository.state.remoteBranches.map((each) =>
    each.branch === "develop" ? { ...each, commit: pushed } : each,
  );
  Object.assign(repository, { state: { ...repository.state, remoteBranches }, fingerprint: "f2" });
  takeRequests();
  await click(button("Review again"));
  expect(takeRequests()).toEqual(expect.arrayContaining(["remote.fetch", "repo.state"]));
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete…"));
  expect(within(dialog()).getByText("Add delivery attempt table")).toBeTruthy();
  await click(button("Delete from origin and here"));
  expect(inputs).toEqual([
    expect.objectContaining({ remote: { remote: "origin", name: "develop", objectId: full("c8e52f1") } }),
    expect.objectContaining({
      local: { name: "develop", objectId: full("c8e52f1") },
      remote: { remote: "origin", name: "develop", objectId: pushed },
    }),
  ]);
  expect(screen.getByText("Deleted develop here and from origin")).toBeTruthy();
});

test("the dialog keeps the commit that it showed when the graph changes behind it", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("origin/feature/webhook-retry"), "Delete from origin…");
  const remoteBranches = repository.state.remoteBranches.map((each) => ({ ...each, commit: full("9f3c1e2") }));
  Object.assign(repository, { state: { ...repository.state, remoteBranches }, fingerprint: "f2" });
  await wait(3_000);
  expect(within(dialog()).getByText("7ac4410")).toBeTruthy();
  await click(button("Delete from origin"));
  expect(inputs).toEqual([expect.objectContaining({ remote: expect.objectContaining({ objectId: full("7ac4410") }) })]);
});

test("the dialog tells what a deletion did not do", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const deleteFromOrigin = async () => {
    await choose(labelOf("origin/main"), "Delete from origin…");
    await click(button("Delete from origin"));
  };
  answers["ref.delete"] = async () => ({ ok: true, value: { kind: "notOnRemote" } });
  await deleteFromOrigin();
  expect(heading()).toBe("origin does not have main");
  takeRequests();
  await click(button("Refresh"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(takeRequests()).toContain("remote.fetch");

  const rejected: AppError = {
    code: "push_rejected_remote",
    message: "origin did not accept it.",
    detail: "protected",
  };
  answers["ref.delete"] = async () => ({ ok: false, error: rejected });
  await deleteFromOrigin();
  expect(heading()).toBe("Could not delete main from origin");
  expect(within(dialog()).getByText("protected")).toBeTruthy();
  await click(button("Close"));

  answers["ref.delete"] = async () => ({ ok: true, value: { kind: "keptHere", error: offline } });
  await deleteFromOrigin();
  expect(heading()).toBe("origin deleted main, but this machine did not");
  await click(button("Close"));
});

test("a change that nobody saw end is not called a failure, and the state is read again", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const lost: AppError = { code: "host_unreachable", message: "The SSH connection was lost.", unsettled: true };
  failOnce(answers, "ref.delete", lost);
  await choose(labelOf("origin/main"), "Delete from origin…");
  takeRequests();
  await click(button("Delete from origin"));
  expect(heading()).toBe("The result is not known");
  expect(within(dialog()).getByText(/Git may still have deleted main from origin/)).toBeTruthy();
  expect(takeRequests()).toEqual(["branch.lost", "ref.delete", "repo.check"]);
  await click(button("Close"));

  // The same when the worker itself does not answer.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  answers["branch.create"] = () => Promise.reject(new Error("timeout"));
  await choose(labelOf("origin/main"), "Create branch from here…");
  type("Name", "new");
  await click(within(dialog()).getByRole("button", { name: "Create" }));
  expect(heading()).toBe("The result is not known");
});

test("a tag whose remote side is not known is read first, and shown when it differs", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("v2.3.0"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  takeRequests();
  await click(button("Delete tag"));
  expect(takeRequests()).toEqual(["remote.tag"]);
  expect(screen.getByRole("alert").textContent).toBe("The tag on origin is not the same as here: 62cc0e4.");
  expect(inputs).toEqual([]);
  await click(button("Delete tag"));
  const local = { name: "v2.3.0", objectId: full("d7719ab") };
  const remote = { remote: "origin", name: "v2.3.0", objectId: full("62cc0e4") };
  expect(inputs).toEqual([{ workspaceId: "a", kind: "tag", local, remote }]);

  // The same tag on both sides needs no second look.
  await choose(labelOf("v2.3.1"), "Delete…");
  await click(screen.getByRole("radio", { name: /^origin only/ }));
  await click(button("Delete tag"));
  expect(inputs.at(-1)).toMatchObject({ local: null, remote: { objectId: full("e64f7d8") } });
});

test("a tag that is only here is deleted here", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  await click(button("Fetch all remotes"));
  await choose(labelOf("v2.4.0-rc.1"), "Delete…");
  expect(screen.queryByRole("radio")).toBeNull();
  expect(within(dialog()).getByText(/^v2\.4\.0-rc\.1 is not on origin/)).toBeTruthy();
  await click(button("Delete tag"));
  expect(inputs).toEqual([expect.objectContaining({ kind: "tag", remote: null })]);
});

test("another workspace closes the dialog, and a change that still runs reports its end", async () => {
  const repository = fakeRepository(ordersApi());
  // Another worktree of the same repository.
  const fake = fakeHost({ a: repository, b: repository });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await choose(labelOf("origin/main"), "Delete from origin…");
  await fake.focus("b");
  expect(screen.queryByRole("dialog")).toBeNull();

  const late = deferred<PluginRequestOutput<"ref.delete">>();
  fake.answers["ref.delete"] = () => late.promise;
  await choose(labelOf("origin/main"), "Delete from origin…");
  await click(button("Delete from origin"));
  // It runs, so Cancel would promise too much.
  await click(button("Cancel"));
  expect(dialog()).toBeTruthy();
  await fake.focus("a");
  expect(screen.queryByRole("dialog")).toBeNull();
  late.resolve({ ok: false, error: { ...offline, message: "It is protected." } });
  await settle();
  const toast = screen.getByText("Could not delete main from origin").closest("[role=status]")!;
  expect(toast.textContent).toContain("It is protected.");
});

test("the hash is copied from the menu, or the message says why not", async () => {
  await open(fakeRepository(ordersApi()));
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const row = rowOf("Page orders by cursor").querySelector("button")!;
  await choose(row, "Copy hash");
  expect(writeText).toHaveBeenCalledWith(full("a1160fe"));
  expect(screen.getByText("Copied a1160fe")).toBeTruthy();
  await choose(row, "Copy hash");
  expect(screen.getByText("Could not copy the hash")).toBeTruthy();
  Reflect.deleteProperty(navigator, "clipboard");
});

test("a review that fails can be tried again, and ends when there is nothing left to delete", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const inputs = failOnce(answers, "ref.delete", { code: "lease_stale", message: "It has changed." });
  await choose(labelOf("origin/feature/webhook-retry"), "Delete from origin…");
  await click(button("Delete from origin"));
  const fetched = answers["remote.fetch"];
  answers["remote.fetch"] = async () => ({ ok: false, error: { ...offline, detail: "no route" } });
  await click(button("Review again"));
  expect(heading()).toBe("Could not review again");
  expect(within(dialog()).getByText("no route")).toBeTruthy();

  answers["remote.fetch"] = fetched;
  const state = { ...repository.state, remoteBranches: [], remoteBranchesTruncated: true };
  Object.assign(repository, { state, fingerprint: "f2" });
  await click(button("Review again"));
  expect(dialog().textContent).toContain("too many branches or tags");
  Object.assign(repository, { state: { ...state, remoteBranchesTruncated: false }, fingerprint: "f3" });
  await click(button("Review again"));
  expect(heading()).toBe("origin/feature/webhook-retry does not exist anymore");
  expect(button("Close")).toBeTruthy();
  expect(inputs).toHaveLength(1);
});

test("a local branch that moved is reviewed with its new commit and its new list", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const inputs = failOnce(answers, "ref.delete", null);
  const asked: PluginRequestInput<"branch.lost">[] = [];
  const lost = answers["branch.lost"];
  answers["branch.lost"] = async (input) => {
    asked.push(input);
    return asked.length === 1 ? { ok: false, error: { code: "lease_stale", message: "It has moved." } } : lost(input);
  };
  await choose(labelOf("hotfix/mask-tokens"), "Delete…");
  await click(button("Delete…"));
  expect(heading()).toBe("hotfix/mask-tokens changed while you were reviewing");
  const moved = full("a1160fe");
  const branches = repository.state.branches.map((each) =>
    each.name === "hotfix/mask-tokens" ? { ...each, commit: moved } : each,
  );
  Object.assign(repository, { state: { ...repository.state, branches }, fingerprint: "f2" });
  await click(button("Review again"));
  expect(inputs).toEqual([]);
  await click(button("Delete…"));
  expect(asked.map(({ local }) => local?.objectId)).toEqual([full("3bb7d29"), moved]);
});

test("another choice while the commits are being read does not end in the deletion of the first one", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  const late = deferred<PluginRequestOutput<"branch.lost">>();
  answers["branch.lost"] = () => late.promise;
  await choose(labelOf("develop"), "Delete…");
  await click(button("Delete…"));
  const onlyRemote = screen.getByRole<HTMLInputElement>("radio", { name: /^origin only/ });
  if (!onlyRemote.disabled) await click(onlyRemote);
  const wantsLocalKept = onlyRemote.checked;
  late.resolve({ ok: true, value: { commits: [], total: 0 } });
  await settle();
  // Whoever chose "origin only" was told that the local branch stays.
  expect(inputs).toEqual(wantsLocalKept ? [] : [expect.objectContaining({ remote: null })]);
});

test("the commits shown before both go are those that both lose, also when that was chosen late", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const commits = ["Only on develop", "Also on origin"].map((subject, index) => ({
    hash: full(`c8e52f${index}`),
    subject,
    author: "Ada",
  }));
  let reading = deferred<void>();
  answers["branch.lost"] = async ({ remoteBranch }) => {
    await reading.promise;
    const lost = commits.slice(0, remoteBranch ? 2 : 1);
    return { ok: true, value: { commits: lost, total: lost.length } };
  };
  await choose(labelOf("develop"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete…"));
  reading.resolve();
  await settle();
  expect(within(dialog()).getByText("This leaves 2 commits without a name.")).toBeTruthy();
  expect(within(dialog()).getByText("Also on origin")).toBeTruthy();
  await click(button("Cancel"));

  reading = deferred<void>();
  await choose(labelOf("develop"), "Delete…");
  await click(button("Delete…"));
  const both = screen.getByRole<HTMLInputElement>("radio", { name: /^Both/ });
  if (!both.disabled) await click(both);
  reading.resolve();
  await settle();
  // Never the button for both above the list for one.
  if (screen.queryByRole("button", { name: "Delete from origin and here" })) {
    expect(within(dialog()).queryByText("Also on origin")).toBeTruthy();
  }
});

test("another choice while the tag is read from the remote is the one that counts", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  const late = deferred<PluginRequestOutput<"remote.tag">>();
  answers["remote.tag"] = () => late.promise;
  await choose(labelOf("v2.3.1"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete tag"));
  const here = screen.getByRole<HTMLInputElement>("radio", { name: /^This machine only/ });
  if (!here.disabled) await click(here);
  const wantsRemoteKept = here.checked;
  late.resolve({ ok: true, value: { objectId: full("e64f7d8") } });
  await settle();
  const touchesRemote = expect.objectContaining({ remote: expect.anything() });
  if (wantsRemoteKept) expect(inputs).not.toContainEqual(touchesRemote);
  else expect(inputs).toEqual([touchesRemote]);
});

test("a tag that the remote cannot tell about, or does not have, is not deleted here either", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  const deleteBoth = async () => {
    await choose(labelOf("v2.3.1"), "Delete…");
    await click(screen.getByRole("radio", { name: /^Both/ }));
    await click(button("Delete tag"));
  };
  answers["remote.tag"] = async () => ({ ok: false, error: offline });
  await deleteBoth();
  expect(heading()).toBe("Could not read the tag on origin");
  expect(within(dialog()).getByText(/Nothing was deleted\./)).toBeTruthy();
  await click(button("Close"));
  answers["remote.tag"] = async () => ({ ok: true, value: { objectId: null } });
  await deleteBoth();
  expect(heading()).toBe("origin does not have v2.3.1");
  expect(inputs).toEqual([]);
});

test("when the remote is done and nobody saw the end here, the message says that this side is unknown", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const error: AppError = { code: "host_unreachable", message: "The SSH connection was lost.", unsettled: true };
  answers["ref.delete"] = async () => ({ ok: true, value: { kind: "keptHere", error } });
  await choose(labelOf("develop"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete…"));
  await click(button("Delete from origin and here"));
  expect(dialog().textContent).toContain("It is not known whether develop is deleted here too.");
  // So the title must not say that it is known.
  expect(heading()).not.toBe("origin deleted develop, but this machine did not");
});

test("a deletion that ends after a switch to another repository reports to its own", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()), b: fakeRepository(largeOrdersApi(30), "other") });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const late = deferred<PluginRequestOutput<"ref.delete">>();
  fake.answers["ref.delete"] = () => late.promise;
  await choose(labelOf("origin/main"), "Delete from origin…");
  await click(button("Delete from origin"));
  await fake.focus("b");
  expect(screen.queryByRole("dialog")).toBeNull();
  late.resolve({ ok: false, error: { ...offline, message: "It is protected." } });
  await settle();
  expect(screen.queryByText("Could not delete main from origin")).toBeNull();
  await fake.focus("a");
  expect(screen.getByText("Could not delete main from origin")).toBeTruthy();
});

test("the end of a double click, a click right after it, and a held Enter do not confirm what they have not shown", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "ref.delete", null);
  const mouse = async (name: string, detail: number) => {
    fireEvent.click(button(name), { detail });
    await settle();
  };
  await choose(labelOf("develop"), "Delete…");
  await click(screen.getByRole("radio", { name: /^origin only/ }));
  await wait(1_000);
  await mouse("Delete…", 1);
  expect(heading()).toBe("Delete this branch from origin?");
  await mouse("Delete from origin", 2);
  await mouse("Delete from origin", 1);
  expect(inputs).toEqual([]);
  // `false` tells that the key was stopped.
  expect(fireEvent.keyDown(button("Delete from origin"), { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(button("Delete from origin"), { key: "Enter" })).toBe(true);
  await wait(1_000);
  await mouse("Delete from origin", 2);
  expect(inputs).toEqual([]);
  await mouse("Delete from origin", 1);
  expect(inputs).toHaveLength(1);

  // The button stays the same here, only the text above it is new.
  await choose(labelOf("v2.3.0"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await wait(1_000);
  await mouse("Delete tag", 1);
  expect(screen.getByRole("alert")).toBeTruthy();
  await mouse("Delete tag", 1);
  expect(inputs).toHaveLength(1);
  await wait(1_000);
  await mouse("Delete tag", 1);
  expect(inputs).toHaveLength(2);
});

/** `ordersApi` with another state. */
function ordersWith(change: (state: DevRepository["state"]) => Partial<DevRepository["state"]>): FakeRepository {
  const orders = ordersApi();
  return fakeRepository({ ...orders, state: { ...orders.state, ...change(orders.state) } });
}

const upstreamOf = (remote: string, branch: string) => {
  const ref = `refs/remotes/${remote}/${branch}`;
  return { remote, branch, ref, gone: false, ahead: 0, behind: 0 };
};

test("an upstream with another name is not offered, and is said to stay", async () => {
  const { answers } = await open(
    ordersWith(({ branches }) => ({
      branches: branches.map((each) =>
        each.name === "hotfix/mask-tokens" ? { ...each, upstream: upstreamOf("origin", "develop") } : each,
      ),
    })),
  );
  const inputs = failOnce(answers, "ref.delete", null);
  await choose(labelOf("hotfix/mask-tokens"), "Delete…");
  expect(screen.queryByRole("radio")).toBeNull();
  expect(within(dialog()).getByText("Only the branch on this machine is deleted. origin/develop stays.")).toBeTruthy();
  await click(button("Delete…"));
  await click(button("Delete branch and commit"));
  expect(inputs).toEqual([expect.objectContaining({ remote: null })]);
});

test("the remote branch of the same name is looked for on the remote of the upstream, else on the default one", async () => {
  const commit = full("e64f7d8");
  await open(
    ordersWith(({ branches, remoteBranches }) => ({
      remotes: ["origin", "fork"],
      branches: branches.map((each) =>
        each.name === "develop"
          ? { ...each, upstream: upstreamOf("fork", "main") }
          : each.name === "main"
            ? { ...each, upstream: undefined }
            : { ...each, upstream: upstreamOf("fork", "main") },
      ),
      remoteBranches: [
        ...remoteBranches,
        { remote: "fork", branch: "develop", commit, at: null },
        { remote: "fork", branch: "main", commit, at: null },
      ],
    })),
  );
  // The current branch makes `fork` the default remote.
  for (const name of ["develop", "main"]) {
    await choose(labelOf(name), "Delete…");
    expect(screen.getByRole("radio", { name: /^fork only/ })).toBeTruthy();
    await click(button("Cancel"));
  }
  await choose(labelOf("hotfix/mask-tokens"), "Delete…");
  expect(screen.queryByRole("radio")).toBeNull();
});

test("a remote branch that did not fit in the list is not said to be missing", async () => {
  await open(
    ordersWith(({ branches }) => ({
      remoteBranches: [],
      remoteBranchesTruncated: true,
      branches: branches.map((each) => (each.name === "main" ? { ...each, upstream: undefined } : each)),
    })),
  );
  await choose(labelOf("main"), "Delete…");
  expect(within(dialog()).getByText(/it is not known whether one has this name\.$/)).toBeTruthy();
  await click(button("Cancel"));
  await choose(labelOf("develop"), "Delete…");
  expect(within(dialog()).getByText("Only the branch on this machine is deleted. origin/develop stays.")).toBeTruthy();
});

test("commits that only the remote branch has are listed before it is deleted, from either menu", async () => {
  // Nobody has fetched `hotfix/mask-tokens` into a local branch.
  const repository = ordersWith(({ branches, remoteBranches }) => ({
    branches: branches
      .filter(({ name }) => name !== "hotfix/mask-tokens")
      .map((each) => (each.name === "develop" ? { ...each, commit: full("e64f7d8") } : each)),
    remoteBranches: remoteBranches.map((each) =>
      each.branch === "develop" ? { ...each, commit: full("3bb7d29") } : each,
    ),
  }));
  const { answers } = await open(repository);
  const inputs = failOnce(answers, "ref.delete", null);
  const asked: unknown[] = [];
  const lost = answers["branch.lost"];
  answers["branch.lost"] = (input) => {
    asked.push(input);
    return lost(input);
  };
  const isListed = () => {
    const list = within(dialog()).queryByRole("list");
    return list !== null && within(list).queryByText("Mask tokens in request logs") !== null;
  };
  const remoteBranch = { remote: "origin", branch: "develop", commit: full("3bb7d29") };

  await choose(labelOf("origin/develop"), "Delete from origin…");
  expect(isListed()).toBe(false);
  await click(button("Delete from origin"));
  expect(asked).toEqual([{ workspaceId: "a", local: null, remoteBranch: expect.objectContaining(remoteBranch) }]);
  expect(within(dialog()).getByText("Only on origin/develop")).toBeTruthy();
  expect(isListed()).toBe(true);
  expect(document.activeElement).toBe(button("Cancel"));
  await click(button("Cancel"));

  for (const scope of [/^origin only/, /^Both/]) {
    await choose(labelOf("develop"), "Delete…");
    await click(screen.getByRole("radio", { name: scope }));
    await click(button("Delete…"));
    expect(isListed()).toBe(true);
    if (scope.source === "^Both") break;
    await click(button("Cancel"));
  }
  expect(inputs).toEqual([]);
  await click(button("Delete from origin and here"));
  expect(inputs).toHaveLength(1);
});

test("the label of a tag follows what a dialog has read or deleted on the remote", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const noteOf = (name: string) => labelOf(name).textContent;
  expect(noteOf("v2.3.0")).toContain("?");
  await choose(labelOf("v2.3.0"), "Delete…");
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(button("Delete tag"));
  await click(button("Cancel"));
  expect(noteOf("v2.3.0")).toContain("differs");
  // The other tags are still not known.
  expect(noteOf("v2.3.1")).toContain("?");
  await choose(labelOf("v2.3.0"), "Delete…");
  expect(screen.getByRole("alert").textContent).toContain("62cc0e4");
  await click(button("Cancel"));

  await click(button("Fetch all remotes"));
  answers["ref.delete"] = async () => ({ ok: true, value: { kind: "deleted" } });
  await choose(labelOf("v2.3.1"), "Delete…");
  await click(screen.getByRole("radio", { name: /^origin only/ }));
  await click(button("Delete tag"));
  expect(noteOf("v2.3.1")).toContain("local");
  await choose(labelOf("v2.3.1"), "Delete…");
  expect(within(dialog()).getByText(/^v2\.3\.1 is not on origin/)).toBeTruthy();
});

test("a change that left something behind is a success with a warning that stays", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const warning: AppError = { code: "repo_locked", message: "Its settings are still there.", detail: "config.lock" };
  answers["ref.delete"] = async () => ({ ok: true, value: { kind: "deleted", warning } });
  answers["branch.rename"] = async () => ({ ok: true, value: { warning } });
  await choose(labelOf("main"), "Delete…");
  await click(button("Delete…"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await wait(10_000);
  const toast = (index = 0) =>
    screen.getAllByText("Its settings are still there.")[index].closest("[role=status]")!.textContent;
  expect(toast()).toContain("Deleted main");
  expect(toast()).toContain("config.lock");

  await choose(labelOf("main"), "Rename…");
  type("New name", "trunk");
  await click(within(dialog()).getByRole("button", { name: "Rename" }));
  expect(toast()).toContain("Deleted main");
  expect(toast(1)).toContain("Renamed main to trunk");
});

test("a failure stays through later messages and refreshes until it is dismissed, with the newest at the bottom", async () => {
  const { answers } = await open(ordersWith(() => ({ remotes: ["mirror", "origin"] })));
  const fetchNow = answers["remote.fetch"];
  answers["remote.fetch"] = async (input) =>
    input.remote === "mirror" ? { ok: false, error: offline } : fetchNow(input);
  const titles = () => [...document.querySelectorAll(".toast-title")].map(({ textContent }) => textContent);
  await click(button("Fetch all remotes"));
  await click(button("Fetch all remotes"));
  expect(titles()).toEqual(["Could not fetch mirror"]);
  answers["remote.fetch"] = fetchNow;
  await click(button("Fetch all remotes"));
  expect(titles()).toEqual(["Could not fetch mirror", "Fetched mirror and origin"]);
  await wait(2_600);
  expect(titles()).toEqual(["Could not fetch mirror"]);
  await click(button("Dismiss"));
  expect(titles()).toEqual([]);
});

const HOTFIX = { workspaceId: "a", name: "hotfix/mask-tokens", objectId: full("3bb7d29"), remote: "origin" };
const PUSH_HOTFIX = { ...HOTFIX, kind: "branch" };
const DIVERGED_ERROR: AppError = {
  code: "push_rejected_non_ff",
  message: "origin has commits that hotfix/mask-tokens does not have.",
  detail: "! hotfix [rejected] (fetch first)",
};
const pushHotfix = () => choose(labelOf("hotfix/mask-tokens"), /^Push to origin/);
const dialogButtons = () =>
  within(dialog())
    .getAllByRole("button")
    .map(({ textContent }) => textContent);

test("a push without a choice starts at once, once, and tells when it is done", async () => {
  const { host, answers, focus } = fakeHost({ a: fakeRepository(ordersApi()) });
  // React runs effects twice in strict mode, as the real page does in development.
  render(
    <StrictMode>
      <App host={host} />
    </StrictMode>,
  );
  await focus("a");
  const inputs = failOnce(answers, "ref.push", null);
  await pushHotfix();
  expect(inputs).toEqual([PUSH_HOTFIX]);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Pushed hotfix/mask-tokens to origin")).toBeTruthy();
  expect(labelOf("hotfix/mask-tokens").textContent).not.toContain("↑1");

  await click(button("Push"));
  expect(inputs.at(-1)).toMatchObject({ kind: "branch", name: "feature/webhook-retry", objectId: full("9f3c1e2") });
  expect(screen.getByText("Up to date with origin")).toBeTruthy();
  await click(button("Push"));
  expect(screen.getByText("origin already has feature/webhook-retry")).toBeTruthy();
});

test("a push goes on when its dialog is closed, and a message tells how it ended", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const answer = deferred<PluginRequestOutput<"ref.push">>();
  answers["ref.push"] = () => answer.promise;
  await pushHotfix();
  expect(heading()).toBe("Push hotfix/mask-tokens");
  expect(within(dialog()).getByText("Pushing to origin…")).toBeTruthy();
  await click(button("Close"));
  answer.resolve({ ok: false, error: DIVERGED_ERROR });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("origin has commits that hotfix/mask-tokens does not have")).toBeTruthy();
});

test("with several remotes the push asks, and starts with the upstream, else with origin", async () => {
  const repository = ordersWith((state) => ({
    remotes: ["backup", "fork", "origin"],
    branches: state.branches.map((each) =>
      each.name === "develop" ? { ...each, upstream: upstreamOf("fork", "develop") } : each,
    ),
  }));
  const { answers } = await open(repository);
  const inputs = failOnce(answers, "ref.push", null);
  const select = () => within(dialog()).getByRole<HTMLSelectElement>("combobox", { name: "Remote" });
  await choose(labelOf("fix/order-total"), /^Push…/);
  expect(within(dialog()).getByText(/^This repository has 3 remotes/)).toBeTruthy();
  expect(select().value).toBe("origin");
  await click(button("Cancel"));
  await choose(labelOf("develop"), /^Push…/);
  expect([...select().options].map(({ text }) => text)).toEqual(["backup", "fork (upstream)", "origin"]);
  expect(select().value).toBe("fork");
  expect(inputs).toEqual([]);
  fireEvent.change(select(), { target: { value: "backup" } });
  await click(within(dialog()).getByRole("button", { name: "Push" }));
  expect(inputs).toEqual([expect.objectContaining({ name: "develop", remote: "backup" })]);
  expect(screen.getByText("Pushed develop to backup. develop now follows backup/develop")).toBeTruthy();

  const named = ordersWith((state) => ({
    remotes: ["fork", "origin"],
    branches: state.branches.map((each) =>
      each.name === "fix/order-total" ? { ...each, upstream: upstreamOf("origin", "main") } : each,
    ),
  }));
  cleanup();
  await open(named);
  await choose(labelOf("fix/order-total"), /^Push…/);
  expect([...select().options].map(({ text }) => text)).toEqual(["fork", "origin (upstream: origin/main)"]);
});

test("the choice of the remote is locked while the push runs", async () => {
  const { answers } = await open(ordersWith(() => ({ remotes: ["origin", "fork"] })));
  const inputs: unknown[] = [];
  answers["ref.push"] = (input) => {
    inputs.push(input);
    return new Promise(() => undefined);
  };
  await click(button("Push"));
  const push = within(dialog()).getByRole("button", { name: "Push" });
  await click(push);
  await click(push);
  expect(inputs).toHaveLength(1);
  expect(within(dialog()).getByRole<HTMLSelectElement>("combobox").disabled).toBe(true);
});

test("without a remote the push says that one has to be added", async () => {
  const { takeRequests } = await open(ordersWith(() => ({ remotes: [], remoteBranches: [] })));
  takeRequests();
  await click(button("Push"));
  expect(heading()).toBe("There is no remote to push to");
  expect(dialogButtons()).toEqual(["Close", "Open settings"]);
  expect(takeRequests()).toEqual([]);
  await click(button("Open settings"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Remotes");
  await click(button("Back"));
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create tag…");
  expect(dialogButtons()).toEqual(["Cancel", "Create"]);
});

test("no push of a current branch where there is none", async () => {
  await open(fakeRepository(detachedOrdersApi()));
  expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
});

test("only a history that has split leads to a force push, after the list of what goes", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  const forced = failOnce(answers, "branch.forcePush", null);
  await pushHotfix();
  expect(heading()).toBe("origin has commits that hotfix/mask-tokens does not have");
  expect(within(dialog()).getByText(DIVERGED_ERROR.detail!)).toBeTruthy();
  expect(dialogButtons()).toEqual(["Cancel", "Review force push…"]);
  takeRequests();
  await click(button("Review force push…"));
  expect(takeRequests()).toContain("branch.reviewForcePush");
  expect(heading()).toBe("Replace the remote branch with yours?");
  expect(within(dialog()).getByText("2 commits to remove from origin")).toBeTruthy();
  expect(within(dialog()).getByText("Mask tokens in error logs")).toBeTruthy();
  expect(dialog().textContent).toContain("Checked against d41c9a0. Yours is at 3bb7d29.");
  expect(forced).toEqual([]);
  await click(button("Replace 2 commits"));
  expect(forced).toEqual([{ ...HOTFIX, lease: full("d41c9a0") }]);
  expect(screen.getByText("Pushed hotfix/mask-tokens to origin")).toBeTruthy();
});

test.each<[string, "branch" | "tag", AppError, string, string]>([
  [
    "the server",
    "branch",
    { code: "push_rejected_remote", message: "x", detail: "remote: GH006: Protected branch" },
    "origin did not accept the push to hotfix/mask-tokens",
    "remote: GH006: Protected branch",
  ],
  [
    "a hook here",
    "branch",
    { ...offline, detail: "tests failed" },
    "Could not push hotfix/mask-tokens to origin",
    "tests failed",
  ],
  [
    "another tag there",
    "tag",
    { code: "tag_exists_remote", message: "x", detail: "! already exists" },
    "origin already has a different v2.3.0",
    "Nothing was pushed. Delete the tag from origin first, then push again.",
  ],
])("a push that %s stops shows why, and offers no force push", async (_, kind, error, title, text) => {
  const { answers } = await open(fakeRepository(ordersApi()));
  failOnce(answers, "ref.push", error);
  if (kind === "branch") await pushHotfix();
  else await choose(labelOf("v2.3.0"), /^Push to origin/);
  expect(heading()).toBe(title);
  expect(within(dialog()).getByText(text)).toBeTruthy();
  expect(dialogButtons()).toEqual(["Close"]);
});

test("a remote or a local branch that changed is reviewed again with its new commit before anything is replaced", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  const stale: AppError = {
    code: "lease_stale",
    message: "hotfix/mask-tokens has changed on origin since you checked it.",
  };
  const forced = failOnce(answers, "branch.forcePush", stale);
  await pushHotfix();
  await click(button("Review force push…"));
  await click(button("Replace 2 commits"));
  expect(heading()).toBe("origin changed while you were reviewing");
  expect(within(dialog()).getByText(`${stale.message} Nothing was replaced.`)).toBeTruthy();

  const newest = { hash: full("abcdef1"), subject: "Later", author: "Priya" };
  const review = { kind: "read" as const, commit: newest.hash, lost: { commits: [newest], total: 1 } };
  answers["branch.reviewForcePush"] = async () => ({ ok: true, value: review });
  await click(button("Review again"));
  answers["branch.forcePush"] = async (input) => {
    forced.push(input);
    return { ok: true, value: { kind: "moved" } };
  };
  await click(button("Replace 1 commit"));
  expect(forced.at(-1)).toEqual({ ...HOTFIX, lease: newest.hash });
  expect(heading()).toBe("hotfix/mask-tokens changed while you were reviewing");

  const commit = full("0c4be91");
  const branches = repository.state.branches.map((each) => (each.name === HOTFIX.name ? { ...each, commit } : each));
  Object.assign(repository, { state: { ...repository.state, branches }, fingerprint: "f2" });
  await click(button("Review again"));
  expect(dialog().textContent).toContain("Yours is at 0c4be91");
  await click(button("Replace 1 commit"));
  expect(forced.at(-1)).toEqual({ ...HOTFIX, objectId: commit, lease: newest.hash });
});

test("a review that finds nothing to replace goes back to a normal push", async () => {
  const found: PluginRequestOutput<"branch.reviewForcePush">[] = [
    { ok: false, error: offline },
    { ok: true, value: { kind: "notOnRemote" } },
    { ok: true, value: { kind: "read", commit: full("e64f7d8"), lost: { commits: [], total: 0 } } },
  ];
  const headings = ["Could not review origin/hotfix/mask-tokens", "origin does not have hotfix/mask-tokens anymore"];
  for (const [index, answer] of found.entries()) {
    cleanup();
    const { answers } = await open(fakeRepository(ordersApi()));
    const pushes = failOnce(answers, "ref.push", DIVERGED_ERROR);
    answers["branch.reviewForcePush"] = async () => answer;
    await pushHotfix();
    await click(button("Review force push…"));
    expect(heading()).toBe(headings[index] ?? "origin has no other commits anymore");
    if (index === 0) {
      expect(dialogButtons()).toEqual(["Cancel", "Review again"]);
      await click(button("Cancel"));
      continue;
    }
    await click(button("Push again"));
    expect(pushes).toEqual([PUSH_HOTFIX, PUSH_HOTFIX]);
    expect(screen.queryByRole("dialog")).toBeNull();
  }
});

test("a branch that is only behind has nothing to push, and no replacement is offered", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  answers["branch.reviewForcePush"] = async () => ({ ok: true, value: { kind: "behind", ahead: { total: 2 } } });
  await pushHotfix();
  await click(button("Review force push…"));
  expect(heading()).toBe("hotfix/mask-tokens is behind origin");
  expect(dialog().textContent).toContain("There is nothing to push.");
  expect(dialog().textContent).toContain("is ahead by 2 commits.");
  expect(dialogButtons()).toEqual(["Close"]);
});

test("the count of a shallow clone is not called exact, before a force push and before a deletion", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const lost = { commits: [{ hash: full("d41c9a0"), subject: "Newer", author: "Priya" }], total: 1 };
  const shallow = { ...lost, isPartial: true as const };
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  const review = { kind: "read" as const, commit: full("d41c9a0"), lost: shallow };
  answers["branch.reviewForcePush"] = async () => ({ ok: true, value: review });
  await pushHotfix();
  await click(button("Review force push…"));
  expect(within(dialog()).getByText("About 1 commit to remove from origin")).toBeTruthy();
  expect(within(dialog()).getByText(/this list can be wrong/)).toBeTruthy();
  expect(dialogButtons()).toContain("Replace about 1 commit");
  await click(button("Cancel"));

  answers["branch.lost"] = async () => ({ ok: true, value: shallow });
  await choose(labelOf("hotfix/mask-tokens"), "Delete…");
  await click(button("Delete…"));
  expect(heading()).toBe("About 1 commit is only on this branch");
});

test("a push that nobody saw end is not called a failure", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const lost: AppError = { code: "push_rejected_remote", message: "It is not sure.", unsettled: true };
  failOnce(answers, "ref.push", lost);
  await pushHotfix();
  expect(heading()).toBe("The result is not known");
  expect(within(dialog()).getByText(/Git may still have pushed hotfix\/mask-tokens to origin/)).toBeTruthy();
  takeRequests();
  await click(button("Refresh"));
  expect(takeRequests()).toContain("remote.fetch");

  failOnce(answers, "ref.push", DIVERGED_ERROR);
  failOnce(answers, "branch.forcePush", lost);
  await pushHotfix();
  await click(button("Review force push…"));
  await click(button("Replace 2 commits"));
  expect(heading()).toBe("The result is not known");
  expect(dialogButtons()).toEqual(["Close", "Refresh"]);
});

test("messages of two branches with the same title both stay, also through a success", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const ends: ((result: { ok: false; error: AppError }) => void)[] = [];
  const pushNow = answers["ref.push"];
  answers["ref.push"] = () => new Promise((resolve) => ends.push(resolve));
  for (const name of ["hotfix/mask-tokens", "fix/order-total"]) {
    await choose(labelOf(name), /^Push to origin/);
    await click(button("Close"));
  }
  const error: AppError = { code: "push_rejected_remote", message: "It is not sure.", unsettled: true };
  await act(async () => ends.forEach((end) => end({ ok: false, error })));
  expect(screen.getAllByText("The result is not known")).toHaveLength(2);
  answers["ref.push"] = pushNow;
  await pushHotfix();
  expect(screen.getAllByText("The result is not known")).toHaveLength(2);
});

test("a branch that moved before the push is not pushed, and one that is not linked says so", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answers["ref.push"] = async () => ({ ok: true, value: { kind: "moved" } });
  await pushHotfix();
  expect(heading()).toBe("hotfix/mask-tokens changed before it was pushed");
  await click(button("Close"));
  const warning = { ...offline, message: "Git could not make it the upstream." };
  answers["ref.push"] = async () => ({ ok: true, value: { kind: "pushed", warning } });
  await pushHotfix();
  expect(screen.getByText("Pushed hotfix/mask-tokens to origin")).toBeTruthy();
  expect(screen.getByText(warning.message)).toBeTruthy();
});

test("the details offer a push of what the remote lacks, and the label of a pushed tag follows", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  await click(button("Fetch all remotes"));
  const inputs = failOnce(answers, "ref.push", null);
  const pushButtons = async (subject: string) => {
    await click(rowOf(subject).querySelector("button")!);
    return within(details())
      .queryAllByRole("button", { name: /^Push / })
      .map((each) => each.getAttribute("aria-label"));
  };
  expect(await pushButtons("Release 2.3.1")).toEqual([]);
  expect(await pushButtons("Cache product lookups")).toEqual([]);
  expect(await pushButtons("Close idle database connections")).toEqual([]);
  expect(await pushButtons("Round order totals once, at the end")).toEqual(["Push fix/order-total"]);
  expect(await pushButtons("Return 409 on duplicate order keys")).toEqual(["Push v2.4.0-rc.1"]);
  await click(button("Push v2.4.0-rc.1"));
  expect(inputs).toEqual([
    { workspaceId: "a", kind: "tag", name: "v2.4.0-rc.1", objectId: full("2e91c05"), remote: "origin" },
  ]);
  expect(labelOf("v2.4.0-rc.1").textContent).toBe("Tag, same on the remote: v2.4.0-rc.1");
  expect(within(details()).queryByRole("button", { name: /^Push / })).toBeNull();
});

test("the details offer no push of a branch that the remote already has, whatever it follows", async () => {
  const at = (commit?: string) =>
    ordersWith((state) => {
      const branch = state.branches.find(({ name }) => name === "fix/order-total")!;
      const there = { remote: "origin", branch: branch.name, commit: commit ?? branch.commit, at: null };
      return {
        branches: state.branches.map((each) =>
          each === branch ? { ...each, upstream: upstreamOf("origin", "main") } : each,
        ),
        remoteBranches: [...state.remoteBranches, there],
      };
    });
  for (const [commit, count] of [
    [undefined, 0],
    [full("e64f7d8"), 1],
  ] as const) {
    await open(at(commit));
    await click(rowOf("Round order totals once, at the end").querySelector("button")!);
    expect(within(details()).queryAllByRole("button", { name: "Push fix/order-total" })).toHaveLength(count);
    cleanup();
  }
});

test("a new tag that could not be pushed stays, and only the push is tried again", async () => {
  const { answers, takeRequests } = await open(fakeRepository(ordersApi()));
  const objectId = full("abc");
  const create = answers["tag.create"];
  answers["tag.create"] = async (input) => {
    const made = await create(input);
    return made.ok ? { ok: true, value: { objectId } } : made;
  };
  const refused: AppError = { code: "push_rejected_remote", message: "origin did not accept it.", detail: "no tags" };
  const pushes: unknown[] = [];
  const results: PluginRequestOutput<"ref.push">[] = [
    { ok: false, error: refused },
    { ok: false, error: { ...refused, unsettled: true } },
    { ok: true, value: { kind: "pushed" } },
  ];
  answers["ref.push"] = async (input) => {
    pushes.push(input);
    return results[pushes.length === 1 ? 0 : 2];
  };
  const createAndPush = async (name: string) => {
    await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create tag…");
    type("Name", name);
    takeRequests();
    await click(button("Create and push"));
  };
  await createAndPush("v3");
  expect(heading()).toBe("v3 was created but not pushed");
  expect(within(dialog()).getByText("origin did not accept it.")).toBeTruthy();
  expect(within(dialog()).getByText("no tags")).toBeTruthy();
  expect(labelOf("v3")).toBeTruthy();
  expect(takeRequests().filter((name) => /^(tag|ref)\./.test(name))).toEqual(["tag.create", "ref.push"]);
  await click(button("Push again"));
  expect(takeRequests()).not.toContain("tag.create");
  const input = { workspaceId: "a", kind: "tag", name: "v3", objectId, remote: "origin" };
  expect(pushes).toEqual([input, input]);
  expect(screen.getByText("Pushed v3 to origin")).toBeTruthy();

  answers["ref.push"] = async () => results[1];
  await createAndPush("v4");
  expect(heading()).toBe("v4 was created, but nobody knows if it was pushed");
  expect(dialogButtons()).toEqual(["Close", "Refresh"]);
});

test("Create and push goes to the remote that was chosen, and never pushes a tag that was not made", async () => {
  const { answers } = await open(ordersWith(() => ({ remotes: ["fork", "origin"] })));
  const pushes = failOnce(answers, "ref.push", null);
  failOnce(answers, "tag.create", { code: "invalid_name", message: "Not this name." });
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create tag…");
  await click(button("Create and push"));
  type("Name", "v3");
  type("Remote to push to", "fork");
  await click(button("Create and push"));
  expect(screen.getByText("Not this name.")).toBeTruthy();
  expect(pushes).toEqual([]);
  type("Name", "v4");
  await click(button("Create and push"));
  expect(pushes).toEqual([expect.objectContaining({ name: "v4", remote: "fork" })]);
});

test("the remote that was picked stays the one that is reviewed and replaced", async () => {
  const { answers } = await open(ordersWith(() => ({ remotes: ["origin", "fork"] })));
  const pushes = failOnce(answers, "ref.push", DIVERGED_ERROR);
  const forced = failOnce(answers, "branch.forcePush", null);
  const reviews: unknown[] = [];
  const review = answers["branch.reviewForcePush"];
  answers["branch.reviewForcePush"] = (input) => {
    reviews.push(input);
    return review(input);
  };
  await choose(labelOf("hotfix/mask-tokens"), /^Push…/);
  type("Remote", "fork");
  await click(within(dialog()).getByRole("button", { name: "Push" }));
  await click(button("Review force push…"));
  expect(dialog().textContent).toContain("no longer be on fork/hotfix/mask-tokens");
  await click(button("Replace 2 commits"));
  const onFork = { ...HOTFIX, remote: "fork" };
  expect([pushes, reviews, forced]).toEqual([
    [{ ...onFork, kind: "branch" }],
    [onFork],
    [{ ...onFork, lease: full("d41c9a0") }],
  ]);
  expect(screen.getByText("Pushed hotfix/mask-tokens to fork")).toBeTruthy();
});

test("a repository that changes behind the review does not change what is confirmed", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  const forced = failOnce(answers, "branch.forcePush", null);
  await pushHotfix();
  await click(button("Review force push…"));
  const change = { commit: full("0c4be91") };
  const branches = repository.state.branches.map((each) => (each.name === HOTFIX.name ? { ...each, ...change } : each));
  Object.assign(repository, { state: { ...repository.state, branches }, fingerprint: "f2" });
  await wait(3_000);
  expect(rowOf("Drop the unused currency helper").textContent).toContain("hotfix/mask-tokens");
  expect(dialog().textContent).toContain("Checked against d41c9a0. Yours is at 3bb7d29.");
  await click(button("Replace 2 commits"));
  expect(forced).toEqual([{ ...HOTFIX, lease: full("d41c9a0") }]);
  // The fake answers as the worker does: the local branch is not where it was reviewed.
  expect(heading()).toBe("hotfix/mask-tokens changed while you were reviewing");
});

test("a force push that runs when the workspace switches ends in its own repository", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(ordersApi(), "second"), fingerprint: "f2", tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  failOnce(fake.answers, "ref.push", DIVERGED_ERROR);
  await pushHotfix();
  await click(button("Review force push…"));
  const inputs: unknown[] = [];
  const answer = deferred<PluginRequestOutput<"branch.forcePush">>();
  fake.answers["branch.forcePush"] = (input) => {
    inputs.push(input);
    return answer.promise;
  };
  await click(button("Replace 2 commits"));
  await fake.focus("b");
  expect(screen.queryByRole("dialog")).toBeNull();
  answer.resolve({ ok: false, error: { code: "lease_stale", message: "Someone pushed." } });
  await settle();
  expect(inputs).toEqual([{ ...HOTFIX, lease: full("d41c9a0") }]);
  expect(title()).toBe("second");
  expect(screen.queryByText("origin changed while you were reviewing")).toBeNull();
  await fake.focus("a");
  expect(screen.getByText("origin changed while you were reviewing")).toBeTruthy();
});

test("a review that the user leaves, or that the workspace switch ends, opens nothing later", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(ordersApi(), "second"), fingerprint: "f2", tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const review = fake.answers["branch.reviewForcePush"];
  for (const leave of [() => click(button("Cancel")), () => fake.focus("b")]) {
    failOnce(fake.answers, "ref.push", DIVERGED_ERROR);
    const gate = deferred<void>();
    fake.answers["branch.reviewForcePush"] = async (input) => {
      await gate.promise;
      return review(input);
    };
    await pushHotfix();
    await click(button("Review force push…"));
    await leave();
    gate.resolve();
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  expect(fake.takeRequests()).not.toContain("branch.forcePush");
});

test("the remote for a new tag is locked while it is made, and the tag is pushed although the workspace switches", async () => {
  const two = { ...ordersApi().state, remotes: ["fork", "origin"] };
  const fake = fakeHost({
    a: { ...fakeRepository(ordersApi(), "first"), state: two },
    b: { ...fakeRepository(ordersApi(), "second"), fingerprint: "f2", tips: "t2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const create = fake.answers["tag.create"];
  const gate = deferred<void>();
  fake.answers["tag.create"] = async (input) => {
    await gate.promise;
    return create(input);
  };
  const refused: AppError = { code: "push_rejected_remote", message: "fork did not accept it." };
  const pushes = failOnce(fake.answers, "ref.push", refused);
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create tag…");
  type("Name", "v3");
  type("Remote to push to", "fork");
  await click(button("Create and push"));
  expect(screen.getByLabelText<HTMLSelectElement>("Remote to push to").disabled).toBe(true);
  await fake.focus("b");
  gate.resolve();
  await settle();
  expect(pushes).toEqual([expect.objectContaining({ workspaceId: "a", name: "v3", remote: "fork" })]);
  expect(screen.queryByRole("dialog")).toBeNull();
  await fake.focus("a");
  expect(screen.getByText("v3 was created but not pushed")).toBeTruthy();
  expect(labelOf("v3")).toBeTruthy();
});

test("another try to push a new tag says again that the tag is there, and goes to the same remote", async () => {
  const { answers } = await open(ordersWith(() => ({ remotes: ["fork", "origin"] })));
  const refused: AppError = { code: "tag_exists_remote", message: "fork already has a different v3." };
  const pushes: unknown[] = [];
  answers["ref.push"] = async (input) => {
    pushes.push(input);
    return { ok: false, error: refused };
  };
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create tag…");
  type("Name", "v3");
  type("Remote to push to", "fork");
  await click(button("Create and push"));
  await click(button("Push again"));
  expect(heading()).toBe("v3 was created but not pushed");
  expect(within(dialog()).getByText(refused.message)).toBeTruthy();
  expect(pushes).toEqual([pushes[0], pushes[0]]);
  expect(pushes[0]).toMatchObject({ kind: "tag", name: "v3", remote: "fork" });
});

test("a branch that is gone when it is reviewed again leaves nothing to push", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  failOnce(answers, "ref.push", DIVERGED_ERROR);
  answers["branch.reviewForcePush"] = async () => ({ ok: true, value: { kind: "moved" } });
  await pushHotfix();
  await click(button("Review force push…"));
  expect(heading()).toBe("hotfix/mask-tokens changed while you were reviewing");
  const branches = repository.state.branches.filter(({ name }) => name !== HOTFIX.name);
  Object.assign(repository, { state: { ...repository.state, branches, branchesTruncated: true }, fingerprint: "f2" });
  await click(button("Review again"));
  // A list that is cut does not prove that the branch is gone.
  expect(heading()).toBe("Could not find hotfix/mask-tokens");
  expect(dialogButtons()).toEqual(["Close"]);
  await click(button("Close"));
});

test("no push of a current branch that has no commits, while other branches can be pushed", async () => {
  const { answers } = await open(ordersWith(() => ({ head: { kind: "unborn", name: "fresh" } })));
  const inputs = failOnce(answers, "ref.push", null);
  expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
  await pushHotfix();
  expect(inputs).toEqual([PUSH_HOTFIX]);
});

/** Answers every request of the name with this, and returns the inputs. */
function answerWith<K extends "head.switch" | "branch.update" | "worktree.open">(
  answers: Answers,
  name: K,
  result: PluginRequestOutput<K>,
): unknown[] {
  const inputs: unknown[] = [];
  const target: Record<string, (input: never) => Promise<unknown>> = answers;
  target[name] = async (input: never) => {
    inputs.push(input);
    return result;
  };
  return inputs;
}

const disabledItem = (name: RegExp) => screen.getByRole("menuitem", { name }).getAttribute("aria-disabled") === "true";
const IN_THE_WAY: AppError = { code: "dirty_conflict", message: "In the way.", files: ["a/b.go", "c.go"] };

test("a switch sends what the user saw, and shows where HEAD is then", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "head.switch", null);
  await choose(labelOf("hotfix/mask-tokens"), /^Switch to this branch/);
  expect(screen.getByText("Switched to hotfix/mask-tokens")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(rowOf("Mask tokens in request logs")).getByTitle("Checked out here: hotfix/mask-tokens")).toBeTruthy();
  await choose(labelOf("origin/feature/webhook-retry"), /^Switch to this branch/);
  expect(
    screen.getByText("Switched to feature/webhook-retry. It is not at the same commit as origin/feature/webhook-retry"),
  ).toBeTruthy();
  expect(inputs).toEqual([
    { workspaceId: "a", target: { kind: "branch", name: "hotfix/mask-tokens", objectId: full("3bb7d29") } },
    {
      workspaceId: "a",
      target: { kind: "remoteBranch", remote: "origin", branch: "feature/webhook-retry", commit: full("7ac4410") },
    },
  ]);
});

test("a tag and a commit are checked out only after the warning about the detached HEAD", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = failOnce(answers, "head.switch", null);
  await choose(labelOf("v2.3.1"), "Check out tag…");
  expect(heading()).toBe("Check out v2.3.1 without a branch?");
  expect(dialogButtons()).toEqual(["Cancel", "Check out"]);
  await click(button("Cancel"));
  expect(inputs).toEqual([]);
  await click(rowOf("Return 409 on duplicate order keys").querySelector("button")!);
  await click(button("Check out…"));
  expect(heading()).toBe("Check out 2e91c05 without a branch?");
  await click(button("Check out"));
  expect(inputs).toEqual([{ workspaceId: "a", target: { kind: "commit", commit: full("2e91c05") } }]);
  expect(screen.getByText("Checked out 2e91c05")).toBeTruthy();
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
  // HEAD is there already, so there is nothing to check out.
  expect(screen.queryByRole("button", { name: "Check out…" })).toBeNull();
  fireEvent.contextMenu(labelOf("HEAD"));
  expect(menuTexts()).not.toContain("Check out commit…");
});

test("a detached HEAD offers a new branch at the top, and Create and switch goes to it", async () => {
  const { answers } = await open(fakeRepository(detachedOrdersApi()));
  const inputs = failOnce(answers, "head.switch", { code: "ref_exists", message: "Somebody made it first." });
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  await click(button("Create branch…"));
  await click(button("Create and switch"));
  expect(inputs).toEqual([]);
  type("Name", "rescue");
  await click(button("Create and switch"));
  expect(screen.getByText("Somebody made it first.")).toBeTruthy();
  type("Name", "rescue2");
  await click(button("Create and switch"));
  expect(inputs[1]).toEqual({
    workspaceId: "a",
    target: { kind: "newBranch", name: "rescue2", commit: full("2e91c05") },
  });
  expect(screen.getByText("Created and switched to rescue2")).toBeTruthy();
  expect(labelOf("rescue2").title).toBe("Checked out here: rescue2");
});

test("files in the way of a switch are listed", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "head.switch", { ok: false, error: IN_THE_WAY });
  await choose(labelOf("hotfix/mask-tokens"), /^Switch to this branch/);
  expect(heading()).toBe("Your changes conflict with hotfix/mask-tokens");
  expect(dialog().textContent).toContain(
    "You are still on feature/webhook-retry and no file was changed. Stash these files, or commit or discard them, then switch again.",
  );
  expect(
    within(dialog())
      .getAllByRole("listitem")
      .map((each) => each.textContent),
  ).toEqual(["a/b.go", "c.go"]);
  expect(dialogButtons()).toEqual(["Cancel", "Stash changes…"]);
});

test("a submodule in the way of a switch is not told as a change to commit", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "head.switch", { ok: false, error: { ...IN_THE_WAY, files: ["lib"], areSubmodules: true } });
  await choose(labelOf("hotfix/mask-tokens"), /^Switch to this branch/);
  expect(heading()).toBe("Submodules are in the way of hotfix/mask-tokens");
  expect(dialog().textContent).toContain("no file was changed. Git would delete these submodule folders");
  expect(dialog().textContent).not.toContain("commit or discard");
});

test("a switch that Git left halfway is never told as one that changed nothing", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const message = "Git did not finish: some files have changed while it ran, but HEAD has not.";
  answerWith(answers, "head.switch", { ok: false, error: { code: "git_failed", message, detail: "fatal: no" } });
  answerWith(answers, "branch.update", { ok: false, error: { code: "git_failed", message, detail: "fatal: no" } });
  for (const [item, title] of [
    [/^Switch/, "Could not switch to develop"],
    [/^Update/, "Could not update develop"],
  ] as const) {
    await choose(labelOf("develop"), item);
    expect(heading()).toBe(title);
    expect(dialog().textContent).toContain(message);
    expect(dialog().textContent).not.toMatch(/nothing was changed|no file was changed/i);
    await click(button("Close"));
  }
});

test("a list of files in the way that is not complete says so", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "branch.update", { ok: false, error: { ...IN_THE_WAY, filesTruncated: true } });
  await click(button("Update"));
  expect(heading()).toBe("Your changes conflict with origin");
  expect(dialog().textContent).toContain("then update again");
  expect(within(dialog()).getByText("There are more.")).toBeTruthy();
});

test("an update says what it did, for the current branch and for another one", async () => {
  const { answers } = await open(fakeRepository(behindOrdersApi()));
  const inputs = failOnce(answers, "branch.update", null);
  await choose(labelOf("develop"), /^Update from origin/);
  expect(screen.getByText("Updated develop from origin")).toBeTruthy();
  expect(within(rowOf("Merge branch ‘fix/order-total’ into develop")).getByTitle("Local branch: develop")).toBeTruthy();
  await click(button("Update"));
  expect(screen.getByText("feature/webhook-retry has all commits of origin")).toBeTruthy();
  const upstream = (branch: string) => ({ remote: "origin", branch });
  const current = "feature/webhook-retry";
  expect(inputs).toEqual([
    { workspaceId: "a", name: "develop", objectId: full("2e91c05"), upstream: upstream("develop") },
    { workspaceId: "a", name: current, objectId: full("9f3c1e2"), upstream: upstream(current) },
  ]);
});

test.each([
  [2, 1, "origin has 1 new commit, and 2 of yours are not on origin."],
  [1, 3, "origin has 3 new commits, and 1 of yours is not on origin."],
])("an update that would need a merge is explained (%i ahead, %i behind)", async (ahead, behind, text) => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead, behind, detail: "fatal: no" } });
  await click(button("Update"));
  expect(heading()).toBe("feature/webhook-retry has its own commits");
  expect(dialog().textContent).toContain(`${text} Nothing was changed. Merge or rebase to combine them.`);
  expect(within(dialog()).getByText("fatal: no")).toBeTruthy();
  expect(dialogButtons()).toEqual(["Cancel", "Rebase…", "Merge…"]);
});

test.each([
  [undefined, "Update", "It has no upstream branch"],
  [{ gone: true }, "Update from origin", "develop is gone from origin"],
  [{ ahead: 2 }, "Update from origin", "2 local commits are not on origin"],
])("an update that cannot work is disabled and says why: %o", async (change, text, reason) => {
  const repository = fakeRepository(ordersApi());
  const develop = repository.state.branches.find(({ name }) => name === "develop")!;
  develop.upstream = change && { ...develop.upstream!, ...change };
  const { takeRequests } = await open(repository);
  takeRequests();
  fireEvent.contextMenu(labelOf("develop"));
  expect(menuTexts()).toContain(text + reason);
  expect(disabledItem(/^Update/)).toBe(true);
  await click(screen.getByRole("menuitem", { name: /^Update/ }));
  expect(screen.getByRole("menu")).toBeTruthy();
  expect(takeRequests()).not.toContain("branch.update");
});

test("the button at the top is off without an upstream, and on when only commits here are not on the remote", async () => {
  const repository = fakeRepository(ordersApi());
  await open(repository);
  expect(button("Update").getAttribute("aria-disabled")).toBe("false");
  cleanup();
  repository.state.branches[0].upstream = undefined;
  const { takeRequests } = await open(repository);
  expect(button("Update").title).toBe("It has no upstream branch");
  await click(button("Update"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(takeRequests()).not.toContain("branch.update");
});

test("an update names an upstream that has another name, and one that is a local branch", async () => {
  const repository = fakeRepository(behindOrdersApi());
  const [current, develop] = repository.state.branches;
  develop.upstream = { ...develop.upstream!, branch: "trunk" };
  current.upstream = { ...current.upstream!, remote: ".", branch: "main" };
  const { answers } = await open(repository);
  answerWith(answers, "branch.update", { ok: true, value: { kind: "updated" } });
  fireEvent.contextMenu(labelOf("develop"));
  expect(menuTexts()).toContain("Update from originFollows origin/trunk");
  await choose(labelOf("feature/webhook-retry"), "Update from main");
  expect(screen.getByText("Updated feature/webhook-retry from main")).toBeTruthy();
});

test("a branch of another worktree leads to its workspace instead of a switch or an update", async () => {
  const repository = fakeRepository(ordersApi());
  const total = repository.state.branches.find(({ name }) => name === "fix/order-total")!;
  total.upstream = { remote: "origin", branch: "x", ref: "refs/remotes/origin/x", gone: false, ahead: 0, behind: 1 };
  const { answers, takeRequests } = await open(repository);
  const inputs = answerWith(answers, "worktree.open", { ok: true, value: { kind: "opened" } });
  for (const item of [/^Switch to this branch/, /^Update from origin/]) {
    takeRequests();
    await choose(labelOf("fix/order-total"), item);
    expect(heading()).toBe("fix/order-total is open in another worktree");
    expect(within(dialog()).getByText("/code/orders-api-totals")).toBeTruthy();
    expect(dialogButtons()).toEqual(["Cancel", "Open workspace"]);
    expect(takeRequests()).toEqual([]);
    await click(button("Open workspace"));
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  const input = { workspaceId: "a", path: "/code/orders-api-totals" };
  expect(inputs).toEqual([input, input]);
});

test("a branch that another worktree took in the meantime leads there too", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const elsewhere = { ok: true, value: { kind: "elsewhere", path: "/code/new" } } as const;
  answerWith(answers, "head.switch", elsewhere);
  answerWith(answers, "branch.update", elsewhere);
  const inputs = answerWith(answers, "worktree.open", { ok: true, value: { kind: "opened" } });
  await choose(labelOf("develop"), /^Switch/);
  await click(button("Open workspace"));
  await choose(labelOf("develop"), /^Update/);
  await click(button("Open workspace"));
  const input = { workspaceId: "a", path: "/code/new" };
  expect(inputs).toEqual([input, input]);
});

test("the label of a worktree shows its path and opens its workspace", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs = answerWith(answers, "worktree.open", { ok: true, value: { kind: "opened" } });
  await click(labelOf("fix/order-total"));
  // Only the label was clicked, not the row.
  expect(screen.queryByRole("button", { name: "Close details" })).toBeNull();
  const place = screen.getByRole("dialog", {
    name: "fix/order-total is open in another worktree",
    description: "/code/orders-api-totals",
  });
  expect(within(place).getByText("/code/orders-api-totals")).toBeTruthy();
  await click(button("Open workspace"));
  expect(inputs).toEqual([{ workspaceId: "a", path: "/code/orders-api-totals" }]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("the place of a worktree stays as it was opened when the worktree goes away behind it", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  await click(labelOf("fix/order-total"));
  repository.state = { ...repository.state, worktrees: repository.state.worktrees.filter(({ current }) => current) };
  repository.fingerprint = "f2";
  await wait(10_000);
  expect(screen.queryByTitle("In another worktree: fix/order-total")).toBeNull();
  expect(screen.getByRole("dialog", { name: "fix/order-total is open in another worktree" })).toBeTruthy();
  answerWith(answers, "worktree.open", { ok: true, value: { kind: "gone" } });
  await click(button("Open workspace"));
  expect(heading()).toBe("There is no worktree in this folder");
});

test("a worktree whose folder is gone cannot be opened, and its branch cannot be used", async () => {
  await open(fakeRepository(ordersApi()));
  await click(labelOf("spike/pool"));
  const place = screen.getByRole("dialog", { name: "The worktree folder of spike/pool is gone" });
  expect(within(place).getAllByRole("button")).toHaveLength(1);
  await click(within(place).getByRole("button", { name: "Close" }));
  fireEvent.contextMenu(labelOf("spike/pool"));
  expect(menuTexts()).toContain("Switch to this branchIts worktree folder is gone");
  expect(disabledItem(/^Switch/)).toBe(true);
});

test("a worktree without a branch can be reached from the details", async () => {
  const repository = fakeRepository(ordersApi());
  const commit = full("0c4be91");
  repository.state.worktrees.push({ path: "/code/probe", branch: null, commit, current: false, prunable: false });
  await open(repository);
  await click(rowOf("Drop the unused currency helper").querySelector("button")!);
  expect(button("More actions for probe").getAttribute("aria-haspopup")).toBe("dialog");
  await click(button("More actions for probe"));
  expect(screen.getByRole("dialog", { name: "probe is another worktree" })).toBeTruthy();
});

test.each([
  [{ ok: true, value: { kind: "notListed" } } as const, "Orca has no workspace for this worktree"],
  [
    { ok: true, value: { kind: "notListed", truncated: true } } as const,
    "Could not find the workspace of this worktree",
  ],
  [{ ok: true, value: { kind: "gone" } } as const, "There is no worktree in this folder"],
  [{ ok: false, error: { code: "git_failed", message: "Orca is busy." } } as const, "Could not open the workspace"],
])("a workspace that does not open leaves the path to go to: %o", async (result, text) => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "worktree.open", result);
  await click(labelOf("fix/order-total"));
  await click(button("Open workspace"));
  expect(heading()).toBe(text);
  expect(within(dialog()).getByText("/code/orders-api-totals")).toBeTruthy();
  expect(dialogButtons()).toEqual(["Close"]);
});

test("a ref that moved is named, and a result that is not known is never told as a failure", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "head.switch", { ok: true, value: { kind: "moved" } });
  await choose(labelOf("develop"), /^Switch/);
  expect(heading()).toBe("develop has changed in the meantime");
  await click(button("Close"));
  const error: AppError = { code: "timeout", message: "Git did not finish in time.", unsettled: true };
  answerWith(answers, "head.switch", { ok: false, error });
  await choose(labelOf("develop"), /^Switch/);
  expect(heading()).toBe("The result is not known");
  expect(dialog().textContent).toContain("Git may still have switched to develop");
  expect(dialog().textContent).not.toMatch(/nothing was changed/i);
  await click(button("Close"));
  answerWith(answers, "branch.update", { ok: false, error });
  await choose(labelOf("develop"), /^Update/);
  expect(dialog().textContent).toContain("Git may still have updated develop");
});

test("a switch goes on when its dialog closes or the workspace changes, and tells its result once", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(ordersApi(), "second"), fingerprint: "f2", tips: "t2" },
  });
  render(
    <StrictMode>
      <App host={fake.host} />
    </StrictMode>,
  );
  await fake.focus("a");
  const inputs: unknown[] = [];
  const answer = deferred<PluginRequestOutput<"head.switch">>();
  fake.answers["head.switch"] = (input) => {
    inputs.push(input);
    return answer.promise;
  };
  await choose(labelOf("hotfix/mask-tokens"), /^Switch/);
  expect(within(dialog()).getByRole("status").textContent).toBe("Switching…");
  await fake.focus("b");
  answer.resolve({ ok: false, error: IN_THE_WAY });
  await settle();
  expect(screen.queryByText("Your changes conflict with hotfix/mask-tokens")).toBeNull();
  await fake.focus("a");
  expect(screen.getByText("Your changes conflict with hotfix/mask-tokens")).toBeTruthy();
  expect(screen.getByText(/a\/b\.go/)).toBeTruthy();
  expect(inputs).toHaveLength(1);
});

test("a switch that worked, but whose hook failed, is told as done with a warning", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const warning: AppError = { code: "git_failed", message: "A hook failed.", detail: "exit 1" };
  answerWith(answers, "head.switch", { ok: true, value: { kind: "switched", warning } });
  await choose(labelOf("develop"), /^Switch/);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Switched to develop")).toBeTruthy();
  expect(screen.getByText("A hook failed.")).toBeTruthy();
});

test("a second click on Check out, Open workspace or Create and switch sends nothing more", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const inputs: string[] = [];
  const waiting = <T,>(name: string) => {
    inputs.push(name);
    return new Promise<T>(() => undefined);
  };
  answers["head.switch"] = ({ target }) => waiting(target.kind);
  answers["worktree.open"] = () => waiting("worktree");
  const twice = async (name: string) => {
    const element = button(name);
    fireEvent.click(element);
    fireEvent.click(element);
    await settle();
    fireEvent.click(element);
    await settle();
  };
  await choose(labelOf("v2.3.1"), "Check out tag…");
  await twice("Check out");
  expect(button("Checking out…").getAttribute("aria-disabled")).toBe("true");
  await click(button("Close"));
  await click(labelOf("fix/order-total"));
  await twice("Open workspace");
  await click(button("Close"));
  await choose(labelOf("fix/order-total"), /^Switch to this branch/);
  await twice("Open workspace");
  await click(button("Cancel"));
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create branch…");
  type("Name", "new");
  await twice("Create and switch");
  expect(inputs).toEqual(["tag", "worktree", "worktree", "newBranch"]);
});

test("the end of a switch that was left does not touch the dialog that is open by then", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  for (const [result, text] of [
    [{ ok: true, value: { kind: "switched" } }, "Switched to develop"],
    [{ ok: false, error: IN_THE_WAY }, "Your changes conflict with develop"],
    [{ ok: true, value: { kind: "elsewhere", path: "/code/new" } }, "develop is open in another worktree"],
  ] as [PluginRequestOutput<"head.switch">, string][]) {
    const answer = deferred<PluginRequestOutput<"head.switch">>();
    answers["head.switch"] = () => answer.promise;
    await choose(labelOf("develop"), /^Switch/);
    await click(button("Close"));
    await choose(labelOf("v2.3.1"), "Check out tag…");
    answer.resolve(result);
    await settle();
    expect(heading()).toBe("Check out v2.3.1 without a branch?");
    expect(button("Check out").getAttribute("aria-disabled")).toBe("false");
    expect(screen.getByText(text)).toBeTruthy();
    await click(button("Cancel"));
  }
});

test("the warning about a tag keeps the tag that it named when the repository changes behind it", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const tag = repository.state.tags.find(({ name }) => name === "v2.3.1")!;
  const { objectId } = tag;
  await choose(labelOf("v2.3.1"), "Check out tag…");
  repository.state = {
    ...repository.state,
    tags: repository.state.tags.map((each) => (each === tag ? { ...each, objectId: full("abc") } : each)),
  };
  repository.fingerprint = "f2";
  await wait(10_000);
  const inputs = answerWith(answers, "head.switch", { ok: true, value: { kind: "moved" } });
  await click(button("Check out"));
  expect(inputs).toEqual([{ workspaceId: "a", target: { kind: "tag", name: "v2.3.1", objectId } }]);
  expect(heading()).toBe("v2.3.1 has changed in the meantime");
});

test("a tag and a branch of one name each have their own way to be checked out", async () => {
  const repository = fakeRepository(ordersApi());
  const { state } = repository;
  state.tags.push({ ...state.tags[0], name: "develop", objectId: full("7a6") });
  const { answers } = await open(repository);
  const inputs = answerWith(answers, "head.switch", { ok: true, value: { kind: "switched" } });
  await choose(within(graph()).getByTitle("Local branch: develop"), /^Switch to this branch/);
  await choose(within(graph()).getByTitle(/^Tag.*: develop$/), "Check out tag…");
  await click(button("Check out"));
  const develop = state.branches.find(({ name }) => name === "develop")!;
  expect(inputs).toEqual([
    { workspaceId: "a", target: { kind: "branch", name: "develop", objectId: develop.commit } },
    { workspaceId: "a", target: { kind: "tag", name: "develop", objectId: full("7a6") } },
  ]);
});

test("another workspace closes the warning and the place of a worktree, and nothing is sent", async () => {
  const fake = fakeHost({
    a: fakeRepository(ordersApi(), "first"),
    b: { ...fakeRepository(ordersApi(), "first"), fingerprint: "f2" },
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await choose(labelOf("v2.3.1"), "Check out tag…");
  await fake.focus("b");
  expect(screen.queryByRole("dialog")).toBeNull();
  await click(labelOf("fix/order-total"));
  expect(screen.getByRole("dialog")).toBeTruthy();
  await fake.focus("a");
  expect(screen.queryByRole("dialog")).toBeNull();
  const names = fake.takeRequests();
  expect(names).toContain("repo.open");
  expect(names).not.toContain("head.switch");
  expect(names).not.toContain("worktree.open");
});

test("Create and switch tells what stopped it: files in the way, or an end that nobody saw", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const create = async () => {
    await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create branch…");
    type("Name", "new");
    await click(button("Create and switch"));
  };
  answerWith(answers, "head.switch", { ok: false, error: IN_THE_WAY });
  await create();
  expect(dialog().textContent).toContain(
    "The branch was not created and no file was changed. Stash these files, or commit or discard them, then try again.",
  );
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(2);
  await click(button("Cancel"));
  const error: AppError = { code: "timeout", message: "Git is still at work.", unsettled: true };
  answerWith(answers, "head.switch", { ok: false, error });
  await create();
  expect(heading()).toBe("The result is not known");
  expect(dialog().textContent).toContain("Git may still have created and switched to new");
});

test("a request that breaks off is told, and the dialog can be closed", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const breaks = () => Promise.reject(Object.assign(new Error("The worker stopped"), { code: "worker_stopped" }));
  answers["head.switch"] = breaks;
  answers["branch.update"] = breaks;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const item of [/^Switch/, /^Update/]) {
    await choose(labelOf("develop"), item);
    // The worker had it, so nobody knows how far it came.
    expect(heading()).toBe("The result is not known");
    await click(button("Close"));
    expect(screen.queryByRole("dialog")).toBeNull();
  }
});

test("the view settings follow a change in the settings of Orca", async () => {
  const { setElsewhere } = await open(fakeRepository(ordersApi()));
  await click(screen.getByRole("checkbox", { name: "Tags", hidden: true }));
  expect(screen.queryByText("v2.3.1")).toBeNull();
  await setElsewhere("showTags", true);
  expect(screen.getByText("v2.3.1")).toBeTruthy();
  await setElsewhere("showRemoteBranches", false);
  expect(screen.queryByText("origin/main")).toBeNull();
});

const settingsScreen = () => screen.queryByRole("main", { name: "Repository settings" });
/** In the dialog, if there is one. */
const field = (label: string) =>
  within(screen.queryByRole("dialog") ?? document.body).getByLabelText<HTMLInputElement>(label);
const noteOf = (label: string) => document.getElementById(field(label).getAttribute("aria-describedby")!)!.textContent;
const inheritButtons = () => screen.queryAllByRole("button", { name: "Use the inherited value" });

async function openSettings(repository = fakeRepository(ordersApi())) {
  const fake = await open(repository);
  await click(button("Repository settings"));
  return fake;
}

async function enter(label: string, value: string): Promise<void> {
  fireEvent.change(field(label), { target: { value } });
  await settle();
}

async function submit(label: string): Promise<void> {
  fireEvent.submit(field(label).closest("form")!);
  await settle();
}

test("the settings show each value and where it comes from", async () => {
  await openSettings();
  expect([field("Name").value, field("Name").placeholder, noteOf("Name")]).toEqual([
    "",
    "Mina Park",
    "Inherited from global",
  ]);
  expect([field("Email").value, noteOf("Email")]).toEqual(["mina@orders.example", "Set in this repository"]);
  expect([field("Sign commits").checked, noteOf("Sign commits")]).toEqual([true, "Inherited from global: on"]);
  expect([field("Format").value, noteOf("Format")]).toEqual(["ssh", "Inherited from global"]);
  expect(inheritButtons()).toHaveLength(2);
  expect(screen.getByText("https://***@git.example/orders-api.git")).toBeTruthy();
  expect(field("Upstream of develop").value).toBe("origin/develop");
  await click(button("Back"));
  expect(settingsScreen()).toBeNull();
  expect(document.activeElement).toBe(button("Repository settings"));
});

test("a text is saved only on request, and removed to inherit again", async () => {
  const { inputsOf } = await openSettings();
  await enter("Name", " Mina P. ");
  expect(noteOf("Name")).toBe("Not saved yet");
  expect(inputsOf("settings.write")).toEqual([]);
  await submit("Name");
  await submit("Name");
  expect(inputsOf("settings.write")).toEqual([{ workspaceId: "a", key: "user.name", seen: [], value: "Mina P." }]);
  expect([field("Name").value, noteOf("Name")]).toEqual(["Mina P.", "Set in this repository"]);
  await click(inheritButtons()[0]);
  expect([field("Name").value, field("Name").placeholder]).toEqual(["", "Mina Park"]);
  expect(document.activeElement).toBe(field("Name"));
  await enter("Email", "  ");
  await submit("Email");
  expect(inputsOf("settings.write")).toHaveLength(2);
  fireEvent.keyDown(field("Email"), { key: "Escape" });
  expect(field("Email").value).toBe("mina@orders.example");
});

test("what is typed survives a new read and a way back to the graph", async () => {
  const repository = fakeRepository(ordersApi());
  await openSettings(repository);
  await enter("Name", "Half");
  repository.fingerprint = "f2";
  await wait(3_000);
  expect(field("Name").value).toBe("Half");
  await click(button("Back"));
  await click(button("Repository settings"));
  expect([field("Name").value, noteOf("Name")]).toEqual(["Half", "Not saved yet"]);
});

test("a second click waits for the first one, and a late read does not bring an old value back", async () => {
  const { answers, inputsOf } = await openSettings();
  const written = deferred<PluginRequestOutput<"settings.write">>();
  const write = answers["settings.write"];
  answers["settings.write"] = async (input) => {
    const result = await write(input);
    await written.promise;
    return result;
  };
  await click(field("Sign commits"));
  await click(field("Sign commits"));
  expect(field("Sign commits").checked).toBe(false);
  expect(inputsOf("settings.write")).toHaveLength(1);
  written.resolve({ ok: true, value: { kind: "changed" } });
  await settle();
  expect([field("Sign commits").checked, noteOf("Sign commits")]).toEqual([false, "Set in this repository"]);
});

test("a value that changed in the meantime is shown and what was typed stays", async () => {
  const { answers } = await openSettings();
  answers["settings.write"] = async () => ({ ok: true, value: { kind: "moved" } });
  await enter("Email", "new@example.com");
  await submit("Email");
  expect(screen.getByText("Something else has changed the user email")).toBeTruthy();
  expect(field("Email").value).toBe("new@example.com");
  const error: AppError = { code: "timeout", message: "Git took too long.", unsettled: true };
  answers["settings.write"] = async () => ({ ok: false, error });
  await submit("Email");
  expect(screen.getByText(/may still have changed the user email.*Look at the settings/)).toBeTruthy();
});

test("the screen belongs to its workspace, and a late answer still tells how it ended", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi(), "one"), b: fakeRepository(ordersApi(), "one") });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(button("Repository settings"));
  const late = deferred<PluginRequestOutput<"remote.remove">>();
  fake.answers["remote.remove"] = () => late.promise;
  await click(button("Remove mirror"));
  await click(within(dialog()).getByRole("button", { name: "Remove" }));
  await fake.focus("b");
  expect(settingsScreen()).toBeNull();
  late.resolve({ ok: true, value: { kind: "changed" } });
  await settle();
  expect(screen.getByText("Removed mirror")).toBeTruthy();
});

test("editing a remote never shows or sends what is hidden in its URL", async () => {
  const { inputsOf } = await openSettings();
  const seen = {
    name: "mirror",
    urls: ["https://***@git.example/orders-api.git"],
    pushUrls: ["ssh://***@push.git.example/orders-api.git"],
  };
  await click(button("Edit mirror"));
  expect(heading()).toBe("Edit mirror");
  expect(field("New URL").value).toBe("");
  const save = () => within(dialog()).getByRole("button", { name: "Save" });
  expect(save().getAttribute("aria-disabled")).toBe("true");
  await enter("New URL", "https://***@git.example/other.git");
  expect(save().getAttribute("aria-disabled")).toBe("true");
  await enter("New URL", "");
  await enter("Name", "backup");
  await submit("Name");
  expect(inputsOf("remote.edit")).toEqual([{ workspaceId: "a", seen, name: "backup", url: null }]);
  expect(button("Edit backup")).toBeTruthy();
  await click(button("Edit origin"));
  expect(field("URL").value).toBe("git@github.com:acme/orders-api.git");
});

test("adds a remote, and shows what is wrong with its name", async () => {
  const { inputsOf } = await openSettings();
  await click(button("Add"));
  await enter("Name", "origin");
  await enter("URL", "/srv/fork.git");
  expect(screen.getByText("A remote named origin already exists.")).toBeTruthy();
  await enter("Name", "a..b");
  await submit("Name");
  expect(screen.getByText("Git does not allow this name for a remote.")).toBeTruthy();
  await enter("Name", "fork");
  await submit("Name");
  expect(inputsOf("remote.add").at(-1)).toEqual({ workspaceId: "a", name: "fork", url: "/srv/fork.git" });
  expect(screen.getByText("Added fork. Refresh to get its branches")).toBeTruthy();
  expect(button("Edit fork")).toBeTruthy();
});

test("the hint about a missing upstream leads to its section, where it can be set", async () => {
  const { inputsOf } = await open(
    ordersWith(({ branches }) => ({ branches: branches.map((each) => ({ ...each, upstream: undefined })) })),
  );
  await click(button("Set upstream"));
  expect(document.activeElement?.textContent).toBe("Upstream branches");
  const select = field("Upstream of develop");
  expect(select.textContent).toBe("None");
  fireEvent.focus(select);
  await enter("Upstream of develop", "origin/develop");
  const upstream = { remote: "origin", branch: "develop" };
  expect(inputsOf("branch.follow")).toEqual([{ workspaceId: "a", name: "develop", seen: null, upstream }]);
  expect(field("Upstream of develop").value).toBe("origin/develop");
});

test.each([
  ["outside", "Orca cannot open the config file"],
  ["notListed", "Orca has no workspace for the main worktree"],
  ["listTruncated", "Could not find the workspace of the main worktree"],
  ["refused", "Orca could not open the config file"],
] as const)("a config file that is %s is shown by its path", async (kind, title) => {
  const { answers } = await openSettings();
  const path = "/code/orders-api/.git/config";
  answers["config.open"] = async () => ({ ok: true, value: { kind, path, detail: "Not here" } });
  await click(button("Open .git/config"));
  expect(heading()).toBe(title);
  expect(within(dialog()).getByText(path)).toBeTruthy();
});

test("settings that cannot be read offer another try", async () => {
  const fake = await open(fakeRepository(emptyOrdersApi()));
  failOnce(fake.answers, "settings.read", offline);
  await click(button("Repository settings"));
  expect(screen.getByRole("alert").textContent).toContain("Could not read the settings");
  await click(button("Try again"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("No local branches yet")).toBeTruthy();
});

/** Opens the settings of a repository whose config file a test can change as an editor does. */
async function openSettingsOf(settings: DevSettings, repository = fakeRepository(ordersApi())) {
  const fake = await open(repository);
  Object.assign(fake.answers, settingsAnswers(repository, settings));
  await click(button("Repository settings"));
  /** Lets the panel notice the change. */
  const notice = async () => {
    repository.fingerprint += "+";
    await wait(3_000);
  };
  return { ...fake, settings, notice };
}

const inDialog = (name: string) => within(dialog()).getByRole("button", { name });
const isOff = (element: HTMLElement) => element.getAttribute("aria-disabled") === "true";

test("a text does not overwrite a value that has changed since the user began to type", async () => {
  const { answers, settings, notice } = await openSettingsOf(designSettings());
  await enter("Email", "mine@example.com");
  settings.own["user.email"] = ["editor@example.com"];
  // The panel reads the settings in the background, and the field goes on showing what was typed.
  await notice();
  expect(field("Email").value).toBe("mine@example.com");
  await submit("Email");
  const saved = await answers["settings.read"]({ workspaceId: "a" });
  expect(saved.ok && saved.value.settings["user.email"].value).toBe("editor@example.com");
  expect(screen.getByText("Something else has changed the user email")).toBeTruthy();
});

test("a value that changed while the user typed is shown, and only then a save replaces it", async () => {
  const { settings, notice } = await openSettingsOf(designSettings());
  await enter("Email", "mine@example.com");
  settings.own["user.email"] = ["editor@example.com"];
  await click(button("Back"));
  await click(button("Repository settings"));
  const note = "Not saved yet. The saved value is now editor@example.com";
  expect([field("Email").value, noteOf("Email")]).toEqual(["mine@example.com", note]);
  await submit("Email");
  expect([settings.own["user.email"], noteOf("Email")]).toEqual([["editor@example.com"], note]);
  // Once more, before the second save.
  settings.own["user.email"] = [];
  await notice();
  expect(noteOf("Email")).toBe("Not saved yet. The saved value is gone");
  await submit("Email");
  expect(settings.own["user.email"]).toEqual([]);
  await submit("Email");
  expect([settings.own["user.email"], noteOf("Email")]).toEqual([["mine@example.com"], "Set in this repository"]);
});

test("a text that is typed back to the saved one is no draft", async () => {
  const { settings, notice } = await openSettingsOf(designSettings());
  await enter("Email", "x");
  await enter("Email", "mina@orders.example");
  settings.own["user.email"] = ["editor@example.com"];
  await notice();
  expect([field("Email").value, noteOf("Email")]).toEqual(["editor@example.com", "Set in this repository"]);
});

test("a text that cannot be saved says why", async () => {
  await openSettings();
  await enter("Email", " ");
  expect(field("Email").getAttribute("aria-invalid")).toBe("true");
  expect(noteOf("Email")).toBe("Not saved yet. Enter a value, or press the X to use the inherited one.");
  // This one has no value to remove.
  await enter("Name", " ");
  expect(noteOf("Name")).toBe("Not saved yet. Enter a value.");
  await enter("Name", "a\tb");
  expect(noteOf("Name")).toContain("line breaks or other control characters");
  expect(isOff(screen.getAllByRole("button", { name: "Save" })[0])).toBe(true);
});

test("a change shows as soon as a read that began after it is there, also while a newer one still runs", async () => {
  const { answers, notice } = await openSettingsOf(designSettings());
  const read = answers["settings.read"];
  const mine = deferred<void>();
  let count = 0;
  answers["settings.read"] = async (input) => {
    if (++count > 1) return new Promise(() => undefined);
    await mine.promise;
    return read(input);
  };
  await click(field("Sign commits"));
  await notice();
  expect(count).toBe(2);
  mine.resolve();
  await settle();
  expect([field("Sign commits").checked, noteOf("Sign commits")]).toEqual([false, "Set in this repository"]);
});

test("what is known about the tags of a remote goes when that has another URL", async () => {
  await open(fakeRepository(ordersApi()));
  await click(button("Fetch all remotes"));
  expect(tagTexts()).toContain("Tag, same on the remote: v2.3.1");
  await click(button("Repository settings"));
  await click(button("Edit origin"));
  await enter("URL", "/srv/other.git");
  await submit("URL");
  await click(button("Back"));
  expect(tagTexts()).toContain("Tag, remote not read yet: v2.3.1?");
});

test("a refresh that was running when its remote changed tells nothing about the new one", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const fetch = answers["remote.fetch"];
  const old = deferred<void>();
  answers["remote.fetch"] = async (input) => {
    await old.promise;
    return fetch(input);
  };
  await click(button("Fetch all remotes"));
  await click(button("Repository settings"));
  await click(button("Edit origin"));
  await enter("URL", "/srv/other.git");
  await submit("URL");
  await click(button("Back"));
  old.resolve();
  await settle();
  expect(tagTexts()).toContain("Tag, remote not read yet: v2.3.1?");
});

test("a save goes on while the settings are closed, and they show it when they open again", async () => {
  const { answers, settings } = await openSettingsOf(designSettings());
  const write = answers["settings.write"];
  const slow = deferred<void>();
  answers["settings.write"] = async (input) => {
    await slow.promise;
    return write(input);
  };
  await enter("Email", "first@example.com");
  await submit("Email");
  await click(field("Sign commits"));
  await click(button("Back"));
  await click(button("Repository settings"));
  expect([noteOf("Email"), field("Email").readOnly, field("Sign commits").checked]).toEqual(["Saving…", true, false]);
  slow.resolve();
  await settle();
  expect(settings.own["user.email"]).toEqual(["first@example.com"]);
  expect([field("Email").value, noteOf("Email")]).toEqual(["first@example.com", "Set in this repository"]);
  expect(field("Sign commits").checked).toBe(false);
});

test("a value that cannot be read after it has moved is not said to be there", async () => {
  const { answers, settings } = await openSettingsOf(designSettings());
  await enter("Email", "mine@example.com");
  settings.own["user.email"] = ["editor@example.com"];
  answers["settings.read"] = async () => ({ ok: false, error: { code: "git_failed", message: "Odd." } });
  await submit("Email");
  expect(screen.getByText("Nothing was saved.")).toBeTruthy();
  expect(noteOf("Email")).toBe("Not saved yet");
});

test("a new remote of a repository without commits is fetched in a terminal", async () => {
  await openSettings(fakeRepository(emptyOrdersApi()));
  await click(button("Add"));
  await enter("Name", "fork");
  await enter("URL", "/srv/fork.git");
  await submit("URL");
  expect(screen.getByText("Added fork. Run git fetch fork in a terminal to get its branches")).toBeTruthy();
});

test("a branch that is read-only says why, and a list that is cut off counts at least", async () => {
  const { answers } = await openSettings();
  const read = answers["settings.read"];
  const upstream = { remote: "origin", branch: "main" };
  answers["settings.read"] = async (input) => {
    const result = await read(input);
    if (!result.ok) return result;
    const branches = ["HEAD", "twice"].map((name) => ({ name, upstream, isGone: false, isReadOnly: true }));
    return { ok: true, value: { ...result.value, branches, branchesTruncated: true } };
  };
  await click(button("Back"));
  await click(button("Repository settings"));
  expect(noteOf("Upstream of HEAD")).toBe("Git takes this name for the current branch, read-only here");
  expect(noteOf("Upstream of twice")).toBe("Set more than once or in another file, read-only here");
  await click(button("Remove origin"));
  expect(dialog().textContent).toContain("At least 2 local branches lose their upstream.");
});

test("a value that an editor changes shows up, also when the settings are opened again", async () => {
  const { settings, notice } = await openSettingsOf(designSettings());
  settings.own["user.email"] = ["editor@example.com"];
  await notice();
  expect(field("Email").value).toBe("editor@example.com");
  await click(button("Back"));
  settings.own["user.email"] = [];
  await click(button("Repository settings"));
  expect([field("Email").value, field("Email").placeholder]).toEqual(["", "mina@home.example"]);
});

test("saving one text keeps what is typed into the other ones", async () => {
  await openSettings();
  await enter("Name", "Half");
  await enter("Signing key", "~/new.pub");
  await enter("Email", "new@example.com");
  await submit("Email");
  expect(noteOf("Email")).toBe("Set in this repository");
  expect([field("Name").value, field("Signing key").value]).toEqual(["Half", "~/new.pub"]);
  await click(screen.getAllByRole("button", { name: "Undo" })[0]);
  expect([field("Name").value, field("Signing key").value]).toEqual(["", "~/new.pub"]);
});

test("while a text is saved it cannot change, and a failure keeps it", async () => {
  const { answers, inputsOf } = await openSettings();
  const late = deferred<PluginRequestOutput<"settings.write">>();
  answers["settings.write"] = () => late.promise;
  await enter("Email", "new@example.com");
  await submit("Email");
  expect([field("Email").readOnly, noteOf("Email")]).toEqual([true, "Saving…"]);
  await submit("Email");
  fireEvent.keyDown(field("Email"), { key: "Escape" });
  await click(button("Undo"));
  await click(inheritButtons()[0]);
  expect(inputsOf("settings.write")).toHaveLength(1);
  late.resolve({ ok: false, error: { code: "repo_locked", message: "Another Git process is at work." } });
  await settle();
  expect(screen.getByText("Could not change the user email")).toBeTruthy();
  expect([field("Email").readOnly, field("Email").value, noteOf("Email")]).toEqual([
    false,
    "new@example.com",
    "Not saved yet",
  ]);
});

test("what is typed for one repository never shows in another one", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi(), "one"), b: fakeRepository(ordersApi(), "two") });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(button("Repository settings"));
  await enter("Email", "half");
  await fake.focus("b");
  expect(settingsScreen()).toBeNull();
  await click(button("Repository settings"));
  expect(field("Email").value).toBe("mina@orders.example");
  await submit("Email");
  expect(fake.inputsOf("settings.write")).toEqual([]);
  expect(fake.inputsOf("settings.read").at(-1)).toEqual({ workspaceId: "b" });
});

test("a save that ends after the way to another worktree is told, and the text is not left as unsaved", async () => {
  const one = fakeRepository(ordersApi(), "one");
  const fake = fakeHost({ a: one, b: one });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(button("Repository settings"));
  const late = deferred<void>();
  const write = fake.answers["settings.write"];
  fake.answers["settings.write"] = async (input) => {
    await late.promise;
    await write(input);
    return { ok: true, value: { kind: "changed", warning: { code: "git_failed", message: "Something is left." } } };
  };
  await enter("Email", "new@example.com");
  await submit("Email");
  await fake.focus("b");
  expect(settingsScreen()).toBeNull();
  late.resolve();
  await settle();
  expect(screen.getByText("Changed the user email")).toBeTruthy();
  expect(screen.getByText("Something is left.")).toBeTruthy();
  await click(button("Repository settings"));
  expect([field("Email").value, noteOf("Email")]).toEqual(["new@example.com", "Set in this repository"]);
});

test("a slow read does not replace a newer one", async () => {
  const { answers, settings, notice } = await openSettingsOf(designSettings());
  const read = answers["settings.read"];
  const old = await read({ workspaceId: "a" });
  const slow = deferred<typeof old>();
  answers["settings.read"] = () => slow.promise;
  await notice();
  answers["settings.read"] = read;
  settings.own["user.email"] = ["newest@example.com"];
  await notice();
  slow.resolve(old);
  await settle();
  expect(field("Email").value).toBe("newest@example.com");
});

test("settings that were read stay when a later read fails, next to the reason", async () => {
  const { answers, notice } = await openSettingsOf(designSettings());
  failOnce(answers, "settings.read", { ...offline, detail: "fatal: bad config line 9" });
  await enter("Name", "Half");
  await notice();
  expect(screen.getByRole("alert").textContent).toContain("fatal: bad config line 9");
  expect([field("Name").value, field("Email").value]).toEqual(["Half", "mina@orders.example"]);
  await click(button("Try again"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(field("Name").value).toBe("Half");
});

test("nothing that comes from another place can be changed", async () => {
  const { inputsOf } = await openSettingsOf(readOnlySettings());
  await click(field("Sign commits"));
  await submit("Email");
  expect(field("Email").readOnly).toBe(true);
  expect(field("Format").disabled).toBe(true);
  expect(noteOf("Format")).toBe("Set in the environment of Git, read-only here");
  expect(inputsOf("settings.write")).toEqual([]);
  // Only the signing key is a value of the repository that counts.
  expect(inheritButtons()).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Remove shared" })).toBeNull();
  await click(button("Edit origin"));
  expect(within(dialog()).queryByLabelText("URL")).toBeNull();
  expect(dialog().textContent).toContain("It has 2 URLs");
  await enter("Name", "backup");
  await submit("Name");
  expect(inputsOf("remote.edit")).toMatchObject([{ name: "backup", url: null }]);
});

test("the switch and the format save at once, and inherit again", async () => {
  const { inputsOf } = await openSettings();
  await click(field("Sign commits"));
  await enter("Format", "x509");
  expect([noteOf("Sign commits"), noteOf("Format")]).toEqual(["Set in this repository", "Set in this repository"]);
  const signing = screen.getByRole("region", { name: "Signing" });
  const inherit = () => within(signing).getAllByRole("button", { name: "Use the inherited value" });
  await click(inherit()[0]);
  await click(inherit()[0]);
  expect([field("Sign commits").checked, field("Format").value]).toEqual([true, "ssh"]);
  expect(inputsOf("settings.write")).toEqual([
    { workspaceId: "a", key: "commit.gpgsign", seen: [], value: "false" },
    { workspaceId: "a", key: "gpg.format", seen: [], value: "x509" },
    { workspaceId: "a", key: "commit.gpgsign", seen: ["false"], value: null },
    { workspaceId: "a", key: "gpg.format", seen: ["x509"], value: null },
  ]);
});

test("a remote that changed while its dialog was open is left as it is", async () => {
  const { answers, settings, notice, inputsOf } = await openSettingsOf(designSettings());
  await click(button("Edit origin"));
  settings.remotes = settings.remotes.map((each) => (each.name === "origin" ? { ...each, urls: ["/editor"] } : each));
  await notice();
  await enter("URL", "/mine");
  await submit("URL");
  expect(inputsOf("remote.edit")).toMatchObject([{ seen: { urls: ["git@github.com:acme/orders-api.git"] } }]);
  expect(heading()).toBe("Something else has changed origin");
  await click(inDialog("Close"));
  expect(screen.getByText("/editor")).toBeTruthy();

  await click(button("Remove origin"));
  answers["remote.remove"] = async () => ({ ok: true, value: { kind: "moved" } });
  await click(inDialog("Remove"));
  expect(heading()).toBe("Something else has changed origin");
  await click(inDialog("Close"));
  expect(button("Remove origin")).toBeTruthy();
});

test("a remote is removed once, and the dialog says which branches lose their upstream", async () => {
  const { answers, inputsOf } = await openSettings();
  const late = deferred<PluginRequestOutput<"remote.remove">>();
  answers["remote.remove"] = () => late.promise;
  await click(button("Remove mirror"));
  expect(dialog().textContent).not.toContain("upstream");
  await click(inDialog("Cancel"));
  await click(button("Remove origin"));
  expect(dialog().textContent).toContain("4 local branches lose their upstream.");
  await click(inDialog("Remove"));
  await click(inDialog("Removing…"));
  await click(inDialog("Cancel"));
  expect(heading()).toBe("Remove origin?");
  expect(inputsOf("remote.remove")).toHaveLength(1);
  late.resolve({ ok: false, error: { code: "timeout", message: "Git took too long.", unsettled: true } });
  await settle();
  expect(heading()).toBe("The result is not known");
  expect(dialog().textContent).toMatch(/may still have removed origin.*Look at the settings/);
});

test("adding a remote is sent once, and what is left behind is told", async () => {
  const { answers, inputsOf } = await openSettings();
  const late = deferred<PluginRequestOutput<"remote.add">>();
  answers["remote.add"] = () => late.promise;
  await click(button("Add"));
  for (const url of ["-x", "https://***@git.example/x", "https://a b@git.example/x"]) {
    await enter("Name", "fork");
    await enter("URL", url);
    expect(isOff(inDialog("Add")), url).toBe(true);
    await submit("URL");
  }
  expect(inputsOf("remote.add")).toEqual([]);
  await enter("URL", " https://ada:s3cret@git.example/x ");
  await submit("URL");
  await submit("URL");
  expect(inputsOf("remote.add")).toEqual([{ workspaceId: "a", name: "fork", url: "https://ada:s3cret@git.example/x" }]);
  const warning: AppError = { code: "git_failed", message: "Git left a part as it was.", detail: "warning: x" };
  late.resolve({ ok: true, value: { warning } });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Git left a part as it was.")).toBeTruthy();
  expect(document.body.innerHTML).not.toContain("s3cret");
});

test("an upstream is removed as the user saw it, also one that is gone or local", async () => {
  const { inputsOf } = await openSettings(
    ordersWith(({ branches }) => ({
      branches: branches.map((each) => {
        if (each.name === "develop") return { ...each, upstream: { ...upstreamOf("origin", "old"), gone: true } };
        return { ...each, upstream: each.name === "main" ? upstreamOf(".", "develop") : undefined };
      }),
    })),
  );
  expect(field("Upstream of develop").textContent).toContain("origin/old (gone)");
  expect(field("Upstream of main").textContent).toContain("develop (local)");
  for (const name of ["develop", "main"]) {
    await enter(`Upstream of ${name}`, "");
    expect(field(`Upstream of ${name}`).value).toBe("");
  }
  expect(inputsOf("branch.follow")).toEqual([
    { workspaceId: "a", name: "develop", seen: { remote: "origin", branch: "old" }, upstream: null },
    { workspaceId: "a", name: "main", seen: { remote: ".", branch: "develop" }, upstream: null },
  ]);
});

test("an upstream that could not be set shows the one that is there", async () => {
  const { answers } = await openSettings();
  const late = deferred<PluginRequestOutput<"branch.follow">>();
  answers["branch.follow"] = () => late.promise;
  const select = () => field("Upstream of develop");
  fireEvent.focus(select());
  await enter("Upstream of develop", "origin/main");
  expect(select().value).toBe("origin/main");
  late.resolve({ ok: false, error: { code: "git_failed", message: "origin/main does not exist anymore." } });
  await settle();
  expect(select().value).toBe("origin/develop");
  expect(screen.getByText("Could not change the upstream of develop")).toBeTruthy();
  expect(screen.getByText("origin/main does not exist anymore.")).toBeTruthy();
});

test("the menu of a branch leads to its upstream only where that is missing", async () => {
  await open(fakeRepository(ordersApi()));
  fireEvent.contextMenu(labelOf("develop"));
  expect(menuTexts()).not.toContain("Set upstream…");
  await choose(labelOf("fix/order-total"), "Set upstream…");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Upstream branches");
});

test("a push without a remote leads to the remotes, and closes its dialog", async () => {
  const repository = ordersWith(({ branches }) => ({
    remotes: [],
    remoteBranches: [],
    branches: branches.map((each) => ({ ...each, upstream: undefined })),
  }));
  const { inputsOf } = await open(repository);
  await click(button("Push"));
  expect(heading()).toBe("There is no remote to push to");
  await click(inDialog("Open settings"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Remotes");
  expect(inputsOf("ref.push")).toEqual([]);
});

test("a repository without commits says that its settings are ready, and saves them", async () => {
  const { inputsOf } = await open(fakeRepository(emptyOrdersApi()));
  expect(screen.getByText(/Settings are ready to use\.$/)).toBeTruthy();
  await click(button("Repository settings"));
  await enter("Name", "First");
  await submit("Name");
  expect(noteOf("Name")).toBe("Set in this repository");
  expect(inputsOf("settings.write")).toHaveLength(1);
  await click(button("Back"));
  expect(document.activeElement).toBe(button("Repository settings"));
});

test("opening the config file reads the settings again, and tells a late refusal after the dialog was closed", async () => {
  const { answers, takeRequests } = await openSettings();
  takeRequests();
  await click(button("Open .git/config"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Opened .git/config")).toBeTruthy();
  expect(takeRequests()).toEqual(expect.arrayContaining(["config.open", "settings.read"]));

  const late = deferred<PluginRequestOutput<"config.open">>();
  answers["config.open"] = () => late.promise;
  await click(button("Open .git/config"));
  await click(inDialog("Close"));
  const path = "/code/orders-api/.git/config";
  late.resolve({ ok: true, value: { kind: "notListed", path } });
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(new RegExp(path))).toBeTruthy();
});

test("a change elsewhere does not undo a click that is still being saved", async () => {
  const { host, setElsewhere } = await open(fakeRepository(ordersApi()));
  const save = host.writeSetting;
  const slow = deferred<void>();
  host.writeSetting = async (key, value) => {
    await slow.promise;
    await save(key, value);
  };
  await click(screen.getByRole("checkbox", { name: "Tags", hidden: true }));
  host.writeSetting = save;
  await setElsewhere("showRemoteBranches", false);
  expect(screen.queryByText("origin/main")).toBeNull();
  expect(screen.queryByText("v2.3.1")).toBeNull();
  slow.resolve();
  await settle();
  expect(screen.queryByText("v2.3.1")).toBeNull();
  await setElsewhere("showTags", true);
  expect(screen.getByText("v2.3.1")).toBeTruthy();
});

const list = (name: "Branches" | "Tags") => screen.getByRole("main", { name });
const refRow = (name: string) => button(`More actions for ${name}`).closest("li")!;
const refTexts = (element: HTMLElement) =>
  within(element)
    .getAllByRole("listitem")
    .map((item) =>
      [...item.querySelectorAll(".ref-name, .ref-note")].map(({ textContent }) => textContent).join(" | "),
    );

/** Opens the repository on one of its lists. */
async function openList(view: "Branches" | "Tags", repository = fakeRepository(refsOrdersApi())) {
  const opened = await open(repository);
  await click(button(view));
  return opened;
}

test("the branches are listed by where they are, with their distance to the remote and their age", async () => {
  await openList("Branches");
  expect(button("Branches").getAttribute("aria-current")).toBe("page");
  expect(button("Graph").hasAttribute("aria-current")).toBe(false);
  expect(refTexts(screen.getByRole("region", { name: "Local" }))).toEqual([
    "feature/webhook-retry | 2 to push · 4 min",
    "develop | Up to date · 1 h",
    "fix/order-total | Worktree, not on origin · 2 h",
    "hotfix/mask-tokens | 1 to push · 3 d",
    "main | Up to date · 6 d",
    "spike/pool | Worktree folder missing · 8 d",
  ]);
  expect(refTexts(screen.getByRole("region", { name: "origin" }))).toEqual([
    "develop | 1 h",
    "feature/webhook-retry | 3 h",
    "hotfix/mask-tokens | 6 d",
    "main | 6 d",
  ]);
  const pushes = within(list("Branches")).getAllByRole("button", { name: /^Push / });
  expect(pushes.map((each) => each.getAttribute("aria-label"))).toEqual([
    "Push fix/order-total",
    "Push hotfix/mask-tokens",
  ]);
});

test("a list keeps the bar and only the buttons that are for it, and the search has no tabs", async () => {
  await openList("Branches");
  expect(screen.getByText("2 to push, up to date with origin")).toBeTruthy();
  expect(button("Fetch all remotes")).toBeTruthy();
  expect(button("Repository settings")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Find commits" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Choose visible labels" })).toBeNull();
  expect(screen.queryByRole("main", { name: "Commit graph" })).toBeNull();
  await click(button("Graph"));
  await click(button("Find commits"));
  expect(screen.queryByRole("navigation", { name: "Views" })).toBeNull();
});

test("the lists show also what the graph hides, and stay open in another worktree of the repository", async () => {
  const main = fakeRepository(ordersApi());
  const fake = fakeHost({ a: main, b: { ...main, state: detachedOrdersApi().state } });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await fake.setElsewhere("showRemoteBranches", false);
  await fake.setElsewhere("showTags", false);
  await click(button("Tags"));
  expect(refTexts(list("Tags"))).toHaveLength(3);
  await click(button("Branches"));
  expect(refTexts(screen.getByRole("region", { name: "origin" }))).toHaveLength(3);
  await fake.focus("b");
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
  expect(list("Branches")).toBeTruthy();
});

test("a page of the graph that cannot be read is no news for a list", async () => {
  const { answers } = await open(fakeRepository(largeOrdersApi(450)));
  answers["graph.page"] = async () => ({ ok: false, error: offline });
  fireEvent.scroll(graph(), { target: { scrollTop: 290 * 44 } });
  await settle();
  expect(screen.getByRole("status").textContent).toContain("Could not read older commits.");
  await click(button("Branches"));
  expect(screen.queryByRole("status")).toBeNull();
  answers["repo.check"] = async () => ({ ok: false, error: offline });
  await wait(3_000);
  expect(screen.getByRole("status").textContent).toContain("Last checked");
});

test("a row and its menu lead to the commit in the graph, which gets the focus", async () => {
  await openList("Branches");
  await click(button("Show origin/feature/webhook-retry in the graph"));
  expect(currentRow()).toContain("Extract the webhook sender");
  expect(within(details()).getByRole("heading", { name: "Extract the webhook sender" })).toBeTruthy();
  expect(document.activeElement).toBe(graph());

  await click(button("Tags"));
  button("Show v2.2.0 in the graph").focus();
  await choose(refRow("v2.2.0"), "Show in graph");
  expect(currentRow()).toContain("Release 2.2.0");
  expect(document.activeElement).toBe(graph());
});

test("a list has the menus of the labels without a title, and marks the row of the menu alone", async () => {
  await openList("Branches");
  const markedRows = () => [...document.querySelectorAll(".ref-marked .ref-name")].map((each) => each.textContent);
  await click(button("More actions for main"));
  const menu = screen.getByRole("menu", { name: "Actions for main" });
  expect(menu.querySelector(".popover-title")).toBeNull();
  expect(menuTexts()).toEqual([
    "Show in graph",
    "Push to originUp to date",
    "Update from originNo checkout needed",
    "Switch to this branch",
    "Merge into current branchAlready in it",
    "Rebase current branch onto thisAlready on top of it",
    "Create branch from here…",
    "Rename…",
    "Delete…",
  ]);
  expect(menu.querySelector(".menu-item-separated")?.textContent).toContain("Push to origin");
  // `origin/main` is on the same commit.
  expect(document.querySelectorAll(".ref-marked")).toHaveLength(1);
  await click(screen.getByRole("menuitem", { name: "Rename…" }));
  expect(markedRows()).toEqual(["main"]);
  await click(button("Cancel"));
  expect(markedRows()).toEqual([]);

  const show = button("Show origin/main in the graph");
  show.focus();
  fireEvent.keyDown(show, { key: "F10", shiftKey: true });
  expect(menuTexts()).toEqual([
    "Show in graph",
    "Switch to this branchCreates a local branch if there is none",
    "Merge into current branchAlready in it",
    "Rebase current branch onto thisAlready on top of it",
    "Create branch from here…",
    "Delete from origin…",
  ]);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(show);
});

test("a branch is pushed from its row, and asks for the remote where there are two", async () => {
  const { inputsOf } = await openList(
    "Branches",
    ordersWith(() => ({ remotes: ["origin", "fork"] })),
  );
  await click(button("Push fix/order-total"));
  expect(inputsOf("ref.push")).toEqual([]);
  await wait(1_000);
  await click(within(dialog()).getByRole("button", { name: "Push" }));
  expect(inputsOf("ref.push")).toEqual([
    { workspaceId: "a", kind: "branch", name: "fix/order-total", objectId: full("b07a9d4"), remote: "origin" },
  ]);
  await wait(3_000);
  expect(refRow("fix/order-total").textContent).toContain("Worktree, up to date");
  expect(screen.queryByRole("button", { name: "Push fix/order-total" })).toBeNull();
});

test("a new branch starts at HEAD and marks no row, and there is none before the first commit of a branch", async () => {
  const repository = fakeRepository(ordersApi());
  const { inputsOf } = await openList("Branches", repository);
  await click(button("New branch"));
  expect(document.querySelector(".ref-marked")).toBeNull();
  type("Name", "topic");
  await click(button("Create"));
  expect(inputsOf("branch.create")).toEqual([{ workspaceId: "a", name: "topic", commit: full("9f3c1e2") }]);
  await wait(3_000);
  expect(refRow("topic")).toBeTruthy();

  const head = { kind: "unborn" as const, name: "fresh" };
  Object.assign(repository, { state: { ...repository.state, head }, fingerprint: "f9" });
  await wait(3_000);
  expect(screen.queryByRole("button", { name: "New branch" })).toBeNull();
});

test("the filter finds names in any case, marks them, and stays while another tab is open", async () => {
  await openList("Branches");
  const filter = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Filter branches" });
  type("Filter branches", " ORDER ");
  expect(refTexts(list("Branches"))).toEqual(["fix/order-total | Worktree, not on origin · 2 h"]);
  expect(list("Branches").querySelector("mark")?.textContent).toBe("order");
  expect(screen.queryByRole("region", { name: "origin" })).toBeNull();
  await click(button("Tags"));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Filter tags" }).value).toBe("");
  type("Filter tags", "nothing");
  expect(screen.getByText("No tags match this filter.")).toBeTruthy();
  await click(button("Branches"));
  expect(filter().value).toBe(" ORDER ");

  await click(button("Clear filter"));
  expect(filter().value).toBe("");
  expect(document.activeElement).toBe(filter());
  expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
  type("Filter branches", "origin");
  expect(screen.getByText("No branches match this filter.")).toBeTruthy();
  fireEvent.keyDown(filter(), { key: "Escape", isComposing: true });
  expect(filter().value).toBe("origin");
  fireEvent.keyDown(filter(), { key: "Escape" });
  expect(filter().value).toBe("");
});

test("a section closes and keeps the count of what the filter finds", async () => {
  await openList("Branches");
  const header = () => within(screen.getByRole("region", { name: "origin" })).getByRole("button", { name: /^origin/ });
  await click(header());
  expect(header().getAttribute("aria-expanded")).toBe("false");
  expect(within(screen.getByRole("region", { name: "origin" })).queryAllByRole("listitem")).toEqual([]);
  type("Filter branches", "main");
  expect(header().textContent).toBe("origin1");
  await click(button("Tags"));
  await click(button("Branches"));
  expect(header().getAttribute("aria-expanded")).toBe("false");
  await click(header());
  expect(refTexts(screen.getByRole("region", { name: "origin" }))).toEqual(["main | 6 d"]);
});

test("the tags say how they compare once the remote has been read, and only a new one offers a push", async () => {
  await openList("Tags", fakeRepository(ordersApi()));
  expect(refTexts(list("Tags"))[0]).toBe("v2.4.0-rc.1 | Refresh to compare with origin · 1 d");
  await click(button("Fetch all remotes"));
  expect(refTexts(list("Tags"))).toEqual([
    "v2.4.0-rc.1 | Not on origin · 1 d",
    "v2.3.1 | Same on origin · 6 d",
    "v2.3.0 | Differs from origin · 12 d",
  ]);
  expect(list("Tags").querySelector(".ref-differs")?.textContent).toBe("Differs from origin");
  const pushes = within(list("Tags")).getAllByRole("button", { name: /^Push / });
  expect(pushes.map((each) => each.getAttribute("aria-label"))).toEqual(["Push v2.4.0-rc.1"]);
  await click(button("Show v2.3.0 in the graph"));
  expect(within(details()).getByText("Differs from origin")).toBeTruthy();
});

test("a tag of something else than a commit is listed without a way to the graph", async () => {
  const tag = { name: "tree", objectId: full("7ee"), commit: null, at: null };
  await openList(
    "Tags",
    ordersWith(({ tags }) => ({ tags: [...tags, tag], remotes: [] })),
  );
  expect(refTexts(list("Tags")).at(-1)).toBe("tree | ");
  expect(screen.queryByRole("button", { name: "Show tree in the graph" })).toBeNull();
  fireEvent.contextMenu(refRow("tree"));
  expect(menuTexts()).toEqual(["Push…Only this tag", "Delete…"]);
});

test("without tags or branches a list says how to make one, and offers no way to make a tag", async () => {
  await openList(
    "Tags",
    ordersWith(() => ({ tags: [] })),
  );
  expect(screen.getByText("No tags yet")).toBeTruthy();
  expect(screen.getByText("To create one, right-click a commit in the graph.")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: /new|create/i })).toBeNull();
  cleanup();

  const { state } = detachedOrdersApi();
  await openList(
    "Branches",
    ordersWith(() => ({ ...state, branches: [], remoteBranches: [] })),
  );
  expect(screen.getByText("No branches yet")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(button("New branch")).toBeTruthy();
});

test("a list that is cut says so, also when nothing is left of it", async () => {
  const cut = { branchesTruncated: true, remoteBranchesTruncated: true, tagsTruncated: true };
  await openList(
    "Branches",
    ordersWith(() => ({ ...cut, tags: [] })),
  );
  type("Filter branches", "nothing");
  expect(screen.getByText("Older local branches are not shown.")).toBeTruthy();
  expect(screen.getByText("Older remote branches are not shown.")).toBeTruthy();
  await click(button("Tags"));
  expect(screen.getByText("Older tags are not shown.")).toBeTruthy();
  expect(screen.queryByText("No tags yet")).toBeNull();
});

test("the deletion of a remote branch asks only with what the worker takes", async () => {
  const { inputsOf } = await openList("Branches", fakeRepository(ordersApi()));
  await choose(refRow("origin/develop"), "Delete from origin…");
  await wait(1_000);
  await click(within(dialog()).getByRole("button", { name: /Delete/ }));
  await wait(3_000);
  await choose(refRow("main"), "Delete…");
  await wait(1_000);
  await click(screen.getByRole("radio", { name: /^Both/ }));
  await click(within(dialog()).getByRole("button", { name: /^Delete/ }));
  const inputs = inputsOf("branch.lost");
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toMatchObject({ remoteBranch: { branch: "develop", commit: full("c8e52f1") } });
  expect(inputs[1]).toMatchObject({ remoteBranch: { branch: "main", commit: full("e64f7d8") } });
  for (const input of inputs) expect(input).not.toHaveProperty("remoteBranch.at");
});

test("tags that arrive in an empty list fill the panel", async () => {
  const repository = ordersWith(() => ({ tags: [] }));
  await openList("Tags", repository);
  expect(screen.getByText("No tags yet")).toBeTruthy();
  const [tag] = ordersApi().state.tags;
  const tags = Array.from({ length: 40 }, (_, index) => ({ ...tag, name: `v1.${index}` }));
  Object.assign(repository, { state: { ...repository.state, tags }, fingerprint: "f2" });
  await wait(3_000);
  // 660 pixels have room for 15 rows of 44.
  expect(within(list("Tags")).getAllByRole("listitem").length).toBeGreaterThanOrEqual(15);
});

test("a date that JavaScript cannot hold does not take the panel down", async () => {
  await openList(
    "Tags",
    ordersWith(({ tags }) => ({ tags: [{ ...tags[0], at: 99_999_999_999_999 }] })),
  );
  expect(within(list("Tags")).getAllByRole("listitem")).toHaveLength(1);
});

test("a tag leads to a commit that the graph has not read yet", async () => {
  const large = largeOrdersApi(2_500);
  const old = large.commits[2_400];
  const tag = { name: "v0.1.0", objectId: old.hash, commit: old.hash, at: old.committedAt };
  const repository = fakeRepository({ ...large, state: { ...large.state, tags: [tag] } });
  const { takeRequests } = await openList("Tags", repository);
  takeRequests();
  await click(button("Show v0.1.0 in the graph"));
  expect(takeRequests()).toContain("graph.page");
  await wait(100);
  // One more row for the uncommitted changes. The row is in view, whatever its place there.
  const offset = 2_401 * 44 - graph().scrollTop;
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThanOrEqual(660 - 44);
  fireEvent.scroll(graph());
  expect(currentRow()).toContain(old.subject);
  expect(document.activeElement).toBe(graph());
});

test("another worktree closes what a list has open, and another repository starts with its graph", async () => {
  const main = fakeRepository(ordersApi());
  const fake = fakeHost({
    a: main,
    b: { ...main, state: detachedOrdersApi().state },
    c: fakeRepository(ordersApi(), "other"),
  });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(button("Branches"));
  type("Filter branches", "main");
  await click(button("More actions for main"));
  await fake.focus("b");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.querySelector(".ref-marked")).toBeNull();
  await choose(refRow("main"), "Rename…");
  expect(dialog()).toBeTruthy();
  await fake.focus("a");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector(".ref-marked")).toBeNull();
  expect(refTexts(list("Branches"))).toHaveLength(2);

  await fake.focus("c");
  expect(title()).toBe("other");
  expect(graph()).toBeTruthy();
  await click(button("Branches"));
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Filter branches" }).value).toBe("");
});

test("a branch that goes away or gets another name while it is marked leaves no other row marked", async () => {
  const repository = fakeRepository(ordersApi());
  const { inputsOf } = await openList("Branches", repository);
  const { state } = repository;
  const marked = () => [...document.querySelectorAll(".ref-marked .ref-name")].map((each) => each.textContent);
  await choose(refRow("main"), "Rename…");
  expect(marked()).toEqual(["main"]);
  const branches = state.branches.map((each) => (each.name === "main" ? { ...each, name: "trunk" } : each));
  Object.assign(repository, { state: { ...state, branches }, fingerprint: "f2" });
  await wait(3_000);
  expect(refRow("trunk")).toBeTruthy();
  expect(marked()).toEqual([]);
  await click(button("Cancel"));

  await click(button("More actions for trunk"));
  const others = branches.filter(({ name }) => name !== "trunk");
  Object.assign(repository, { state: { ...state, branches: others }, fingerprint: "f3" });
  await wait(3_000);
  expect(screen.queryByRole("button", { name: "More actions for trunk" })).toBeNull();
  expect(marked()).toEqual([]);
  // The menu is still about the branch that is gone, and not about the one that took its place.
  await click(screen.getByRole("menuitem", { name: "Delete…" }));
  expect(dialog().textContent).toContain("trunk");
  expect(inputsOf("ref.delete")).toEqual([]);
});

test("without a current branch every row can be pushed, and a new branch starts at the detached commit", async () => {
  const { inputsOf } = await openList("Branches", fakeRepository(detachedOrdersApi()));
  const row = refRow("feature/webhook-retry");
  expect(row.textContent).toContain("2 to push");
  expect(within(row).getByRole("button", { name: "Push feature/webhook-retry" })).toBeTruthy();
  expect(document.querySelector(".ref-current")).toBeNull();
  await click(button("New branch"));
  type("Name", "topic");
  await click(button("Create"));
  expect(inputsOf("branch.create")).toEqual([{ workspaceId: "a", name: "topic", commit: full("2e91c05") }]);
});

test("a list of a host that does not answer keeps its rows, filter and way to the graph", async () => {
  const { answers } = await openList("Tags");
  answers["repo.check"] = async () => ({ ok: false, error: offline });
  await wait(3_000);
  expect(screen.getByRole("status").textContent).toContain("Last checked");
  type("Filter tags", "2.2.4");
  expect(refTexts(list("Tags"))).toHaveLength(1);
  await click(button("Show v2.2.4 in the graph"));
  expect(currentRow()).toContain("Release 2.2.4");
  expect(screen.getByRole("status").textContent).toContain("Last checked");
});

test("a repository without commits has no tabs", async () => {
  await open(fakeRepository(emptyOrdersApi()));
  expect(screen.getByText("No commits yet")).toBeTruthy();
  expect(screen.queryByRole("navigation", { name: "Views" })).toBeNull();
});

test("a list gives way to the failure of another worktree, and is there again once that can be reached", async () => {
  const main = fakeRepository(ordersApi());
  const fake = fakeHost({ a: main, b: { ...main, state: detachedOrdersApi().state } });
  const openNow = fake.answers["repo.open"];
  fake.answers["repo.open"] = async (input) =>
    input.workspaceId === "b" ? { ok: false, error: unreachable } : openNow(input);
  const triesOfB = () => fake.inputsOf("repo.open").filter((input) => JSON.stringify(input).includes('"b"')).length;
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(button("Branches"));
  await click(button("More actions for main"));

  await fake.focus("b");
  const isFailure = () => {
    expect(screen.getByText("Could not reach build-01")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Views" })).toBeNull();
    expect(screen.queryByRole("main", { name: "Branches" })).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  };
  isFailure();
  // While it waits, events change nothing on the screen.
  await fake.focus("b");
  await wait(19_999);
  isFailure();
  expect(triesOfB()).toBe(1);
  // The one that waited has failed too, and the next one is 40 seconds away.
  await wait(1);
  isFailure();
  expect(triesOfB()).toBe(2);

  fake.answers["repo.open"] = openNow;
  await click(button("Try again"));
  expect(triesOfB()).toBe(3);
  expect(graph()).toBeTruthy();
  await click(button("Branches"));
  expect(screen.getByText("Detached at 2e91c05")).toBeTruthy();
  expect(refRow("main")).toBeTruthy();
});

test("a list whose host is lost keeps its filter, and only its button checks before the interval is over", async () => {
  const repository = fakeRepository(ordersApi());
  repository.repo.host = "build-01";
  const { answers, focus, takeRequests } = await openList("Branches", repository);
  type("Filter branches", "main");
  const check = answers["repo.check"];
  answers["repo.check"] = async () => ({ ok: false, error: unreachable });
  await wait(10_000);
  expect(screen.getByRole("status").textContent).toContain("build-01 is not answering.");
  takeRequests();
  await focus("a");
  await wait(19_000);
  expect(takeRequests()).toEqual([]);

  answers["repo.check"] = check;
  await click(button("Try again"));
  expect(takeRequests()).toEqual(["repo.check"]);
  expect(screen.queryByRole("status")).toBeNull();
  expect(refTexts(list("Branches"))).toHaveLength(2);
});

test("a failed id lookup keeps the open list and its filter", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()) });
  render(<App host={fake.host} />);
  await fake.focusWithoutId("workspace a");
  await click(button("Branches"));
  type("Filter branches", "main");
  fake.answers["workspace.focused"] = async () => ({ ok: false, error: offline });
  await fake.focusWithoutId("workspace a");
  expect(screen.getByRole("status").textContent).toContain(offline.message);
  expect(refTexts(list("Branches"))).toHaveLength(2);
  expect(fake.inputsOf("repo.open")).toHaveLength(1);
});

test("the conflict screen names the sides and asks before taking one", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = {
    ...repository.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
  };
  const { answers } = await open(repository);
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
      files: [{ path: "internal/webhook/sender.go", kind: "bothModified" }],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry webhook delivery with backoff" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix order total" },
    },
  });
  answers["conflict.open"] = async () => ({
    ok: true,
    value: { kind: "refused", path: "/code/orders-api/internal/webhook/sender.go", detail: "no editor" },
  });
  expect(screen.getByRole("status").textContent).toContain("Merging");
  await click(button("Resolve"));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
  expect(screen.getByText("Changed on both sides")).toBeTruthy();
  expect(screen.getAllByText(/feature\/webhook-retry/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/ours|theirs/i)).toBeNull();
  await click(screen.getByRole("button", { name: "Actions for internal/webhook/sender.go" }));
  await click(screen.getByRole("menuitem", { name: "Use the whole file from feature/webhook-retry…" }));
  expect(heading()).toBe("Use all of sender.go from feature/webhook-retry?");
  expect(dialog().textContent).toContain("What fix/order-total changed in this file is dropped");
  await click(button("Cancel"));
  await click(screen.getByRole("button", { name: /sender.goChanged on both sides/ }));
  expect(screen.getByText(/Orca could not open this file/)).toBeTruthy();
  expect(screen.getByText(/\/code\/orders-api\/internal\/webhook\/sender\.go/)).toBeTruthy();
});

test("stash delete asks first, and creating a branch says a clean apply deletes the stash", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  await open(repository);
  await click(button("Stashes"));
  expect(screen.getByText(/shares these stashes/)).toBeTruthy();
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: "Delete…" }));
  expect(heading()).toBe("Delete this stash?");
  await click(button("Cancel"));
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: "Create branch from stash…" }));
  expect(dialog().textContent).toContain("A stash that applies cleanly is then deleted.");
});

test("a merge can fast-forward or always make a merge commit", async () => {
  const { answers, inputsOf } = await open(fakeRepository(ordersApi()));
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(heading()).toBe("Merge fix/order-total into feature/webhook-retry?");
  expect(screen.getByRole("heading", { name: "Adds 2 commits" })).toBeTruthy();
  // Both sides have commits, so there is nothing to choose.
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByText("Both branches have new commits, so Git makes a merge commit.")).toBeTruthy();
  await click(button("Cancel"));

  const review = answers["history.review"];
  answers["history.review"] = async (input) => {
    const answer = await review(input);
    return answer.ok && answer.value.kind === "ready"
      ? { ok: true, value: { ...answer.value, fastForward: true } }
      : answer;
  };
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await click(screen.getByRole("radio", { name: /^Always create a merge commit/ }));
  await click(within(dialog()).getByRole("button", { name: "Merge" }));
  expect(screen.getByText("Merged fix/order-total")).toBeTruthy();
  expect(inputsOf("history.merge")).toEqual([
    {
      workspaceId: "a",
      action: "merge",
      commit: full("b07a9d4"),
      ref: "refs/heads/fix/order-total",
      head: full("9f3c1e2"),
      branch: "feature/webhook-retry",
      noFf: true,
    },
  ]);
});

test("dirty files offer a stash before a merge starts", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answers["history.review"] = async () => ({
    ok: true,
    value: { kind: "dirty", files: ["internal/webhook/sender.go"] },
  });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(heading()).toBe("Stash your changes first");
  expect(screen.getByText(/Merging starts from a clean state/)).toBeTruthy();
  // The offered dialog takes the place of the open one.
  await click(button("Stash changes…"));
  expect(heading()).toBe("Stash 2 changes");
});

test("rebase, cherry-pick and revert open their confirmation", async () => {
  await open(fakeRepository(ordersApi()));
  await choose(labelOf("fix/order-total"), "Rebase current branch onto this…");
  expect(heading()).toBe("Rebase feature/webhook-retry onto fix/order-total?");
  expect(screen.getByRole("heading", { name: "Moves 4 commits" })).toBeTruthy();
  await click(button("Cancel"));
  fireEvent.contextMenu(rowOf("Add delivery attempt table").querySelector("button")!);
  await click(screen.getByRole("menuitem", { name: "Cherry-pick…" }));
  expect(heading()).toBe("Cherry-pick onto feature/webhook-retry?");
  await click(button("Cancel"));
  fireEvent.contextMenu(rowOf("Add delivery attempt table").querySelector("button")!);
  await click(screen.getByRole("menuitem", { name: "Revert…" }));
  expect(heading()).toBe("Revert 41d0b7a?");
  expect(dialog().textContent).toContain(
    "A new commit on feature/webhook-retry undoes these changes. The original stays in the history.",
  );
});

test("an operation in progress disables update and history actions, and git am has no Resolve", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = {
    ...repository.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
  };
  await open(repository);
  expect(button("Update").getAttribute("aria-disabled")).toBe("true");
  expect(button("Update").title).toBe("Finish the merge first");
  fireEvent.contextMenu(rowOf("Add delivery attempt table").querySelector("button")!);
  expect(screen.getByRole("menuitem", { name: /Cherry-pick/ }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("menuitem", { name: /Merge into current branch/ }).getAttribute("aria-disabled")).toBe(
    "true",
  );

  cleanup();
  const am = fakeRepository(ordersApi());
  am.state = { ...am.state, operation: { kind: "am" } };
  await open(am);
  expect(screen.getByRole("status").textContent).toContain("git am in progress");
  expect(screen.getByRole("status").textContent).toContain("Finish it in a terminal");
  expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
});

test("stash save can include untracked files, and a stash can be applied from the list", async () => {
  const repository = fakeRepository(ordersApi());
  const { inputsOf } = await open(repository);
  await click(button("Stash…"));
  expect(heading()).toBe("Stash 2 changes");
  await click(screen.getByRole("checkbox", { name: /^Include 1 untracked file/ }));
  expect(heading()).toBe("Stash 3 changes");
  await click(within(dialog()).getByRole("button", { name: "Stash" }));
  expect(screen.getByText("Stashed the changes")).toBeTruthy();
  expect(inputsOf("stash.save")).toEqual([{ workspaceId: "a", message: "", includeUntracked: true }]);

  cleanup();
  repository.state = { ...repository.state, stashCount: 1, changedFiles: 0 };
  repository.fingerprint = "f2";
  await open(repository);
  await click(button("Stashes"));
  await click(within(screen.getByRole("main", { name: "Stashes" })).getByRole("button", { name: /^WIP on / }));
  await click(button("Apply"));
  expect(screen.getByText("Applied the stash")).toBeTruthy();
});

test("marking the last conflict resolved enables Continue, and unresolved stash conflicts have no Continue", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = {
    ...repository.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
  };
  const { answers } = await open(repository);
  let files = [{ path: "internal/webhook/sender.go", kind: "bothModified" as const }];
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: files.length === 0 ? ["internal/webhook/sender.go"] : [],
      summary: repository.state.operation,
      files,
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry webhook delivery with backoff" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix order total" },
    },
  });
  answers["conflict.resolve"] = async () => {
    files = [];
    repository.state = {
      ...repository.state,
      operation: { kind: "merge", target: full("b07a9d4"), conflicts: 0 },
    };
    repository.fingerprint = "f2";
    return { ok: true, value: { kind: "stopped" } };
  };
  answers["operation.continue"] = async () => {
    repository.state = { ...repository.state, operation: null };
    repository.fingerprint = "f3";
    return { ok: true, value: { kind: "done" } };
  };
  await click(button("Resolve"));
  expect(button("Continue merge").getAttribute("aria-disabled")).toBe("true");
  await click(button("Mark internal/webhook/sender.go resolved"));
  expect(screen.getByRole("heading", { name: "Resolved 1" })).toBeTruthy();
  expect(button("Continue merge").getAttribute("aria-disabled")).not.toBe("true");
  await click(button("Continue merge"));
  expect(screen.getByText("Merged fix/order-total")).toBeTruthy();

  cleanup();
  const leftover = fakeRepository(ordersApi());
  leftover.state = { ...leftover.state, operation: { kind: "conflicts", conflicts: 1 } };
  const opened = await open(leftover);
  opened.answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "conflicts", conflicts: 1 },
      files: [{ path: "internal/webhook/sender.go", kind: "bothModified" }],
      ours: { name: "Current files", hash: null, subject: null },
      theirs: { name: "Incoming files", hash: null, subject: null },
    },
  });
  await click(button("Resolve"));
  expect(screen.getByRole("heading", { name: "Unresolved conflicts" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Continue/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Abort…" })).toBeNull();
});

test("files in the way of a switch open the stash dialog", async () => {
  const { answers, inputsOf } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "head.switch", { ok: false, error: IN_THE_WAY });
  await choose(labelOf("hotfix/mask-tokens"), /^Switch to this branch/);
  expect(heading()).toBe("Your changes conflict with hotfix/mask-tokens");
  // The offered dialog takes the place of the open one.
  await click(button("Stash changes…"));
  expect(heading()).toBe("Stash 2 changes");
  // The end of a double click or a held Enter on that offer does not stash.
  const save = within(dialog()).getByRole("button", { name: "Stash" });
  fireEvent.click(save, { detail: 2 });
  await settle();
  expect(inputsOf("stash.save")).toEqual([]);
  expect(fireEvent.keyDown(screen.getByLabelText("Message (optional)"), { key: "Enter", repeat: true })).toBe(false);
});

const THE_TARGET = { hash: full("7ac4410"), subject: "Extract the webhook sender", author: "Mina Park" };
const READY: HistoryReview = { kind: "ready", target: THE_TARGET, commits: [THE_TARGET], commitCount: 1 };

test.each([
  ["Merge…", "Merge origin/feature/webhook-retry into feature/webhook-retry?"],
  ["Rebase…", "Rebase feature/webhook-retry onto origin/feature/webhook-retry?"],
])("an update that needs a merge or a rebase opens that confirmation (%s)", async (offer, title) => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead: 2, behind: 1 } });
  answers["history.review"] = async () => ({ ok: true, value: READY });
  await click(button("Update"));
  expect(heading()).toBe("feature/webhook-retry has its own commits");
  // The offered dialog takes the place of the update.
  await click(button(offer));
  expect(heading()).toBe(title);
});

test("another branch with commits of its own offers no merge or rebase", async () => {
  const { answers } = await open(fakeRepository(behindOrdersApi()));
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead: 1, behind: 3 } });
  await choose(labelOf("develop"), /^Update from origin/);
  expect(heading()).toBe("develop has its own commits");
  // Merge and rebase only change the current branch.
  expect(dialogButtons()).toEqual(["Close"]);
});

test("history review names why it cannot start", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answers["history.review"] = async () => ({ ok: true, value: { kind: "ignored", files: ["secret.log"] } });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(heading()).toBe("fix/order-total would overwrite ignored files");
  expect(screen.getByText("secret.log")).toBeTruthy();
  await click(button("Close"));

  answers["history.review"] = async () => ({ ok: true, value: { kind: "noIdentity" } });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(heading()).toBe("Git needs your name and email");
  await click(button("Open settings"));
  expect(screen.getByRole("main", { name: "Repository settings" })).toBeTruthy();
  await click(button("Back"));

  answers["history.review"] = async () => ({ ok: true, value: { kind: "nothing" } });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("fix/order-total is already in feature/webhook-retry")).toBeTruthy();

  answers["history.review"] = async () => ({ ok: true, value: { kind: "detachedRebase" } });
  await choose(labelOf("fix/order-total"), "Rebase current branch onto this…");
  expect(dialog().textContent).toContain("Rebase needs a current branch.");
  await click(button("Close"));

  answers["history.review"] = async () => ({
    ok: true,
    value: { kind: "unrelated", detail: "fatal: refusing to merge unrelated histories" },
  });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(heading()).toBe("fix/order-total shares no history with your branch");
  expect(screen.getByText("fatal: refusing to merge unrelated histories")).toBeTruthy();
  await click(button("Close"));

  answers["history.review"] = async () => ({ ok: true, value: { kind: "moved" } });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("The repository has changed")).toBeTruthy();
});

test("a stopped merge opens the conflict screen, leftover markers ask again, and a rebase can be skipped", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  answers["history.merge"] = async () => {
    repository.state = {
      ...repository.state,
      operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
    };
    repository.fingerprint = "f2";
    return { ok: true, value: { kind: "stopped" } };
  };
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
      files: [{ path: "internal/webhook/sender.go", kind: "bothModified" }],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry webhook delivery with backoff" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix order total" },
    },
  });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await click(within(dialog()).getByRole("button", { name: "Merge" }));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();

  cleanup();
  const markers = fakeRepository(ordersApi());
  markers.state = {
    ...markers.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 0 },
  };
  const opened = await open(markers);
  opened.answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "merge", target: full("b07a9d4"), conflicts: 0 },
      files: [],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix" },
    },
  });
  opened.answers["operation.continue"] = async (input) =>
    input.confirmMarkers
      ? { ok: true, value: { kind: "done" } }
      : { ok: true, value: { kind: "markers", files: ["internal/webhook/sender.go"] } };
  await click(button("Resolve"));
  await click(button("Continue merge"));
  expect(heading()).toBe("A file still has conflict markers");
  expect(within(dialog()).getByTitle("internal/webhook/sender.go")).toBeTruthy();
  await click(button("Continue anyway"));
  expect(screen.getByText("Merged fix/order-total")).toBeTruthy();

  cleanup();
  const rebase = fakeRepository(ordersApi());
  rebase.state = {
    ...rebase.state,
    operation: {
      kind: "rebase",
      onto: full("b07a9d4"),
      branch: "feature/webhook-retry",
      step: 1,
      total: 2,
      conflicts: 0,
    },
  };
  const rebasing = await open(rebase);
  expect(screen.getByRole("status").textContent).toContain("Rebasing");
  rebasing.answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: {
        kind: "rebase",
        onto: full("b07a9d4"),
        branch: "feature/webhook-retry",
        step: 1,
        total: 2,
        conflicts: 0,
      },
      files: [],
      ours: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix" },
      theirs: { name: "9f3c1e2 Retry", hash: full("9f3c1e2"), subject: "Retry" },
      current: { hash: full("9f3c1e2"), subject: "Retry webhook delivery with backoff", author: "Mina Park" },
    },
  });
  rebasing.answers["operation.skip"] = async () => {
    rebase.state = { ...rebase.state, operation: null };
    rebase.fingerprint = "f2";
    return { ok: true, value: { kind: "done" } };
  };
  await click(button("Resolve"));
  expect(screen.getByText("Commit 1 of 2")).toBeTruthy();
  expect(screen.getByText("Retry webhook delivery with backoff", { selector: ".commit-chip span" })).toBeTruthy();
  await click(button("Skip…"));
  expect(heading()).toBe("Skip this commit?");
  await click(button("Skip commit"));
  expect(screen.getByText("Skipped the commit")).toBeTruthy();
});

test("a deleted conflict offers keep or delete, and stash apply-and-delete or branch work from the list", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = {
    ...repository.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
  };
  const { answers } = await open(repository);
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
      files: [{ path: "internal/webhook/sender.go", kind: "deletedByThem" }],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix" },
    },
  });
  await click(button("Resolve"));
  expect(screen.getByText("Deleted on fix/order-total")).toBeTruthy();
  await click(screen.getByRole("button", { name: "Actions for internal/webhook/sender.go" }));
  expect(screen.getByRole("menuitem", { name: /^Keep the file…/ })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: /^Delete the file…/ })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /Use / })).toBeNull();
  await click(screen.getByRole("menuitem", { name: /^Keep the file…/ }));
  expect(heading()).toBe("Keep sender.go?");

  cleanup();
  const stashes = fakeRepository(ordersApi());
  stashes.state = { ...stashes.state, stashCount: 1, changedFiles: 0 };
  await open(stashes);
  await click(button("Stashes"));
  await click(within(screen.getByRole("main", { name: "Stashes" })).getByRole("button", { name: /^WIP on / }));
  await click(button("Apply and delete"));
  expect(screen.getByText("Applied, stash deleted")).toBeTruthy();

  cleanup();
  stashes.state = { ...stashes.state, stashCount: 1 };
  stashes.fingerprint = "f2";
  const branched = await open(stashes);
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: "Create branch from stash…" }));
  type("Name", "from-stash");
  await click(button("Create and switch"));
  expect(screen.getByText("Created and switched to from-stash")).toBeTruthy();
  expect(branched.inputsOf("stash.branch")).toEqual([
    {
      ...{ workspaceId: "a", index: 0, hash: "0".padEnd(40, "a"), name: "from-stash" },
      ...{ head: full("9f3c1e2"), branch: "feature/webhook-retry" },
    },
  ]);
});

test("a stash branch that overlaps changes shows the files in the way", async () => {
  const stashes = fakeRepository(ordersApi());
  stashes.state = { ...stashes.state, stashCount: 1 };
  const { answers } = await open(stashes);
  answers["stash.branch"] = async () => ({ ok: true, value: { kind: "overlap", files: ["src/in-the-way.ts"] } });
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: "Create branch from stash…" }));
  type("Name", "from-stash");
  await click(button("Create and switch"));
  expect(heading()).toBe("This stash overlaps your changes");
  expect(within(dialog()).getByRole("listitem").textContent).toContain("in-the-way.ts");
});

test("an empty stashes tab cannot save, and a busy switch offers Resolve", async () => {
  const empty = fakeRepository(ordersApi());
  empty.state = { ...empty.state, stashCount: 0, changedFiles: 0 };
  await open(empty);
  await click(button("Stashes"));
  expect(screen.getByText(/No stashes/)).toBeTruthy();
  expect(button("Stash…").getAttribute("aria-disabled")).toBe("true");

  cleanup();
  const busy = fakeRepository(ordersApi());
  const { answers } = await open(busy);
  answers["head.switch"] = async () => ({ ok: true, value: { kind: "busy" } });
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
      files: [{ path: "internal/webhook/sender.go", kind: "bothModified" }],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix" },
    },
  });
  await choose(labelOf("hotfix/mask-tokens"), /^Switch to this branch/);
  expect(heading()).toBe("An operation is in progress");
  expect(dialog().textContent).toContain("Finish it first. Nothing was changed.");
  busy.state = {
    ...busy.state,
    operation: { kind: "merge", target: full("b07a9d4"), conflicts: 1 },
  };
  await click(button("Resolve"));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("files in the way of an update open the stash dialog, which saves the typed message once", async () => {
  const { answers, inputsOf } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "branch.update", { ok: false, error: IN_THE_WAY });
  await click(button("Update"));
  await click(button("Stash changes…"));
  expect(heading()).toBe("Stash 2 changes");
  type("Message (optional)", "before the update");
  const saving = deferred<PluginRequestOutput<"stash.save">>();
  answers["stash.save"] = () => saving.promise;
  await click(within(dialog()).getByRole("button", { name: "Stash" }));
  await click(within(dialog()).getByRole("button", { name: "Stashing…" }));
  expect(inputsOf("stash.save")).toEqual([{ workspaceId: "a", message: "before the update", includeUntracked: false }]);
  saving.resolve({ ok: true, value: { kind: "done" } });
  await settle();
  expect(screen.getByText("Stashed the changes")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(inputsOf("branch.update")).toHaveLength(1);
});

test("files in the way of Create and switch open the stash dialog", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "head.switch", { ok: false, error: IN_THE_WAY });
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create branch…");
  type("Name", "new");
  await click(button("Create and switch"));
  await click(button("Stash changes…"));
  expect(heading()).toBe("Stash 2 changes");
});

test("an operation in progress during Create and switch opens the conflicts", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const summary = { kind: "merge" as const, target: full("b07a9d4"), conflicts: 1 };
  answers["head.switch"] = async () => ({ ok: true, value: { kind: "busy" } });
  answers["operation.read"] = async () => ({
    ok: true,
    value: {
      token: "t1",
      resolved: [],
      summary,
      files: [{ path: "internal/webhook/sender.go", kind: "bothModified" }],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry" },
      theirs: { name: "fix/order-total", hash: full("b07a9d4"), subject: "Fix" },
    },
  });
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Create branch…");
  type("Name", "new");
  await click(button("Create and switch"));
  expect(heading()).toBe("An operation is in progress");
  repository.state = { ...repository.state, operation: summary };
  await click(button("Resolve"));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("a stash after a dirty merge does not start that merge, and the dialog keeps what was typed", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers, inputsOf } = await open(repository);
  answers["history.review"] = async () => ({ ok: true, value: { kind: "dirty", files: ["a.go"] } });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await click(button("Stash changes…"));
  type("Message (optional)", "kept");
  repository.fingerprint = "f2";
  await wait(3_000);
  expect(screen.getByLabelText<HTMLInputElement>("Message (optional)").value).toBe("kept");
  await click(within(dialog()).getByRole("button", { name: "Stash" }));
  expect(screen.getByText("Stashed the changes")).toBeTruthy();
  expect(inputsOf("stash.save")).toEqual([{ workspaceId: "a", message: "kept", includeUntracked: false }]);
  expect(inputsOf("history.review")).toHaveLength(1);
  expect(inputsOf("history.merge")).toEqual([]);
});

test("the merge offered after a diverged update reviews the upstream and runs only when confirmed", async () => {
  const { answers, inputsOf } = await open(fakeRepository(ordersApi()));
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead: 2, behind: 1 } });
  answers["history.review"] = async () => ({ ok: true, value: READY });
  await choose(labelOf("feature/webhook-retry"), "Update from origin");
  await click(button("Merge…"));
  expect(heading()).toBe("Merge origin/feature/webhook-retry into feature/webhook-retry?");
  expect(inputsOf("history.review")).toEqual([
    {
      workspaceId: "a",
      action: "merge",
      commit: full("7ac4410"),
      ref: "refs/remotes/origin/feature/webhook-retry",
      head: full("9f3c1e2"),
      branch: "feature/webhook-retry",
    },
  ]);
  const merge = within(dialog()).getByRole("button", { name: "Merge" });
  fireEvent.click(merge, { detail: 2 });
  await settle();
  expect(inputsOf("history.merge")).toEqual([]);
  await click(merge);
  expect(screen.getByText("Merged origin/feature/webhook-retry")).toBeTruthy();
  expect(inputsOf("history.merge")).toEqual([
    {
      workspaceId: "a",
      action: "merge",
      commit: full("7ac4410"),
      ref: "refs/remotes/origin/feature/webhook-retry",
      head: full("9f3c1e2"),
      branch: "feature/webhook-retry",
    },
  ]);
});

test("a diverged update from a local upstream offers a rebase onto that branch", async () => {
  const repository = fakeRepository(ordersApi());
  const [current] = repository.state.branches;
  current.upstream = { ...current.upstream!, remote: ".", branch: "main" };
  const { answers, inputsOf } = await open(repository);
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead: 2, behind: 1 } });
  await click(button("Update"));
  await click(button("Rebase…"));
  expect(heading()).toBe("Rebase feature/webhook-retry onto main?");
  expect(inputsOf("history.review")).toEqual([
    {
      workspaceId: "a",
      action: "rebase",
      commit: full("e64f7d8"),
      ref: "refs/heads/main",
      head: full("9f3c1e2"),
      branch: "feature/webhook-retry",
    },
  ]);
});

test("a diverged update while HEAD is detached offers no merge or rebase", async () => {
  const { answers } = await open(fakeRepository(detachedOrdersApi()));
  answerWith(answers, "branch.update", { ok: true, value: { kind: "diverged", ahead: 1, behind: 3 } });
  await choose(labelOf("develop"), /^Update from origin/);
  expect(heading()).toBe("develop has its own commits");
  expect(dialogButtons()).toEqual(["Close"]);
});

test("a stash branch that overlaps many changes says that there are more", async () => {
  const stashes = fakeRepository(ordersApi());
  stashes.state = { ...stashes.state, stashCount: 1 };
  const { answers } = await open(stashes);
  answers["stash.branch"] = async () => ({
    ok: true,
    value: { kind: "overlap", files: ["src/in-the-way.ts"], filesTruncated: true },
  });
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: "Create branch from stash…" }));
  type("Name", "from-stash");
  await click(button("Create and switch"));
  expect(heading()).toBe("This stash overlaps your changes");
  expect(within(dialog()).getByText("There are more.")).toBeTruthy();
  expect(dialogButtons()).toEqual(["Close"]);
});

const MERGE: OperationSummary = { kind: "merge", target: full("c8e52f1"), conflicts: 0 };
const REBASE: OperationSummary = {
  kind: "rebase",
  onto: full("c8e52f1"),
  branch: "feature/webhook-retry",
  step: 1,
  total: 2,
  conflicts: 0,
};
const PICK: OperationSummary = { kind: "cherryPick", commit: full("3bb7d29"), conflicts: 0 };
const SENDER = "internal/webhook/sender.go";
const CURRENT = { hash: full("41d0b7a"), subject: "Add delivery attempt table", author: "Mina Park" };

/** The conflict screen of an operation. `operation.read` answers with `now.value`. */
async function openScreen(summary: OperationSummary, read: Partial<OperationRead> = {}, repo = ordersApi().repo) {
  const repository = fakeRepository({ ...ordersApi(), repo });
  repository.state = { ...repository.state, operation: summary };
  const fake = await open(repository);
  const now: { value: OperationRead } = {
    value: {
      token: "t1",
      resolved: [],
      summary,
      files: [],
      ours: { name: "feature/webhook-retry", hash: full("9f3c1e2"), subject: "Retry webhook delivery with backoff" },
      theirs: { name: "develop", hash: full("c8e52f1"), subject: "Merge branch ‘fix/order-total’ into develop" },
      ...read,
    },
  };
  fake.answers["operation.read"] = async () => ({ ok: true, value: now.value });
  await click(button("Resolve"));
  /** As after a change outside the panel: the next check reads everything again. */
  const changeOutside = async () => {
    repository.fingerprint += "+";
    await wait(3_000);
  };
  return { ...fake, repository, now, changeOutside };
}

/** A click that was meant for the dialog, after the time in which a double click ends. */
async function confirmDialog(name: string) {
  await click(within(dialog()).getByRole("button", { name }));
}

const disabled = (element: HTMLElement) => element.getAttribute("aria-disabled") === "true";

test.each([
  ["Cherry-pick…", "Cherry-pick which side of this merge?", "Compared with", "history.pick", "Cherry-pick"],
  ["Revert…", "Revert which side of this merge?", "Goes back to", "history.revert", "Revert"],
] as const)("%s of a merge names each side by what it takes", async (item, question, words, request, run) => {
  const { inputsOf } = await open(fakeRepository(ordersApi()));
  await choose(rowOf("Merge branch ‘fix/order-total’ into develop").querySelector("button")!, item);
  expect(heading()).toBe(question);
  // `-m 1` compares with the first parent, so it takes what the second one added.
  expect(screen.getAllByRole("radio").map((radio) => radio.closest("label")!.textContent)).toEqual([
    `What fix/order-total added${words} 2e91c05 Return 409 on duplicate order keys`,
    `What 2e91c05 Return 409 on duplicate order keys added${words} b07a9d4 Round order totals once, at the end`,
  ]);
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /^What fix\/order-total added/ }).checked).toBe(true);
  // The end of a double click on what opened this does not run it.
  fireEvent.click(within(dialog()).getByRole("button", { name: run }), { detail: 2 });
  await settle();
  expect(inputsOf(request)).toEqual([]);
  await confirmDialog(run);
  expect(inputsOf(request)).toEqual([expect.objectContaining({ commit: full("c8e52f1"), mainline: 1 })]);

  await choose(rowOf("Merge branch ‘fix/order-total’ into develop").querySelector("button")!, item);
  await click(screen.getByRole("radio", { name: /^What 2e91c05/ }));
  await confirmDialog(run);
  expect(inputsOf(request)[1]).toMatchObject({ mainline: 2 });
});

test("a confirmation keeps the token of when it opened, and a moved operation is read again", async () => {
  const { answers, inputsOf, now, changeOutside, takeRequests } = await openScreen(MERGE);
  answers["operation.abort"] = async () => ({ ok: true, value: { kind: "moved" } });
  await click(button("Abort…"));
  now.value = { ...now.value, token: "t2" };
  await changeOutside();
  takeRequests();
  await confirmDialog("Abort merge");
  expect(inputsOf("operation.abort")).toEqual([{ workspaceId: "a", token: "t1" }]);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("The operation has changed")).toBeTruthy();
  expect(takeRequests()).toContain("operation.read");
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("nothing on the conflict screen acts while a change runs", async () => {
  const { answers, inputsOf } = await openScreen(MERGE, { files: [{ path: SENDER, kind: "bothModified" }] });
  const resolving = deferred<PluginRequestOutput<"conflict.resolve">>();
  answers["conflict.resolve"] = () => resolving.promise;
  await click(button(`Mark ${SENDER} resolved`));
  expect(disabled(button(`Mark ${SENDER} resolved`))).toBe(true);
  expect(disabled(button("Abort…"))).toBe(true);
  await click(button(`Mark ${SENDER} resolved`));
  await click(button("Abort…"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await click(button(`Actions for ${SENDER}`));
  expect(disabled(screen.getByRole("menuitem", { name: /from develop/ }))).toBe(true);
  expect(inputsOf("conflict.resolve")).toHaveLength(1);
});

test.each<[string, AppError, string, string]>([
  [
    "Git is still at work",
    { code: "timeout", message: "Git is still at work.", unsettled: true },
    "The result is not known",
    "Git is still at work. Abort may or may not have finished.",
  ],
  [
    "the connection is lost",
    { code: "host_unreachable", message: "The connection was lost.", unsettled: true },
    "build-01 stopped answering",
    "Abort may or may not have finished. The state shown here was read again.",
  ],
])("an end that nobody saw is not told as a failure: %s", async (_case, error, title, text) => {
  const { answers, takeRequests } = await openScreen(MERGE, {}, { ...ordersApi().repo, host: "build-01" });
  answers["operation.abort"] = async () => ({ ok: false, error });
  await click(button("Abort…"));
  takeRequests();
  await confirmDialog("Abort merge");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(title)).toBeTruthy();
  expect(document.body.textContent).toContain(text);
  expect(takeRequests()).toContain("operation.read");
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("a late read of the conflicts does not replace a newer one", async () => {
  const { answers, now, changeOutside } = await openScreen(MERGE);
  const late = deferred<PluginRequestOutput<"operation.read">>();
  const answer = answers["operation.read"];
  answers["operation.read"] = () => late.promise;
  await changeOutside();
  answers["operation.read"] = answer;
  now.value = { ...now.value, files: [{ path: "new.go", kind: "bothAdded" }] };
  await changeOutside();
  late.resolve({ ok: true, value: { ...now.value, files: [] } });
  await settle();
  expect(screen.getByRole("heading", { name: "To resolve 1" })).toBeTruthy();
});

test("an operation that ends outside the panel closes the screen and says so", async () => {
  const { repository, now, changeOutside } = await openScreen(MERGE);
  repository.state = { ...repository.state, operation: null };
  now.value = { ...now.value, summary: null };
  await changeOutside();
  expect(screen.queryByRole("heading", { name: "Merge in progress" })).toBeNull();
  expect(screen.getByText("The merge already ended")).toBeTruthy();
});

test("the next question ignores the end of a double click on the one before", async () => {
  const { answers, inputsOf } = await openScreen(MERGE);
  answers["operation.continue"] = async () => ({ ok: true, value: { kind: "markers", files: [SENDER] } });
  await click(button("Continue merge"));
  fireEvent.click(within(dialog()).getByRole("button", { name: "Continue anyway" }), { detail: 2 });
  await settle();
  expect(inputsOf("operation.continue")).toEqual([{ workspaceId: "a", token: "t1" }]);
});

test("an empty cherry-pick offers only skip and abort, both confirmed", async () => {
  const { inputsOf } = await openScreen(PICK, { empty: "already", current: CURRENT });
  expect(screen.getByRole("heading", { name: "These changes are already on your branch" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Continue/ })).toBeNull();
  await click(button("Abort…"));
  expect(heading()).toBe("Abort the cherry-pick?");
  await click(button("Keep cherry-picking"));
  await click(button("Skip commit…"));
  expect(heading()).toBe("Skip this commit?");
  expect(inputsOf("operation.skip")).toEqual([]);
  await confirmDialog("Skip commit");
  expect(inputsOf("operation.skip")).toEqual([{ workspaceId: "a", token: "t1" }]);
});

test("a resolved cherry-pick is not called empty, and can be continued", async () => {
  await openScreen(PICK, { current: CURRENT });
  expect(screen.queryByText("These changes are already on your branch")).toBeNull();
  expect(disabled(button("Continue cherry-pick"))).toBe(false);
});

test.each([
  ["Skip…", "Skip this commit?"],
  ["Abort…", "Abort the rebase?"],
])("%s of a rebase says what is lost", async (action, title) => {
  await openScreen(REBASE, { current: CURRENT });
  await click(button(action));
  expect(heading()).toBe(title);
  expect(dialog().textContent).toContain("Edits to tracked files that you made since it stopped are lost");
  if (action === "Skip…") expect(within(dialog()).getByText("Add delivery attempt table")).toBeTruthy();
});

test.each([
  [
    "deletedByUs",
    "Deleted on feature/webhook-retry",
    ["Keep the file…As changed on develop", "Delete the file…As on feature/webhook-retry"],
  ],
  [
    "addedByUs",
    "Added on feature/webhook-retry",
    ["Keep the file…As added on feature/webhook-retry", "Delete the file…As on develop"],
  ],
  [
    "addedByThem",
    "Added on develop",
    ["Keep the file…As added on develop", "Delete the file…As on feature/webhook-retry"],
  ],
  ["bothDeleted", "Deleted on both sides", ["Delete the file…Deleted on both sides"]],
] as const)("a %s conflict offers only the sides that exist", async (kind, note, choices) => {
  await openScreen(MERGE, { files: [{ path: SENDER, kind }] });
  expect(screen.getByText(note)).toBeTruthy();
  await click(button(`Actions for ${SENDER}`));
  expect(menuTexts()).toEqual(["Open in the editor", ...choices, "Copy path"]);
});

test("taking one side names the file and both sides", async () => {
  const { inputsOf } = await openScreen(MERGE, { files: [{ path: SENDER, kind: "bothModified" }] });
  await click(button(`Actions for ${SENDER}`));
  await click(screen.getByRole("menuitem", { name: "Use the whole file from develop…" }));
  expect(heading()).toBe("Use all of sender.go from develop?");
  expect(dialog().textContent).not.toContain(SENDER);
  expect(dialog().textContent).toContain("What feature/webhook-retry changed in this file is dropped");
  await confirmDialog("Use develop’s file");
  expect(inputsOf("conflict.resolve")).toEqual([{ workspaceId: "a", token: "t1", path: SENDER, side: "theirs" }]);
});

test("taking one side of a file shows its folder when another file has the same name", async () => {
  await openScreen(MERGE, {
    files: [
      { path: SENDER, kind: "bothModified" },
      { path: "internal/mail/sender.go", kind: "bothModified" },
    ],
  });
  await click(button(`Actions for ${SENDER}`));
  await click(screen.getByRole("menuitem", { name: "Use the whole file from develop…" }));
  expect(dialog().textContent).toContain(SENDER);
});

test("a binary file is named as one", async () => {
  await openScreen(MERGE, { files: [{ path: "flow.png", kind: "bothModified", binary: true }] });
  expect(screen.getByText("Binary, changed on both sides")).toBeTruthy();
});

test("a merge marks its commit, until another one is selected", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  const marked = () => [...document.querySelectorAll(".row-selected")].map((row) => row.textContent);
  const made = { ...repository.commits[0], hash: full("abc1234"), parents: [full("9f3c1e2"), full("b07a9d4")] };
  answers["history.merge"] = async () => {
    Object.assign(repository, {
      commits: [{ ...made, subject: "Merge it" }, ...repository.commits],
      fingerprint: "f2",
      tips: "t2",
    });
    return { ok: true, value: { kind: "done", commit: made.hash } };
  };
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await confirmDialog("Merge");
  expect(marked()).toEqual([expect.stringContaining("Merge it")]);
  await click(rowOf("Page orders by cursor").querySelector("button")!);
  expect(marked()).toEqual([expect.stringContaining("Page orders by cursor")]);
});

test("a merge commit is picked without a current branch only with a word about that", async () => {
  await open(fakeRepository(detachedOrdersApi()));
  await choose(rowOf("Merge branch ‘fix/order-total’ into develop").querySelector("button")!, "Cherry-pick…");
  expect(dialog().textContent).toContain("No branch is current, so the new commit will not belong to one.");
  expect(dialogButtons()).toEqual(["Cancel", "Create branch…", "Cherry-pick"]);
});

test("conflict markers lead to the file", async () => {
  const { answers, inputsOf } = await openScreen(MERGE);
  answers["operation.continue"] = async () => ({ ok: true, value: { kind: "markers", files: [SENDER] } });
  await click(button("Continue merge"));
  await confirmDialog("Open the file");
  expect(inputsOf("conflict.open")).toEqual([{ workspaceId: "a", path: SENDER }]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a file that the editor cannot open shows why", async () => {
  const { answers } = await openScreen(MERGE, { files: [{ path: SENDER, kind: "bothModified" }] });
  answers["conflict.open"] = async () => ({
    ok: true,
    value: { kind: "refused", path: `/code/orders-api/${SENDER}`, detail: "No editor takes this host." },
  });
  await click(screen.getByTitle("Open in the editor"));
  expect(screen.getByText("No editor takes this host.")).toBeTruthy();
});

test("edits after marking a file resolved are staged only when the user says so", async () => {
  const { answers, inputsOf } = await openScreen(MERGE);
  answers["operation.continue"] = async ({ restage }) => ({
    ok: true,
    value: restage ? { kind: "done" } : { kind: "unstaged", files: [SENDER], filesTruncated: true },
  });
  await click(button("Continue merge"));
  expect(heading()).toBe("Edited after being marked resolved");
  expect(dialog().textContent).toContain("There are more.");
  await confirmDialog("Stage and continue");
  expect(inputsOf("operation.continue")).toEqual([
    { workspaceId: "a", token: "t1" },
    { workspaceId: "a", token: "t1", restage: true },
  ]);
  expect(screen.getByText("Merged develop")).toBeTruthy();
});

const HOOK: AppError = {
  code: "git_failed",
  message: "Git could not make the commit. The merge is still in progress, and your files stay resolved.",
  detail: "pre-commit: 1 issue",
};

test("a continue that Git stops shows its output over the conflict screen", async () => {
  const { answers } = await openScreen(MERGE);
  answers["operation.continue"] = async () => ({ ok: true, value: { kind: "stopped", error: HOOK } });
  await click(button("Continue merge"));
  expect(heading()).toBe("The merge commit was not made");
  expect(dialog().textContent).toContain(HOOK.message);
  expect(screen.getByText("pre-commit: 1 issue")).toBeTruthy();
  await click(button("Close"));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("a merge that stops with an error opens the conflict screen with it", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers } = await open(repository);
  answers["history.merge"] = async () => {
    repository.state = { ...repository.state, operation: MERGE };
    repository.fingerprint = "f2";
    return { ok: true, value: { kind: "stopped", error: HOOK } };
  };
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await confirmDialog("Merge");
  expect(heading()).toBe("The merge commit was not made");
  expect(screen.getByText("pre-commit: 1 issue")).toBeTruthy();
  await click(button("Close"));
  expect(screen.getByRole("heading", { name: "Merge in progress" })).toBeTruthy();
});

test("a warning of a finished step is shown", async () => {
  const { answers } = await openScreen(MERGE);
  answers["operation.abort"] = async () => ({ ok: true, value: { kind: "done", warning: HOOK } });
  await click(button("Abort…"));
  await confirmDialog("Abort merge");
  expect(screen.getByText("Aborted the merge")).toBeTruthy();
  expect(screen.getByText(HOOK.message)).toBeTruthy();
});

test("a warning of a step that stopped again is shown", async () => {
  const { answers } = await openScreen(REBASE, { current: CURRENT });
  const warning: AppError = { code: "git_failed", message: 'Git left out "#123 fix".' };
  answers["operation.continue"] = async () => ({ ok: true, value: { kind: "stopped", warning } });
  await click(button("Continue rebase"));
  expect(screen.getByText("Went on with the rebase")).toBeTruthy();
  expect(screen.getByText(warning.message)).toBeTruthy();
});

test("a stash that is kept after conflicts is mentioned", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { answers } = await open(repository);
  answers["stash.apply"] = async () => ({ ok: true, value: { kind: "stopped", kept: true } });
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /^WIP on / }));
  await click(button("Apply and delete"));
  expect(screen.getByText("The stash is still in Stashes.")).toBeTruthy();
});

test("an operation blocks the update of the current branch only", async () => {
  const repository = fakeRepository(behindOrdersApi());
  repository.state = { ...repository.state, operation: MERGE };
  await open(repository);
  fireEvent.contextMenu(labelOf("develop"));
  expect(disabled(screen.getByRole("menuitem", { name: /^Update from origin/ }))).toBe(false);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.contextMenu(labelOf("feature/webhook-retry"));
  expect(disabled(screen.getByRole("menuitem", { name: /^Update from origin/ }))).toBe(true);
});

test("the strip and the conflict screen call the target by its branch", async () => {
  await openScreen(MERGE);
  expect(screen.getByRole("status").textContent).toContain("Merging develop");
  expect(screen.getByRole("heading", { name: "Merging develop into feature/webhook-retry" })).toBeTruthy();
});

test("a detached merge that makes a commit offers to create a branch first", async () => {
  const { answers } = await open(fakeRepository(detachedOrdersApi()));
  const target = { hash: full("b07a9d4"), subject: "Round order totals once, at the end", author: "Priya Nair" };
  answers["history.review"] = async () => ({
    ok: true,
    value: { kind: "ready", target, commits: [target], commitCount: 1, detached: true },
  });
  await choose(labelOf("fix/order-total"), "Merge into detached HEAD…");
  expect(heading()).toBe("Merge without a current branch?");
  await confirmDialog("Create branch…");
  expect(heading()).toBe("Create branch");
});

test("cut lists of a review say that there are more", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answers["history.review"] = async () => ({
    ok: true,
    value: { kind: "dirty", files: [SENDER], filesTruncated: true },
  });
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  expect(dialog().textContent).toContain("There are more.");
});

test("a stash list that cannot be read says why, and can be tried again", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { answers } = await open(repository);
  const list = answers["stash.list"];
  answers["stash.list"] = async () => ({ ok: false, error: { ...offline, detail: "fatal: bad stash" } });
  await click(button("Stashes"));
  expect(screen.getByText("fatal: bad stash")).toBeTruthy();
  expect(screen.queryByText(/^No stashes/)).toBeNull();
  answers["stash.list"] = list;
  await click(button("Try again"));
  expect(screen.getByRole("button", { name: /^WIP on / })).toBeTruthy();
});

test("the open stash stays open when a newer one moves it, late lists are dropped, and a cut list says so", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { answers } = await open(repository);
  const entry = (index: number, message: string) => ({
    ...{ index, hash: full(message), message, branch: "main", base: BASE, at: 1 },
    ...{ files: [`${message}.go`], fileCount: 1 },
  });
  let entries = [entry(0, "older")];
  answers["stash.list"] = async () => ({ ok: true, value: { entries, truncated: true } });
  await click(button("Stashes"));
  expect(screen.getByText("Older stashes are not listed here.")).toBeTruthy();
  await click(screen.getByRole("button", { name: /^older/ }));

  const late = deferred<PluginRequestOutput<"stash.list">>();
  const current = answers["stash.list"];
  answers["stash.list"] = () => late.promise;
  repository.fingerprint = "f2";
  await wait(3_000);
  answers["stash.list"] = current;
  entries = [entry(0, "newer"), entry(1, "older")];
  repository.fingerprint = "f3";
  await wait(3_000);
  late.resolve({ ok: true, value: { entries: [] } });
  await settle();
  expect(screen.getByRole("button", { name: /^older/ }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: /^newer/ }).getAttribute("aria-expanded")).toBe("false");
});

test("the stash dialog counts only what it will stash", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, changedFiles: 2, untrackedFiles: 2 };
  const { inputsOf } = await open(repository);
  await click(button("Stash…"));
  expect(heading()).toBe("Stash changes");
  await confirmDialog("Stash");
  expect(inputsOf("stash.save")).toEqual([]);
  await click(screen.getByRole("checkbox", { name: /^Include 2 untracked files/ }));
  expect(heading()).toBe("Stash 2 changes");
});

test("files that were resolved before the screen opened, or elsewhere, are listed", async () => {
  const { now, changeOutside } = await openScreen(MERGE, { files: [], resolved: ["db/schema.sql"] });
  expect(screen.getByRole("heading", { name: "Resolved 1" })).toBeTruthy();
  now.value = { ...now.value, resolved: ["db/schema.sql", "go.sum"] };
  await changeOutside();
  expect(screen.getByRole("heading", { name: "Resolved 2" })).toBeTruthy();
  expect(screen.getByTitle("go.sum")).toBeTruthy();
});

test.each<[string, Result<HistoryResult>, string[]]>([
  [
    "a repository that moved",
    { ok: true, value: { kind: "moved" } },
    ["The repository has changed", "Nothing was changed."],
  ],
  ["an operation that started meanwhile", { ok: true, value: { kind: "busy" } }, ["An operation is in progress"]],
  [
    "a target that is already in",
    { ok: true, value: { kind: "nothing" } },
    ["fix/order-total is already in feature/webhook-retry"],
  ],
  [
    "a result that nobody saw",
    { ok: false, error: { code: "timeout", message: "Git is still at work.", unsettled: true } },
    ["The result is not known", "Git may still have merged it, or may do so soon. Look at the graph"],
  ],
  [
    "files that came in the way",
    { ok: false, error: { code: "dirty_conflict", message: "Changes are in the way.", files: ["notes.txt"] } },
    ["Could not merge", "Changes are in the way.", "notes.txt"],
  ],
])("a merge that was confirmed tells of %s, and not that it merged", async (_case, answer, texts) => {
  const { answers } = await open(fakeRepository(ordersApi()));
  answers["history.merge"] = async () => answer;
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await confirmDialog("Merge");
  for (const text of texts) expect(document.body.textContent).toContain(text);
  expect(screen.queryByText("Merged fix/order-total")).toBeNull();
});

/** Where the stashes of these tests were made. */
const BASE = { hash: full("2e91c05"), subject: "Return 409 on duplicate order keys" };
const THE_STASH = { index: 0, hash: full("51a5e01"), message: "On main: spike", branch: "main", base: BASE, at: 0 };

test.each<[string, "stash.apply" | "stash.drop", Result<StashResult>, string[]]>([
  ["Apply", "stash.apply", { ok: true, value: { kind: "moved" } }, ["The stash list changed", "Nothing was applied."]],
  [
    "Apply",
    "stash.apply",
    { ok: true, value: { kind: "moved", head: true } },
    ["The current branch has changed", "Nothing was applied."],
  ],
  [
    "Apply",
    "stash.apply",
    { ok: true, value: { kind: "busy" } },
    ["An operation is in progress", "Nothing was changed."],
  ],
  [
    "Apply",
    "stash.apply",
    { ok: false, error: { code: "timeout", message: "Git is still at work.", unsettled: true } },
    ["The result is not known", "Git may still have applied the stash", "Look at your files and Stashes"],
  ],
  ["Delete…", "stash.drop", { ok: true, value: { kind: "moved" } }, ["Nothing was deleted."]],
  [
    "Delete…",
    "stash.drop",
    { ok: false, error: { code: "repo_locked", message: "Another Git process is using this repository." } },
    ["Could not delete the stash", "Another Git process"],
  ],
])("%s of a stash (%s) tells what did not happen: %#", async (item, request, answer, texts) => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { answers } = await open(repository);
  answers["stash.list"] = async () => ({
    ok: true,
    value: { entries: [{ ...THE_STASH, files: ["a.ts"], fileCount: 1 }] },
  });
  answers[request] = async () => answer;
  await click(button("Stashes"));
  await click(button("Actions for spike"));
  await click(screen.getByRole("menuitem", { name: new RegExp(`^${item}(Keeps the stash)?$`) }));
  if (item === "Delete…") await confirmDialog("Delete stash");
  for (const text of texts) expect(document.body.textContent).toContain(text);
  expect(screen.queryByText("Applied the stash")).toBeNull();
  expect(screen.queryByText("Deleted the stash")).toBeNull();
});

test.each<[string, OperationStep, string]>([
  ["someone else has ended it", { kind: "nothing" }, "The merge already ended"],
  ["a file is conflicted again", { kind: "unresolved" }, "Some files are still conflicted"],
  ["the operation is another one", { kind: "moved" }, "The operation has changed"],
])("continue says when %s", async (_case, value, text) => {
  const { answers } = await openScreen({ kind: "merge", target: full("c8e52f1"), conflicts: 0 });
  answers["operation.continue"] = async () => ({ ok: true, value });
  await click(button("Continue merge"));
  expect(document.body.textContent).toContain(text);
  expect(screen.queryByText(/^Merged /)).toBeNull();
});

test("a revert names the other side as the state before the commit, also where a file is not there", async () => {
  const commit = full("41d0b7a");
  await openScreen(
    { kind: "revert", commit, conflicts: 2 },
    {
      files: [
        { path: "gone.go", kind: "deletedByThem" },
        { path: "old.go", kind: "addedByThem" },
      ],
      theirs: { name: "before 41d0b7a Add table", hash: null, subject: null },
      current: CURRENT,
    },
  );
  expect(screen.getByRole("heading", { name: "Reverting 41d0b7a on feature/webhook-retry" })).toBeTruthy();
  expect(screen.getByText("Not there before 41d0b7a")).toBeTruthy();
  expect(screen.getByText("Only there before 41d0b7a")).toBeTruthy();
  await click(button("Actions for old.go"));
  expect(screen.getByRole("menuitem", { name: /^Keep the file…/ }).textContent).toContain("As it was before 41d0b7a");
  await click(screen.getByRole("menuitem", { name: /^Keep the file…/ }));
  expect(dialog().textContent).toContain("It stays as it was before 41d0b7a");
  await confirmDialog("Cancel");
  await click(button("Skip…"));
  expect(dialog().textContent).toContain("It is not reverted, so feature/webhook-retry keeps its changes.");
});

test("conflicts that cannot be read say why, and closing that leaves the screen", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, operation: { kind: "conflicts", conflicts: 1 } };
  const { answers } = await open(repository);
  answers["operation.read"] = async () => ({ ok: false, error: offline });
  await click(button("Resolve"));
  expect(heading()).toBe("Could not read the conflicts");
  await confirmDialog("Close");
  expect(screen.queryByRole("heading", { name: "Unresolved conflicts" })).toBeNull();
  expect(screen.getByRole("main", { name: "Commit graph" })).toBeTruthy();
});

test("changes that a review finds can be stashed before the next check has seen them", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, changedFiles: 0, untrackedFiles: 0 };
  const { answers } = await open(repository);
  answers["history.review"] = async () => {
    // Saved in an editor just now.
    repository.state = { ...repository.state, changedFiles: 1 };
    repository.fingerprint = "f2";
    return { ok: true, value: { kind: "dirty", files: [SENDER] } };
  };
  await choose(labelOf("fix/order-total"), "Merge into current branch…");
  await confirmDialog("Stash changes…");
  expect(heading()).toBe("Stash 1 change");
  expect(disabled(within(dialog()).getByRole("button", { name: "Stash" }))).toBe(false);
});

test.each([
  ["a cherry-pick", PICK],
  ["a revert", { kind: "revert", commit: full("3bb7d29"), conflicts: 0 }],
] as const)("%s that was resolved to what the branch has is not told as already there", async (_case, summary) => {
  await openScreen(summary, { empty: "resolved", current: CURRENT });
  expect(screen.getByRole("heading", { name: "Nothing left to commit" })).toBeTruthy();
  expect(document.body.textContent).toContain(
    "You resolved the conflicts to what feature/webhook-retry already has, so there is nothing to commit.",
  );
  expect(document.body.textContent).not.toContain("already on your branch");
  expect(screen.queryByRole("button", { name: /^Continue/ })).toBeNull();
  await click(button("Skip commit…"));
  expect(dialog().textContent).toContain("skipping drops nothing more");
});

test("a revert of what is gone already is not told as a cherry-pick", async () => {
  await openScreen({ kind: "revert", commit: full("3bb7d29"), conflicts: 0 }, { empty: "already", current: CURRENT });
  expect(screen.getByRole("heading", { name: "These changes are already undone on your branch" })).toBeTruthy();
  expect(document.body.textContent).not.toContain("Cherry-picking this commit");
});

test.each([
  ["rebase", REBASE, "Rebasing feature/webhook-retry onto develop", "Rebased onto develop"],
  [
    "cherry-pick",
    { kind: "cherryPick", commit: "", conflicts: 0 },
    "Cherry-picking onto feature/webhook-retry",
    "Finished the cherry-pick",
  ],
  ["revert", { kind: "revert", commit: "", conflicts: 0 }, "Reverting on feature/webhook-retry", "Finished the revert"],
] as const)("a %s between two commits offers no skip and names no commit", async (name, summary, head, done) => {
  const { answers } = await openScreen(summary);
  answers["operation.continue"] = async () => ({ ok: true, value: { kind: "done" } });
  expect(screen.getByRole("heading", { name: head })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Skip…" })).toBeNull();
  expect(document.querySelector(".commit-chip")).toBeNull();
  expect(screen.getByRole("main", { name: "Conflicts" }).textContent).not.toMatch(/this commit|Commit \d/i);
  await click(button(`Continue ${name}`));
  expect(screen.getByText(done)).toBeTruthy();
});

test("a merge into a detached HEAD names what it adds", async () => {
  await open(fakeRepository(detachedOrdersApi()));
  await choose(labelOf("fix/order-total"), "Merge into detached HEAD…");
  expect(screen.getByRole("heading", { name: "Adds 2 commits from fix/order-total" })).toBeTruthy();
});

test.each([
  ["deletedByThem", "Keep", "It was deleted on develop, and that deletion is dropped."],
  ["deletedByThem", "Delete", "The changes made to it on feature/webhook-retry are dropped."],
  ["deletedByUs", "Keep", "It was deleted on feature/webhook-retry, and that deletion is dropped."],
  ["deletedByUs", "Delete", "The changes made to it on develop are dropped."],
  ["addedByUs", "Keep", "It stays, although it is not there on develop."],
  ["addedByThem", "Delete", "What was added on develop is dropped."],
] as const)("a %s file: %s says which change of the other side goes", async (kind, verb, sentence) => {
  await openScreen(MERGE, { files: [{ path: SENDER, kind }] });
  await click(button(`Actions for ${SENDER}`));
  await click(screen.getByRole("menuitem", { name: new RegExp(`^${verb} the file…`) }));
  expect(within(dialog()).getByText(sentence)).toBeTruthy();
});

test.each([
  ["Apply", "stash.apply", null],
  ["Create branch from stash…", "stash.branch", "Create and switch"],
] as const)("%s sends where the user saw that the stash would go", async (item, request, run) => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { inputsOf } = await open(repository);
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /Actions for/ }));
  await click(screen.getByRole("menuitem", { name: new RegExp(`^${item}(Keeps the stash)?$`) }));
  // Another branch is checked out in a terminal while the dialog is open.
  repository.state = { ...repository.state, head: { kind: "detached", commit: full("c8e52f1") } };
  repository.fingerprint = "f2";
  await wait(3_000);
  if (request === "stash.branch") type("Name", "from-stash");
  if (run) await confirmDialog(run);
  expect(inputsOf(request)).toEqual([
    expect.objectContaining({ head: full("9f3c1e2"), branch: "feature/webhook-retry" }),
  ]);
});

test("a skip that stopped with an error is not told as one that could not skip, and names the files", async () => {
  const { answers } = await openScreen(REBASE, { current: CURRENT });
  const error: AppError = {
    code: "dirty_conflict",
    message: "Files are in the way. The rebase is still in progress.",
    files: ["notes.txt"],
  };
  answers["operation.skip"] = async () => ({ ok: true, value: { kind: "stopped", error } });
  await click(button("Skip…"));
  await confirmDialog("Skip commit");
  expect(heading()).toBe("The rebase stopped");
  expect(within(dialog()).getByTitle("notes.txt")).toBeTruthy();
});

test("the conflict screen takes the focus, keeps it when a row is resolved, and gives it back", async () => {
  const { answers, now } = await openScreen(MERGE, { files: [{ path: SENDER, kind: "bothModified" }] });
  const back = () => within(screen.getByRole("main", { name: "Conflicts" })).getByRole("button", { name: "Back" });
  expect(document.activeElement).toBe(back());
  answers["conflict.resolve"] = async () => {
    now.value = { ...now.value, files: [] };
    return { ok: true, value: { kind: "stopped" } };
  };
  const mark = button(`Mark ${SENDER} resolved`);
  mark.focus();
  await click(mark);
  expect(document.activeElement).toBe(back());
  await click(back());
  expect(document.activeElement).toBe(button("Resolve"));
});

test("while an operation is in progress, check out is off and the row above the commits names it", async () => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, operation: MERGE };
  await open(repository);
  fireEvent.contextMenu(rowOf("Add delivery attempt table").querySelector("button")!);
  expect(disabled(screen.getByRole("menuitem", { name: "Check out commit" }))).toBe(true);
  expect(screen.getByText("Dimmed actions wait until the merge ends.")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(within(graph()).getAllByRole("listitem")[0].textContent).toBe("Merge in progress (2 files)");
  expect(screen.queryByRole("button", { name: "Stash…" })).toBeNull();
});

test("the end of a double click on what opens a dialog does not close it", async () => {
  await open(fakeRepository(ordersApi()));
  await choose(labelOf("v2.3.1"), "Check out tag…");
  fireEvent.click(button("Cancel"), { detail: 2 });
  expect(screen.getByRole("dialog")).toBeTruthy();
  await click(button("Cancel"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

/** The same repository in two workspaces, with a cherry-pick that runs while the focus goes from `a` to `b`. */
async function leaveDuringPick() {
  const repository = fakeRepository(ordersApi());
  const fake = fakeHost({ a: repository, b: repository });
  render(<App host={fake.host} />);
  await fake.focus("a");
  const running = deferred<PluginRequestOutput<"history.pick">>();
  fake.answers["history.pick"] = () => running.promise;
  await choose(rowOf("Add delivery attempt table").querySelector("button")!, "Cherry-pick…");
  await confirmDialog("Cherry-pick");
  await fake.focus("b");
  expect(screen.queryByRole("dialog")).toBeNull();
  return running;
}

test.each<[HistoryRefusal, string]>([
  [{ kind: "dirty", files: ["src/changed.go"] }, "These files have uncommitted changes. Nothing was changed."],
  [{ kind: "ignored", files: [".env"] }, "Git would overwrite these ignored files. Nothing was changed."],
  [{ kind: "noIdentity" }, "This repository has no user name or email to put on a commit. Nothing was changed."],
])("a refusal is told after the dialog has closed ($kind)", async (value, text) => {
  const running = await leaveDuringPick();
  running.resolve({ ok: true, value });
  await settle();
  const toast = screen.getByText("The cherry-pick did not start").closest("[role=status]")!;
  expect(toast.textContent).toContain(text);
  if ("files" in value) expect(toast.textContent).toContain(value.files[0]);
});

test("a repository that has moved does not close the dialog that was opened in the meantime", async () => {
  const running = await leaveDuringPick();
  await choose(labelOf("v2.3.1"), "Check out tag…");
  const before = heading();
  running.resolve({ ok: true, value: { kind: "moved" } });
  await settle();
  expect(screen.getByText("The repository has changed")).toBeTruthy();
  expect(heading()).toBe(before);
});

test("no branch can be created while the action runs that would add to it", async () => {
  const { answers } = await open(fakeRepository(detachedOrdersApi()));
  const running = deferred<PluginRequestOutput<"history.pick">>();
  answers["history.pick"] = () => running.promise;
  await choose(rowOf("Page orders by cursor").querySelector("button")!, "Cherry-pick…");
  const before = heading();
  await confirmDialog("Cherry-pick");
  await confirmDialog("Create branch…");
  expect(heading()).toBe(before);
});

test("a merge of more than two branches says that the others come along", async () => {
  const { answers } = await open(fakeRepository(ordersApi()));
  const parentOf = (name: string) => ({ hash: full("abc1234"), subject: name, name });
  const target = { hash: full("c8e52f1"), subject: "Merge", author: "Ada" };
  const parents: [HistoryParent, HistoryParent] = [parentOf("one"), parentOf("two")];
  answers["history.review"] = async () => ({ ok: true, value: { kind: "needsParent", target, parents, more: 1 } });
  await choose(rowOf("Merge branch ‘fix/order-total’ into develop").querySelector("button")!, "Revert…");
  expect(screen.getByRole("radio", { name: /^What two and 1 other parent added/ })).toBeTruthy();
  expect(screen.getByRole("radio", { name: /^What one and 1 other parent added/ })).toBeTruthy();
});

test("the end of a double click does not mark the next file resolved", async () => {
  const { inputsOf } = await openScreen(MERGE, { files: [{ path: SENDER, kind: "bothModified" }] });
  fireEvent.click(button(`Mark ${SENDER} resolved`), { detail: 2 });
  await settle();
  expect(inputsOf("conflict.resolve")).toEqual([]);
  fireEvent.click(button(`Mark ${SENDER} resolved`), { detail: 1 });
  await settle();
  expect(inputsOf("conflict.resolve")).toHaveLength(1);
});

test.each(["Apply", "Apply and delete"])("a double click or a held Enter does not press %s again", async (name) => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, stashCount: 1 };
  const { inputsOf } = await open(repository);
  await click(button("Stashes"));
  await click(screen.getByRole("button", { name: /^WIP on / }));
  fireEvent.click(button(name), { detail: 2 });
  // The browser clicks a button on Enter unless this is prevented.
  expect(fireEvent.keyDown(button(name), { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(button(name), { key: "Enter" })).toBe(true);
  await settle();
  expect(inputsOf("stash.apply")).toEqual([]);
  // The one that opened the menu does not choose from it either.
  await click(screen.getByRole("button", { name: /Actions for/ }));
  expect(fireEvent.keyDown(screen.getAllByRole("menuitem")[0], { key: "Enter", repeat: true })).toBe(false);
});

test("a branch that is only behind has nothing to push, and is not called up to date", async () => {
  await open(fakeRepository(behindOrdersApi()));
  fireEvent.contextMenu(labelOf("develop"));
  const push = screen.getByRole("menuitem", { name: /^Push to origin/ });
  expect(push.textContent).toBe("Push to originNothing to push");
  expect(disabled(push)).toBe(true);
});
