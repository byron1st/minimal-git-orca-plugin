import { act, render, screen, within } from "@testing-library/react";
import type { PluginRequestInput, PluginRequestOutput } from "orca";
import { afterEach, beforeEach, vi } from "vitest";
import App from "../src/panel/components/App";
import {
  detailsOf,
  originTags,
  refAnswers,
  searchCommits,
  type DevRepository,
  type ServedRepository,
} from "../src/panel/host/devData";
import { historyAnswers } from "../src/panel/host/devHistory";
import { settingsAnswers } from "../src/panel/host/devSettings";
import type { FocusedWorkspace, PanelHost, RequestName, ViewSettings } from "../src/panel/host/types";
import type { AppError, Result } from "../src/protocol";

export type Answers = { [K in RequestName]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>> };

/** A repository behind the fake host. A test changes it as Git would, with a new fingerprint and maybe new tips. */
export type FakeRepository = ServedRepository;

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = () => undefined;
  // jsdom has no layout. This is the size of the design screens.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(380);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(660);
});
afterEach(() => void vi.useRealTimers());

export function fakeRepository(repository: DevRepository, name = "orders-api"): FakeRepository {
  return { ...repository, repo: { ...repository.repo, name, key: `local:${name}` }, fingerprint: "f1", tips: "t1" };
}

/** A host with one repository for each workspace id. */
export function fakeHost(repositories: Record<string, FakeRepository>) {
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
export const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
export const wait = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

export async function open(repository: FakeRepository) {
  const fake = fakeHost({ a: repository });
  const view = render(<App host={fake.host} />);
  await fake.focus("a");
  return { ...fake, ...view };
}

export const graph = () => screen.getByRole("main", { name: "Commit graph" });
export const rowOf = (subject: string) => within(graph()).getByText(subject).closest("li")!;
export const title = () => screen.getByRole("heading", { level: 1 }).textContent;

export const offline: AppError = { code: "git_failed", message: "Git could not complete the request." };

export function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
