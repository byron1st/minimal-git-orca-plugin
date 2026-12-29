import { useRef, useState } from "react";
import type { AppError, RemoteTags, RepoInfo } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "./ask";

/**
 * `warning`: it is done, but not all of it. `note`: something is not as the user saw it, and nothing was changed.
 * `detail` is what Git or Orca printed.
 */
export type ToastMessage = {
  kind: "done" | "note" | "warning" | "failed";
  title: string;
  text?: string;
  /** A file to open by hand, with its host. */
  path?: string;
  detail?: string;
  /** Instead of the icon of the kind. */
  icon?: "refresh" | "file";
};

/** What refreshing one repository has brought so far, and the messages about it. Lives only as long as the panel. */
export type RefreshState = {
  running: boolean;
  /** By remote. A failed refresh keeps the tags of the one before. */
  tags: ReadonlyMap<string, RemoteTags>;
  /** The newest last. No two say the same. */
  toasts: ToastMessage[];
};

const NEVER: RefreshState = { running: false, tags: new Map(), toasts: [] };
const DONE_TOAST_MS = 2_600;

export type Refresh = {
  stateOf(repoKey: string): RefreshState;
  /** Fetches the remotes one after the other. Goes on when the focus moves to another workspace. */
  start(target: { workspaceId: string; repo: RepoInfo; remotes: string[] }): void;
  /** Notes what another request has found out about the tags of a remote. `known` is what was known before. */
  updateTags(repoKey: string, remote: string, change: (known?: RemoteTags) => RemoteTags): void;
  /** Drops what is known about the tags of a remote, because that is another one now or gone. */
  forgetTags(repoKey: string, remote: string): void;
  /** Shows a message of another action. */
  say(repoKey: string, toast: ToastMessage): void;
  dismiss(repoKey: string, toast: ToastMessage): void;
};

/** `onEnd` is called when the repository may have changed, also after failures. */
export function useRefresh(host: PanelHost, onEnd: () => void): Refresh {
  const [states, setStates] = useState<ReadonlyMap<string, RefreshState>>(new Map());
  /** How often the tags of a remote were forgotten. An answer to an earlier request is about another remote. */
  const forgotten = useRef(new Map<string, number>());
  const timesForgotten = (repoKey: string, remote: string) => forgotten.current.get(`${repoKey}\n${remote}`) ?? 0;
  const stateOf = (repoKey: string) => states.get(repoKey) ?? NEVER;

  function update(repoKey: string, change: (state: RefreshState) => Partial<RefreshState>): void {
    setStates((all) => {
      const state = all.get(repoKey) ?? NEVER;
      return new Map(all).set(repoKey, { ...state, ...change(state) });
    });
  }

  function say(repoKey: string, toast: ToastMessage): void {
    update(repoKey, ({ toasts }) => ({
      toasts: [...withoutDone(toasts).filter((other) => toastKey(other) !== toastKey(toast)), toast],
    }));
    if (toast.kind === "done") setTimeout(() => dismiss(repoKey, toast), DONE_TOAST_MS);
  }

  function dismiss(repoKey: string, toast: ToastMessage): void {
    update(repoKey, ({ toasts }) => ({ toasts: toasts.filter((each) => each !== toast) }));
  }

  function updateTags(repoKey: string, remote: string, change: (known?: RemoteTags) => RemoteTags): void {
    update(repoKey, ({ tags }) => ({ tags: new Map(tags).set(remote, change(tags.get(remote))) }));
  }

  function forgetTags(repoKey: string, remote: string): void {
    forgotten.current.set(`${repoKey}\n${remote}`, timesForgotten(repoKey, remote) + 1);
    update(repoKey, ({ tags }) => ({ tags: new Map([...tags].filter(([name]) => name !== remote)) }));
  }

  async function run({ workspaceId, repo, remotes }: Parameters<Refresh["start"]>[0]): Promise<void> {
    const repoKey = repo.key;
    update(repoKey, ({ toasts }) => ({ running: true, toasts: withoutDone(toasts) }));
    const failures: Failure[] = [];
    let lost: AppError | null = null;
    for (const remote of remotes) {
      if (lost) {
        failures.push({ remote, error: lost, isFetched: false });
        continue;
      }
      const times = timesForgotten(repoKey, remote);
      const fetched = await ask(host.request("remote.fetch", { workspaceId, remote }));
      const read = fetched.ok ? fetched.value.remoteTags : fetched;
      if (read.ok) {
        if (times === timesForgotten(repoKey, remote)) updateTags(repoKey, remote, () => read.value);
      } else {
        failures.push({ remote, error: read.error, isFetched: fetched.ok });
        // The other remotes are reached from the same host.
        if (read.error.code === "host_unreachable") lost = read.error;
      }
    }
    onEnd();
    update(repoKey, () => ({ running: false }));
    say(repoKey, summarize(remotes, failures, repo.host ?? "this machine"));
  }

  return {
    stateOf,
    start(target) {
      if (!stateOf(target.repo.key).running) void run(target);
    },
    updateTags,
    forgetTags,
    say,
    dismiss,
  };
}

/** What a message says, without the output of Git. */
export const toastKey = ({ kind, title, text, path }: ToastMessage) => JSON.stringify([kind, title, text, path]);

/** Any other message stays until the user dismisses it. */
const withoutDone = (toasts: ToastMessage[]) => toasts.filter(({ kind }) => kind !== "done");

/** `known` with the tag `name` at `objectId`, or without it when that is null. */
export function withTag(known: RemoteTags | undefined, name: string, objectId: string | null): RemoteTags {
  // Of a remote that was not read yet, this is the only tag that is known.
  const { tags, truncated } = known ?? { tags: [], truncated: true };
  const others = tags.filter((tag) => tag.name !== name);
  return { tags: objectId === null ? others : [...others, { name, objectId }], truncated };
}

/** `isFetched` tells that only the tags could not be read afterwards. */
type Failure = { remote: string; error: AppError; isFetched: boolean };

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

function summarize(remotes: string[], failures: Failure[], machine: string): ToastMessage {
  if (remotes.length === 0) return { kind: "done", title: "There is no remote to fetch" };
  if (failures.length === 0) return { kind: "done", title: `Fetched ${list(remotes)}` };
  const failed = failures.filter(({ isFetched }) => !isFetched).map(({ remote }) => remote);
  const fetched = remotes.filter((remote) => !failed.includes(remote));
  const sentences = failures.map((failure) => explain(failure, machine, failures.length > 1));
  if (fetched.length > 0) sentences.unshift(`${list(fetched)} ${fetched.length > 1 ? "are" : "is"} up to date.`);
  return {
    kind: "failed",
    title:
      failed.length > 0
        ? `Could not fetch ${list(failed)}`
        : `Could not read the tags of ${list(failures.map(({ remote }) => remote))}`,
    text: [...new Set(sentences)].join(" "),
    detail: [...new Set(failures.flatMap(({ error }) => error.detail || []))].join("\n\n") || undefined,
  };
}

function explain({ remote, error: { code, message }, isFetched }: Failure, machine: string, isOneOfMany: boolean) {
  const subject = isFetched ? `The tags of ${remote}` : remote;
  if (code === "host_unreachable") return `${machine} could not be reached.`;
  if (code === "auth_failed") return `${remote} refused the sign-in on ${machine}.`;
  if (code === "timeout") return `${subject} did not ${isFetched ? "arrive" : "answer"} in time.`;
  return isOneOfMany ? `${subject}: ${message}` : message;
}
