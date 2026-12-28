import { useId, useState } from "react";
import { urlProblem, type AppError, type RemoteSettings, type RepoSettings } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, useDialogWork, useStart, type Problem } from "../state/dialogWork";
import type { ToastMessage } from "../state/refresh";
import { NameField, useName } from "./CreateDialog";
import Dialog from "./Dialog";
import { Working } from "./MoveDialogs";
import ProblemDialog from "./ProblemDialog";

type Props = {
  host: PanelHost;
  workspaceId: string;
  /** The settings may have changed. */
  onChanged(): void;
  say(toast: ToastMessage): void;
  onClose(): void;
};

type ChangeProps = Props & {
  /** The remote with this name may be another one now, or gone. */
  onRemoteChanged(name: string): void;
};

const PLACE = "the settings";

const hasMoved = (name: string): Problem => ({
  title: `Something else has changed ${name}`,
  text: "Nothing was changed here. Look at the settings and try again.",
});

/** What the worker has to know to find out whether the remote is still the same. */
const seenOf = ({ name, urls, pushUrls }: RemoteSettings) => ({ name, urls, pushUrls });

type RemoteProps = ChangeProps & {
  remote: RemoteSettings | null;
  taken: string[];
  /** The graph is there, and the button that refreshes it. */
  canRefresh: boolean;
};

/** Adds a remote, or changes the one that is given as it was when the dialog opened. */
export function RemoteDialog({ remote, taken, canRefresh, ...props }: RemoteProps) {
  const { host, workspaceId, onRemoteChanged, onClose } = props;
  const work = useDialogWork(props);
  const field = useName(
    remote?.name ?? "",
    taken.filter((name) => name !== remote?.name),
    "remote",
  );
  // What is hidden in a URL is not here, so there is nothing to start from.
  const shownUrl = remote && !remote.isMasked && remote.canChangeUrl ? remote.urls[0] : "";
  const [urlText, setUrlText] = useState(shownUrl);
  const urlId = useId();
  const url = urlText.trim();
  const isNewUrl = url !== shownUrl;
  const urlError = isNewUrl && (url !== "" || shownUrl !== "") ? urlProblem(url) : null;
  const isBusy = work.busy !== null;
  const hasName = field.name !== "" && field.error === null;
  const hasChange = remote ? isNewUrl || field.name !== remote.name : url !== "";
  const canSend = hasName && urlError === null && hasChange && !isBusy;

  function refuse(name: string, error: AppError, words: { action: string; done: string }): void {
    if (field.refuse(name, error)) return;
    // It can have done a part.
    if (remote) onRemoteChanged(remote.name);
    work.fail(describeFailure(error, { ...words, place: PLACE }));
  }

  async function send(): Promise<void> {
    const { name } = field;
    if (!remote) {
      const added = await work.change(host.request("remote.add", { workspaceId, name, url }));
      // Another remote can have had this name before.
      onRemoteChanged(name);
      if (!added.ok) return refuse(name, added.error, { action: `add ${name}`, done: `added ${name}` });
      const next = canRefresh ? "Refresh" : `Run git fetch ${name} in a terminal`;
      return work.finish(`Added ${name}. ${next} to get its branches`, added.value.warning);
    }
    const before = remote.name;
    const input = { workspaceId, seen: seenOf(remote), name, url: isNewUrl ? url : null };
    const edited = await work.change(host.request("remote.edit", input));
    if (!edited.ok) return refuse(name, edited.error, { action: `change ${before}`, done: `changed ${before}` });
    onRemoteChanged(before);
    if (edited.value.kind === "moved") return work.fail(hasMoved(before));
    work.finish(name === before ? `Changed ${name}` : `Renamed ${before} to ${name}`, edited.value.warning);
  }

  if (work.problem) return <ProblemDialog problem={work.problem} onClose={onClose} />;
  return (
    <Dialog
      title={remote ? `Edit ${remote.name}` : "Add remote"}
      locked={isBusy}
      buttons={
        <button type="submit" className="button button-primary" aria-disabled={!canSend}>
          {isBusy ? "Saving…" : remote ? "Save" : "Add"}
        </button>
      }
      onSubmit={() => void (canSend && send())}
      onClose={onClose}
    >
      <NameField label="Name" value={field.text} error={field.error} onChange={field.setText} />
      {remote && !remote.canChangeUrl ? (
        <p className="dialog-note">
          It has {remote.urls.length} URLs. Change them in <span className="mono">.git/config</span>.
        </p>
      ) : (
        <div className="field">
          <label htmlFor={urlId}>{remote?.isMasked ? "New URL" : "URL"}</label>
          <input
            id={urlId}
            className="mono field-url"
            value={urlText}
            placeholder="https://…"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={urlError !== null}
            aria-describedby={`${urlId}-note`}
            onChange={(event) => setUrlText(event.target.value)}
          />
          <span
            id={`${urlId}-note`}
            className={urlError === null ? "field-note" : "field-note field-error"}
            aria-live="polite"
          >
            {urlError ??
              (remote?.isMasked &&
                "The current URL may hold sign-in details, so it is not shown. Enter the whole URL to change it.")}
          </span>
        </div>
      )}
    </Dialog>
  );
}

