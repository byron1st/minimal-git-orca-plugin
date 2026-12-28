import { useId, useState } from "react";
import type { AppError, RemoteTags, RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, type DialogWork } from "../state/dialogWork";
import { defaultRemote } from "../state/labels";
import { switchTo } from "../state/move";
import { pushRef } from "../state/push";
import type { PushTarget } from "../state/targets";
import Dialog, { CommitChip } from "./Dialog";
import { RemoteField } from "./PushDialog";

type NameFieldProps = {
  label: string;
  value: string;
  error: string | null;
  hint?: string;
  onChange(value: string): void;
};

export function NameField({ label, value, error, hint, onChange }: NameFieldProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={value}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        aria-invalid={error !== null}
        aria-describedby={`${id}-note`}
        onChange={(event) => onChange(event.target.value)}
      />
      <span id={`${id}-note`} className={error === null ? "field-note" : "field-note field-error"} aria-live="polite">
        {error ?? hint}
      </span>
    </div>
  );
}

/** The text in a name field, and why it cannot be used. */
export function useName(initial: string, taken: string[], kind: "branch" | "tag" | "remote") {
  const [text, setText] = useState(initial);
  /** What Git said about a name when it was sent. */
  const [refusal, setRefusal] = useState<{ name: string; message: string } | null>(null);
  const name = text.trim();
  const error = taken.includes(name)
    ? `A ${kind} named ${name} already exists.`
    : refusal?.name === name
      ? refusal.message
      : null;

  /** Shows a failure next to the name, if it is about that. */
  function refuse(name: string, { code, message }: AppError): boolean {
    const isAboutName = code === "invalid_name" || code === "ref_exists";
    if (isAboutName) setRefusal({ name, message });
    return isAboutName;
  }

  return { text, setText, name, error, canSend: name !== "" && name !== initial && error === null, refuse };
}

type CreateProps = {
  host: PanelHost;
  workspaceId: string;
  state: RepoState;
  kind: "branch" | "tag";
  commit: string;
  subject: string | undefined;
  work: DialogWork;
  onRemoteTags(remote: string, change: (known?: RemoteTags) => RemoteTags): void;
  /** The tag is made, but the push after that has failed. */
  onNotPushed(target: PushTarget, remote: string): void;
  onClose(): void;
};

export function CreateDialog(props: CreateProps) {
  const { host, workspaceId, state, kind, commit, subject, work, onRemoteTags, onNotPushed, onClose } = props;
  const field = useName(
    "",
    (kind === "branch" ? state.branches : state.tags).map(({ name }) => name),
    kind,
  );
  const [message, setMessage] = useState("");
  const messageId = useId();
  /** Where "Create and push" goes. */
  const [remote, setRemote] = useState(() => defaultRemote(state));
  const [isPushing, setIsPushing] = useState(false);
  const [isSwitching, setIsSwitching] = useState(false);
  const canSend = field.canSend && work.busy === null;

  async function createAndSwitch(): Promise<void> {
    const { name } = field;
    setIsSwitching(true);
    const problem = await switchTo(props, { kind: "newBranch", name, commit }, (error) => field.refuse(name, error));
    setIsSwitching(false);
    if (problem) work.fail(problem);
  }

  async function createBranch(): Promise<void> {
    const { name } = field;
    const created = await work.change(host.request("branch.create", { workspaceId, name, commit }));
    if (!created.ok) return refuse(name, created.error);
    work.finish(`Created branch ${name}`);
  }

  async function createTag(pushTo: string | null): Promise<void> {
    const { name } = field;
    const input = { workspaceId, name, commit, message: message.trim() };
    const created = await work.change(host.request("tag.create", input));
    if (!created.ok) return refuse(name, created.error);
    if (pushTo === null) return work.finish(`Created tag ${name}`);
    setIsPushing(true);
    const target = { kind: "tag" as const, name, objectId: created.value.objectId };
    const problem = await pushRef({ host, workspaceId, work, onRemoteTags }, target, pushTo, { isNew: true });
    if (!problem) return;
    onNotPushed(target, pushTo);
    work.fail(problem);
  }

  function refuse(name: string, error: AppError): void {
    if (field.refuse(name, error)) return;
    work.fail(describeFailure(error, { action: `create ${name}`, done: `created ${name}` }));
  }

  return (
    <Dialog
      title={`Create ${kind}`}
      locked={work.busy !== null}
      buttons={
        <>
          {kind === "tag" && remote !== null && (
            <button
              type="button"
              className="button button-outline"
              aria-disabled={!canSend}
              onClick={() => void (canSend && createTag(remote))}
            >
              {isPushing ? "Pushing…" : "Create and push"}
            </button>
          )}
          {kind === "branch" && (
            <button
              type="button"
              className="button button-outline"
              aria-disabled={!canSend}
              onClick={() => void (canSend && createAndSwitch())}
            >
              {isSwitching ? "Switching…" : "Create and switch"}
            </button>
          )}
          <button type="submit" className="button button-primary" aria-disabled={!canSend}>
            Create
          </button>
        </>
      }
      onSubmit={() => void (canSend && (kind === "tag" ? createTag(null) : createBranch()))}
      onClose={onClose}
    >
      <CommitChip hash={commit} subject={subject} />
      <NameField
        label="Name"
        value={field.text}
        error={field.error}
        hint={kind === "branch" ? "Not linked to a remote branch until the first push." : undefined}
        onChange={field.setText}
      />
      {kind === "tag" && (
        <div className="field">
          <label htmlFor={messageId}>Message (optional)</label>
          <textarea
            id={messageId}
            rows={3}
            value={message}
            aria-describedby={`${messageId}-note`}
            onChange={(event) => setMessage(event.target.value)}
          />
          <span id={`${messageId}-note`} className="field-note">
            With a message the tag is annotated. Without one it is lightweight.
          </span>
        </div>
      )}
      {kind === "tag" && remote !== null && state.remotes.length > 1 && (
        <RemoteField
          label="Remote to push to"
          remotes={state.remotes}
          value={remote}
          locked={work.busy !== null}
          onChange={setRemote}
        />
      )}
    </Dialog>
  );
}

type RenameProps = Pick<CreateProps, "host" | "workspaceId" | "state" | "work" | "onClose"> & {
  name: string;
  /** The full name of the remote branch that stays as it is. */
  remoteName: string | null;
};

export function RenameDialog({ host, workspaceId, state, name, remoteName, work, onClose }: RenameProps) {
  const others = state.branches.map((branch) => branch.name).filter((each) => each !== name);
  const field = useName(name, others, "branch");
  const canSend = field.canSend && work.busy === null;

  async function rename(): Promise<void> {
    const newName = field.name;
    const renamed = await work.change(host.request("branch.rename", { workspaceId, name, newName }));
    if (renamed.ok) return work.finish(`Renamed ${name} to ${newName}`, renamed.value.warning);
    const { error } = renamed;
    if (field.refuse(newName, error)) return;
    work.fail(describeFailure(error, { action: `rename ${name}`, done: `renamed ${name}` }));
  }

  return (
    <Dialog
      title={`Rename ${name}`}
      locked={work.busy !== null}
      buttons={
        <button type="submit" className="button button-primary" aria-disabled={!canSend}>
          Rename
        </button>
      }
      onSubmit={() => void (canSend && rename())}
      onClose={onClose}
    >
      <NameField label="New name" value={field.text} error={field.error} onChange={field.setText} />
      {remoteName !== null && (
        <p className="dialog-note">{remoteName} keeps its name. The next push creates a new remote branch.</p>
      )}
    </Dialog>
  );
}
