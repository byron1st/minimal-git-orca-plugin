import { useId, useState } from "react";
import type { RepoState } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, type DialogWork } from "../state/dialogWork";
import Dialog, { CommitChip } from "./Dialog";

type NameFieldProps = {
  label: string;
  value: string;
  error: string | null;
  hint?: string;
  onChange(value: string): void;
};

function NameField({ label, value, error, hint, onChange }: NameFieldProps) {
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
function useName(initial: string, taken: string[], kind: "branch" | "tag") {
  const [text, setText] = useState(initial);
  /** What Git said about a name when it was sent. */
  const [refusal, setRefusal] = useState<{ name: string; message: string } | null>(null);
  const name = text.trim();
  const error = taken.includes(name)
    ? `A ${kind} named ${name} already exists.`
    : refusal?.name === name
      ? refusal.message
      : null;
  return { text, setText, name, error, canSend: name !== "" && name !== initial && error === null, setRefusal };
}

type CreateProps = {
  host: PanelHost;
  workspaceId: string;
  state: RepoState;
  kind: "branch" | "tag";
  commit: string;
  subject: string | undefined;
  work: DialogWork;
  onClose(): void;
};

export function CreateDialog({ host, workspaceId, state, kind, commit, subject, work, onClose }: CreateProps) {
  const field = useName(
    "",
    (kind === "branch" ? state.branches : state.tags).map(({ name }) => name),
    kind,
  );
  const [message, setMessage] = useState("");
  const messageId = useId();
  const canSend = field.canSend && work.busy === null;

  async function create(): Promise<void> {
    const { name } = field;
    const input = { workspaceId, name, commit };
    const created = await work.change(
      kind === "branch"
        ? host.request("branch.create", input)
        : host.request("tag.create", { ...input, message: message.trim() }),
    );
    if (created.ok) return work.finish(`Created ${kind} ${name}`);
    const { error } = created;
    if (error.code === "invalid_name" || error.code === "ref_exists") {
      return field.setRefusal({ name, message: error.message });
    }
    work.fail(describeFailure(error, { action: `create ${name}`, done: `created ${name}` }));
  }

  return (
    <Dialog
      title={`Create ${kind}`}
      locked={work.busy !== null}
      buttons={
        <button type="submit" className="button button-primary" aria-disabled={!canSend}>
          Create
        </button>
      }
      onSubmit={() => void (canSend && create())}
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
    if (error.code === "invalid_name" || error.code === "ref_exists") {
      return field.setRefusal({ name: newName, message: error.message });
    }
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