type RemoveProps = ChangeProps &
  Pick<RepoSettings, "branches" | "branchesTruncated"> & {
    remote: RemoteSettings;
  };

export function RemoveRemoteDialog({ remote, branches, branchesTruncated, ...props }: RemoveProps) {
  const { host, workspaceId, onRemoteChanged, onClose } = props;
  const work = useDialogWork(props);
  const { name } = remote;
  const isBusy = work.busy !== null;
  const followers = branches.filter(({ upstream }) => upstream?.remote === name).length;
  const loss =
    followers === 1 ? "1 local branch loses its upstream." : `${followers} local branches lose their upstream.`;

  async function remove(): Promise<void> {
    const removed = await work.change(host.request("remote.remove", { workspaceId, seen: seenOf(remote) }));
    onRemoteChanged(name);
    if (!removed.ok) {
      const words = { action: `remove ${name}`, done: `removed ${name}`, place: PLACE };
      return work.fail(describeFailure(removed.error, words));
    }
    if (removed.value.kind === "moved") return work.fail(hasMoved(name));
    work.finish(`Removed ${name}`, removed.value.warning);
  }

  if (work.problem) return <ProblemDialog problem={work.problem} onClose={onClose} />;
  return (
    <Dialog
      title={`Remove ${name}?`}
      locked={isBusy}
      buttons={
        <button
          type="button"
          className="button button-danger"
          aria-disabled={isBusy}
          onClick={() => void (!isBusy && remove())}
        >
          {isBusy ? "Removing…" : "Remove"}
        </button>
      }
      onClose={onClose}
    >
      <p>Its remote branches disappear from this graph. The server and your local branches are not touched.</p>
      {followers > 0 && <p className="dialog-note">{branchesTruncated ? `At least ${loss}` : loss}</p>}
    </Dialog>
  );
}

/** Opens the config file in the editor of Orca, or tells where it is. */
export function OpenConfigDialog(props: Props) {
  const { host, workspaceId, onClose } = props;
  const work = useDialogWork(props);

  async function open(): Promise<void> {
    // Not `work.read`: the user would never hear of an answer that comes after the dialog was closed.
    const opened = await work.change(host.request("config.open", { workspaceId }));
    if (!opened.ok) {
      const { message: text, detail } = opened.error;
      return work.fail({ title: "Could not open .git/config", text, detail });
    }
    const { value } = opened;
    const elsewhere = "Open it in an editor or a terminal:";
    switch (value.kind) {
      case "opened":
        return work.finish("Opened .git/config");
      case "outside": {
        const text = `This file is outside of the folders that Orca shows. ${elsewhere}`;
        return work.fail({ title: "Orca cannot open the config file", text, path: value.path });
      }
      case "notListed": {
        const text = `The file is there. Add the folder to Orca, or open the file in an editor or a terminal:`;
        return work.fail({ title: "Orca has no workspace for the main worktree", text, path: value.path });
      }
      case "listTruncated": {
        const text = `Orca has too many workspaces to list them all. ${elsewhere}`;
        return work.fail({ title: "Could not find the workspace of the main worktree", text, path: value.path });
      }
      case "refused": {
        const { path, detail } = value;
        return work.fail({ title: "Orca could not open the config file", text: elsewhere, path, detail });
      }
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  useStart(true, () => void open());
  if (work.problem) return <ProblemDialog problem={work.problem} onClose={onClose} />;
  return <Working title="Open .git/config" text="Looking for the workspace of the main worktree…" onClose={onClose} />;
}
