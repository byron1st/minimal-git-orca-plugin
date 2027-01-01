import type { PanelHost } from "../host/types";
import { ask } from "./ask";
import type { ToastMessage } from "./refresh";

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** `1 file` or `1,204 files`. */
export const countFiles = (count: number, what = "file") =>
  `${count.toLocaleString("en-US")} ${what}${count === 1 ? "" : "s"}`;

type Place = {
  host: PanelHost;
  workspaceId: string;
  /** null on this machine. */
  hostName: string | null;
  say(toast: ToastMessage): void;
};

/** What a screen does with a file of the worktree that changes nothing. A failure is told in a message. */
export function fileActions({ host, workspaceId, hostName, say }: Place) {
  return {
    async open(path: string): Promise<void> {
      const result = await ask(host.request("file.open", { workspaceId, path }));
      const opened = result.ok ? result.value : { kind: "refused" as const, path, detail: result.error.detail };
      if (opened.kind === "opened") return;
      say({
        kind: "note",
        icon: "file",
        title: "Orca could not open this file",
        path: hostName === null ? opened.path : `${hostName}:${opened.path}`,
        text: result.ok ? undefined : result.error.message,
        detail: opened.detail,
      });
    },

    async copyPath(path: string): Promise<void> {
      try {
        await navigator.clipboard.writeText(path);
        say({ kind: "done", title: "Copied the path" });
      } catch (cause) {
        console.error("[minimal-git] Could not copy the path", cause);
        say({ kind: "failed", title: "Could not copy the path", text: path });
      }
    },
  };
}
