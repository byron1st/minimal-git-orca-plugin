import { useState } from "react";
import type { AppError, RemoteTags } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "./ask";

/** `detail` is what Git printed. */
export type ToastMessage = { kind: "done" | "failed"; title: string; text?: string; detail?: string };

/** What refreshing one repository has brought so far. Lives only as long as the panel. */
export type RefreshState = {
  running: boolean;
  /** By remote. A failed refresh keeps the tags of the one before. */
  tags: ReadonlyMap<string, RemoteTags>;
  toast: ToastMessage | null;
};

const NEVER: RefreshState = { running: false, tags: new Map(), toast: null };
const DONE_TOAST_MS = 2_600;

export type Refresh = {
  stateOf(repoKey: string): RefreshState;
  /** Fetches the remotes one after the other. Goes on when the focus moves to another workspace. */
  start(target: { workspaceId: string; repoKey: string; remotes: string[] }): void;
  dismiss(repoKey: string): void;
};

/** `onEnd` is called when the repository may have changed, also after failures. */
export function useRefresh(host: PanelHost, onEnd: () => void): Refresh {
  const [states, setStates] = useState<ReadonlyMap<string, RefreshState>>(new Map());
  const stateOf = (repoKey: string) => states.get(repoKey) ?? NEVER;

  function update(repoKey: string, change: (state: RefreshState) => Partial<RefreshState>): void {
    setStates((all) => {
      const state = all.get(repoKey) ?? NEVER;
      return new Map(all).set(repoKey, { ...state, ...change(state) });
    });
  }

  async function run({ workspaceId, repoKey, remotes }: Parameters<Refresh["start"]>[0]): Promise<void> {
    update(repoKey, () => ({ running: true, toast: null }));
    const failures: Failure[] = [];
    for (const remote of remotes) {
      const fetched = await ask(host.request("remote.fetch", { workspaceId, remote }));
      if (fetched.ok) update(repoKey, ({ tags }) => ({ tags: new Map(tags).set(remote, fetched.value) }));
      else failures.push({ remote, error: fetched.error });
    }
    onEnd();
    const toast = summarize(remotes, failures);
    update(repoKey, () => ({ running: false, toast }));
    if (toast.kind === "done") {
      setTimeout(() => update(repoKey, (state) => (state.toast === toast ? { toast: null } : {})), DONE_TOAST_MS);
    }
  }

  return {
    stateOf,
    start(target) {
      if (!stateOf(target.repoKey).running) void run(target);
    },
    dismiss: (repoKey) => update(repoKey, () => ({ toast: null })),
  };
}

type Failure = { remote: string; error: AppError };

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

function summarize(remotes: string[], failures: Failure[]): ToastMessage {
  if (remotes.length === 0) return { kind: "done", title: "There is no remote to fetch" };
  if (failures.length === 0) return { kind: "done", title: `Fetched ${list(remotes)}` };
  const failed = failures.map(({ remote }) => remote);
  const fetched = remotes.filter((remote) => !failed.includes(remote));
  const sentences = failures.map((failure) => explain(failure, failures.length > 1));
  if (fetched.length > 0) sentences.unshift(`${list(fetched)} ${fetched.length > 1 ? "are" : "is"} up to date.`);
  return {
    kind: "failed",
    title: `Could not fetch ${list(failed)}`,
    text: sentences.join(" "),
    detail: failures.flatMap(({ error }) => error.detail || []).join("\n\n") || undefined,
  };
}

function explain({ remote, error: { code, message } }: Failure, isOneOfMany: boolean): string {
  if (code === "auth_failed") return `${remote} refused the sign-in on this machine.`;
  if (code === "timeout") return `${remote} did not answer in time.`;
  return isOneOfMany ? `${remote}: ${message}` : message;
}
