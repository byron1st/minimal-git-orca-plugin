import { useCallback, useEffect, useRef, useState } from "react";
import type { AppError, Changed, RepoSettings, RepoState, Result } from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "./ask";
import { describeFailure } from "./dialogWork";
import type { ToastMessage } from "./refresh";

type Options = {
  host: PanelHost;
  workspaceId: string;
  /** Nothing is read while the screen is closed, except after a change. */
  isOpen: boolean;
  /** A new one is a reason to read the settings again. */
  state: RepoState;
  /** The repository may have changed. */
  onChanged(): void;
  say(toast: ToastMessage): void;
};

export type Settings = {
  /** null until they are read. The last ones stay when a later read fails. */
  settings: RepoSettings | null;
  error: AppError | null;
  /** Tells whether that worked. */
  read(): Promise<boolean>;
  /** What the user has chosen for a control and is not saved yet, by the id of that. */
  pending: ReadonlyMap<string, string | null>;
  /**
   * Changes one thing, unless the same control is still at work. `subject` names it in a message. Tells what came of it
   * after the settings were read again.
   */
  change(
    control: { id: string; subject: string; value: string | null },
    request: () => Promise<Result<Changed>>,
  ): Promise<ChangeResult>;
};

/** `now` are the settings that the user sees since then, or null when they could not be read. */
export type ChangeResult = { kind: "changed" | "failed" } | { kind: "moved"; now: RepoSettings | null };

/** The settings of the repository as they are now, and the changes that need no dialog. */
export function useSettings({ host, workspaceId, isOpen, state, onChanged, say }: Options): Settings {
  const [settings, setSettings] = useState<RepoSettings | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [pending, setPending] = useState<ReadonlyMap<string, string | null>>(new Map());
  // Two clicks can come before the next render.
  const running = useRef(new Set<string>());
  /** How many reads were started, and which of them is the newest that is shown. */
  const reads = useRef({ started: 0, shown: 0 });
  const latest = useRef<RepoSettings | null>(null);

  const read = useCallback(() => {
    const turn = ++reads.current.started;
    return ask(host.request("settings.read", { workspaceId })).then((result) => {
      // Not when only a newer one has started: that can take long, and this one has what was changed before it.
      if (turn >= reads.current.shown) {
        reads.current.shown = turn;
        if (result.ok) setSettings((latest.current = result.value));
        setError(result.ok ? null : result.error);
      }
      return result.ok;
    });
  }, [host, workspaceId]);

  useEffect(() => {
    if (isOpen) void read();
  }, [read, isOpen, state]);

  const change: Settings["change"] = async ({ id, subject, value }, request) => {
    if (running.current.has(id)) return { kind: "failed" };
    running.current.add(id);
    setPending((all) => new Map(all).set(id, value));
    const result = await ask(request());
    onChanged();
    const isRead = await read();
    running.current.delete(id);
    setPending((all) => new Map([...all].filter(([each]) => each !== id)));
    if (!result.ok) {
      const words = { action: `change ${subject}`, done: `changed ${subject}`, place: "the settings" };
      const { title, text, detail } = describeFailure(result.error, words);
      say({ kind: "failed", title, text, detail });
      return { kind: "failed" };
    }
    if (result.value.kind === "moved") {
      const text = `Nothing was saved.${isRead ? " The settings show what is there now." : ""}`;
      say({ kind: "failed", title: `Something else has changed ${subject}`, text });
      return { kind: "moved", now: isRead ? latest.current : null };
    }
    const { warning } = result.value;
    if (warning) say({ kind: "warning", title: `Changed ${subject}`, text: warning.message, detail: warning.detail });
    return { kind: "changed" };
  };

  return { settings, error, read, pending, change };
}
