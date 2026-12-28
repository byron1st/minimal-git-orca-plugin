import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import {
  SIGNING_FORMATS,
  textProblem,
  type BranchSettings,
  type Link,
  type RemoteSettings,
  type RepoInfo,
  type RepoState,
  type Setting,
  type SettingKey,
} from "../../protocol";
import type { PanelHost } from "../host/types";
import type { ToastMessage } from "../state/refresh";
import { useSettings, type Settings } from "../state/settings";
import Icon from "./Icon";
import { OpenConfigDialog, RemoteDialog, RemoveRemoteDialog } from "./RemoteDialogs";

/** The sections that another screen leads to. */
export type Section = "remotes" | "upstreams";

/**
 * What is typed into a text field and not saved. `seen` is what the repository had when the user began to type, or what
 * a save has found there since then. With `hasMoved`, it did.
 */
export type Draft = { text: string; seen: Setting["own"]; hasMoved?: true };
export type Drafts = Partial<Record<SettingKey, Draft>>;

type Props = {
  host: PanelHost;
  workspaceId: string;
  repo: RepoInfo;
  state: RepoState;
  isOpen: boolean;
  /** The one to start with; null for the top. */
  section: Section | null;
  drafts: Drafts;
  /** Without a draft, the field shows what is saved. `of` is the one that it is about: any other one stays. */
  onDraft(key: SettingKey, draft: Draft | undefined, of?: Draft): void;
  /** The graph is there, and the button that refreshes it. */
  canRefresh: boolean;
  /** The remote with this name may be another one now, or gone. */
  onRemoteChanged(name: string): void;
  /** The repository may have changed. */
  onChanged(): void;
  say(toast: ToastMessage): void;
  onClose(): void;
};

type OpenDialog =
  | { kind: "add" }
  | { kind: "edit"; remote: RemoteSettings }
  | { kind: "remove"; remote: RemoteSettings }
  | { kind: "config" };

/**
 * The settings in the config file of the repository, over the graph. A change that still runs when the screen is closed
 * is still there when it opens again.
 */
export default function SettingsView(props: Props) {
  const all = useSettings(props);
  return props.isOpen && <SettingsScreen {...props} all={all} />;
}

function SettingsScreen(props: Props & { all: Settings }) {
  const {
    host,
    workspaceId,
    repo,
    state,
    section,
    drafts,
    onDraft,
    canRefresh,
    onRemoteChanged,
    onChanged,
    say,
    onClose,
    all,
  } = props;
  const { settings, error, read } = all;
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const sectionTitle = useRef<HTMLHeadingElement>(null);
  const isRead = settings !== null;

  useLayoutEffect(() => backButton.current?.focus(), []);
  useLayoutEffect(() => {
    if (!isRead || !sectionTitle.current) return;
    sectionTitle.current.focus({ preventScroll: true });
    sectionTitle.current.scrollIntoView({ block: "start" });
  }, [isRead]);

  const work = {
    host,
    workspaceId,
    say,
    onChanged: useCallback(() => {
      onChanged();
      void read();
    }, [onChanged, read]),
    onClose: () => setDialog(null),
  };
  const shared = { host, workspaceId, all, drafts, onDraft };

  return (
    <main className="settings" aria-label="Repository settings">
      <header className="settings-bar">
        <button ref={backButton} type="button" className="icon-button" aria-label="Back" onClick={onClose}>
          <Icon name="back" />
        </button>
        <h1>Repository settings</h1>
      </header>
      <div className="settings-body">
        <p className="settings-note">
          These settings apply to every worktree of {repo.name}. Global Git settings are never changed.
        </p>
        {error && (
          <div className="settings-section" role="alert">
            <p className="detail-error">Could not read the settings. {error.message}</p>
            {error.detail && (
              <details className="git-output">
                <summary>Git output</summary>
                <pre>{error.detail}</pre>
              </details>
            )}
            <button type="button" className="button button-outline settings-retry" onClick={() => void read()}>
              Try again
            </button>
          </div>
        )}
        {!settings && !error && (
          <p className="settings-note" role="status">
            Reading the settings…
          </p>
        )}
        {settings && (
          <>
            <SettingsSection title="User">
              <TextSetting {...shared} label="Name" name="user.name" setting={settings.settings["user.name"]} />
              <TextSetting {...shared} label="Email" name="user.email" setting={settings.settings["user.email"]} />
            </SettingsSection>
            <SettingsSection
              title="Remotes"
              titleRef={section === "remotes" ? sectionTitle : undefined}
              action={
                <button type="button" className="button button-outline" onClick={() => setDialog({ kind: "add" })}>
                  <Icon name="plus" size={14} />
                  Add
                </button>
              }
            >
              {settings.remotes.length === 0 ? (
                <p className="field-note">No remotes yet</p>
              ) : (
                <ul className="remotes">
                  {settings.remotes.map((remote) => (
                    <RemoteRow
                      key={remote.name}
                      remote={remote}
                      onEdit={() => setDialog({ kind: "edit", remote })}
                      onRemove={() => setDialog({ kind: "remove", remote })}
                    />
                  ))}
                </ul>
              )}
            </SettingsSection>
            <SettingsSection title="Signing">
              <SignSetting {...shared} setting={settings.settings["commit.gpgsign"]} />
              <FormatSetting {...shared} setting={settings.settings["gpg.format"]} />
              <TextSetting
                {...shared}
                label="Signing key"
                name="user.signingkey"
                setting={settings.settings["user.signingkey"]}
              />
            </SettingsSection>
            <SettingsSection
              title="Upstream branches"
              titleRef={section === "upstreams" ? sectionTitle : undefined}
              note="Where each local branch updates from"
            >
              {settings.branches.length === 0 && <p className="field-note">No local branches yet</p>}
              {settings.branches.length > 0 && (
                <ul className="upstreams">
                  {settings.branches.map((branch) => (
                    <UpstreamRow key={branch.name} {...shared} branch={branch} state={state} />
                  ))}
                </ul>
              )}
              {settings.branchesTruncated && (
                <p className="field-note">There are more branches than fit here. Set theirs in a terminal.</p>
              )}
            </SettingsSection>
          </>
        )}
        <div className="settings-end">
          <button type="button" className="button button-outline" onClick={() => setDialog({ kind: "config" })}>
            <Icon name="file" size={14} />
            Open .git/config
          </button>
        </div>
      </div>
      {(dialog?.kind === "add" || dialog?.kind === "edit") && (
        <RemoteDialog
          {...work}
          onRemoteChanged={onRemoteChanged}
          canRefresh={canRefresh}
          remote={dialog.kind === "edit" ? dialog.remote : null}
          taken={settings?.remotes.map(({ name }) => name) ?? []}
        />
      )}
      {dialog?.kind === "remove" && (
        <RemoveRemoteDialog
          {...work}
          onRemoteChanged={onRemoteChanged}
          remote={dialog.remote}
          branches={settings?.branches ?? []}
          branchesTruncated={settings?.branchesTruncated ?? false}
        />
      )}
      {dialog?.kind === "config" && <OpenConfigDialog {...work} />}
    </main>
  );
}

type SectionProps = {
  title: string;
  /** Takes the focus when another screen leads here. */
  titleRef?: Ref<HTMLHeadingElement>;
  note?: string;
  action?: ReactNode;
  children: ReactNode;
};

function SettingsSection({ title, titleRef, note, action, children }: SectionProps) {
  const id = useId();
  return (
    <section className="settings-section" aria-labelledby={id}>
      <div className="settings-title">
        <div>
          <h2 id={id} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
            {title}
          </h2>
          {note && <div className="field-note">{note}</div>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

type SettingProps = {
  host: PanelHost;
  workspaceId: string;
  all: Settings;
  drafts: Drafts;
  onDraft: Props["onDraft"];
  setting: Setting;
};

/** Where the value comes from. `value` is how a switch says what it is. */
function noteOf({ origin, own, isInvalid }: Setting, value?: string): string {
  const withValue = (text: string) => (value === undefined ? text : `${text}: ${value}`);
  if (!origin) return withValue("Not set");
  const prefix = isInvalid ? "Git cannot use this value. " : "";
  const { scope } = origin;
  switch (scope) {
    case "repository":
      return `${prefix}Set in this repository${own.length > 1 ? ` ${own.length} times. The last one counts` : ""}`;
    case "global":
    case "system":
      return prefix + withValue(`Inherited from ${scope}`);
    case "include":
      return `${prefix}Set in ${origin.file}, read-only here`;
    case "worktree":
      return `${prefix}Set for this worktree alone, read-only here`;
    case "command":
      return `${prefix}Set in the environment of Git, read-only here`;
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

/** What the messages call them. */
const SUBJECTS: Record<SettingKey, string> = {
  "user.name": "the user name",
  "user.email": "the user email",
  "commit.gpgsign": "commit signing",
  "gpg.format": "the signing format",
  "user.signingkey": "the signing key",
};

/** Saves a value or, without one, goes back to what the repository inherits. `seen` is what the user knows to be there. */
function useSave({ host, workspaceId, all, setting }: SettingProps, key: SettingKey) {
  return (value: string | null, seen = setting.own) =>
    all.change({ id: key, subject: SUBJECTS[key], value }, () =>
      host.request("settings.write", { workspaceId, key, seen, value }),
    );
}

const isSame = (one: Setting["own"], other: Setting["own"]) => JSON.stringify(one) === JSON.stringify(other);

/** Belongs to the control with the id `of`, which takes the focus because the button goes away. */
function InheritButton({ of, disabled, onClick }: { of: string; disabled: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      className="icon-button inherit-button"
      aria-label="Use the inherited value"
      aria-describedby={`${of}-label`}
      title="Use the inherited value"
      aria-disabled={disabled}
      onClick={() => {
        if (disabled) return;
        document.getElementById(of)?.focus();
        onClick();
      }}
    >
      <Icon name="close" />
    </button>
  );
}

/** Nothing is saved before the user says so, because a half-typed text would count at once. */
function TextSetting(props: SettingProps & { label: string; name: SettingKey }) {
  const { label, name, setting, all, drafts, onDraft } = props;
  const id = useId();
  const save = useSave(props, name);
  const { value, own, isReadOnly } = setting;
  const saved = isReadOnly ? (value ?? "") : (own.at(-1) ?? "");
  // One with the saved text is none: the user sees what is there.
  const draft = isReadOnly || drafts[name]?.text === saved ? undefined : drafts[name];
  const text = draft?.text ?? saved;
  const isDirty = draft !== undefined;
  const seen = draft?.seen ?? own;
  const isBusy = all.pending.has(name);
  const wanted = text.trim();
  const canGoBack = own.length > 0 && !isReadOnly;
  const problem = !isDirty
    ? null
    : wanted === "" && canGoBack
      ? "Enter a value, or press the X to use the inherited one."
      : textProblem(wanted);
  const canSave = !isBusy && problem === null;
  const present = own.length > 0 ? `The saved value is now ${saved || "empty"}` : "The saved value is gone";
  const hasMoved = draft?.hasMoved || !isSame(seen, own);
  const status = ["Not saved yet", hasMoved && present, problem].filter(Boolean).join(". ");

  async function send(value: string | null): Promise<void> {
    const sent = drafts[name];
    const result = await save(value, seen);
    if (result.kind === "changed") onDraft(name, undefined, sent);
    // The user sees the new value now, so the next save may replace that.
    if (result.kind === "moved" && result.now && draft) {
      onDraft(name, { text, seen: result.now.settings[name].own, hasMoved: true }, sent);
    }
  }

  return (
    <form
      className="field"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (isDirty && canSave) void send(wanted);
      }}
    >
      <label id={`${id}-label`} htmlFor={id}>
        {label}
      </label>
      <span className="field-row">
        <input
          id={id}
          value={text}
          placeholder={own.length === 0 ? (value ?? "") : ""}
          // It stays readable, and what is typed while a save runs would be lost.
          readOnly={isReadOnly || isBusy}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-note`}
          onChange={({ target: { value } }) =>
            onDraft(name, value === saved ? undefined : { ...draft, text: value, seen })
          }
          onKeyDown={(event) => {
            if (event.key === "Escape" && isDirty && !isBusy) onDraft(name, undefined);
          }}
        />
        {canGoBack && <InheritButton of={id} disabled={isBusy} onClick={() => void send(null)} />}
      </span>
      {isDirty ? (
        <span className="field-note field-actions">
          <span id={`${id}-note`} role="status" className={problem === null ? undefined : "field-error"}>
            {isBusy ? "Saving…" : status}
          </span>
          <button type="submit" className="link-button" aria-disabled={!canSave}>
            Save
          </button>
          <button
            type="button"
            className="link-button"
            aria-disabled={isBusy}
            onClick={() => !isBusy && onDraft(name, undefined)}
          >
            Undo
          </button>
        </span>
      ) : (
        <span id={`${id}-note`} className="field-note">
          {noteOf(setting)}
        </span>
      )}
    </form>
  );
}

function SignSetting(props: SettingProps) {
  const { setting, all } = props;
  const id = useId();
  const key = "commit.gpgsign";
  const save = useSave(props, key);
  const isBusy = all.pending.has(key);
  const isOn = (all.pending.get(key) ?? setting.value) === "true";
  const isDisabled = setting.isReadOnly || isBusy;
  return (
    <div className="switch-row">
      <label htmlFor={id}>
        <span id={`${id}-label`}>Sign commits</span>
        <span id={`${id}-note`} className="field-note">
          {noteOf(setting, setting.isInvalid ? undefined : setting.value === "true" ? "on" : "off")}
        </span>
      </label>
      <input
        id={id}
        type="checkbox"
        role="switch"
        className="switch"
        checked={isOn}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-note`}
        aria-disabled={isDisabled}
        onChange={() => void (!isDisabled && save(isOn ? "false" : "true"))}
      />
      {setting.own.length > 0 && !setting.isReadOnly && (
        <InheritButton of={id} disabled={isBusy} onClick={() => void save(null)} />
      )}
    </div>
  );
}

const FORMAT_NAMES: Record<string, string> = { openpgp: "OpenPGP", ssh: "SSH", x509: "X.509" };

function FormatSetting(props: SettingProps) {
  const { setting, all } = props;
  const id = useId();
  const key = "gpg.format";
  const save = useSave(props, key);
  const isBusy = all.pending.has(key);
  // Git takes this one when there is none.
  const value = all.pending.get(key) ?? setting.value ?? (setting.origin ? "" : "openpgp");
  const formats: string[] = [...SIGNING_FORMATS];
  return (
    <div className="field">
      <label id={`${id}-label`} htmlFor={id}>
        Format
      </label>
      <span className="field-row">
        <span className="select">
          <select
            id={id}
            value={value}
            disabled={setting.isReadOnly}
            aria-describedby={`${id}-note`}
            onChange={(event) => void save(event.target.value)}
          >
            {!formats.includes(value) && (
              <option value={value} disabled>
                {value}
              </option>
            )}
            {formats.map((format) => (
              <option key={format} value={format}>
                {FORMAT_NAMES[format]}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" />
        </span>
        {setting.own.length > 0 && !setting.isReadOnly && (
          <InheritButton of={id} disabled={isBusy} onClick={() => void save(null)} />
        )}
      </span>
      <span id={`${id}-note`} className="field-note">
        {noteOf(setting)}
      </span>
    </div>
  );
}

function RemoteRow({ remote, onEdit, onRemove }: { remote: RemoteSettings; onEdit(): void; onRemove(): void }) {
  const { name, urls, pushUrls, origin } = remote;
  const others = urls.length - 1;
  return (
    <li className="remote">
      <div className="remote-text">
        <div className="remote-name">{name}</div>
        <div className="remote-url mono ellipsis" title={urls.join("\n")}>
          {urls[0]}
        </div>
        {others > 0 && <div className="field-note">{others === 1 ? "And 1 more URL" : `And ${others} more URLs`}</div>}
        {pushUrls.length > 0 && (
          <div className="field-note" title={pushUrls.join("\n")}>
            Push URL set separately, read-only here
          </div>
        )}
        {origin && <div className="field-note">Set in {origin.file ?? "the environment of Git"}, read-only here</div>}
      </div>
      {!origin && (
        <>
          <button type="button" className="icon-button" aria-label={`Edit ${name}`} onClick={onEdit}>
            <Icon name="pencil" />
          </button>
          <button type="button" className="icon-button" aria-label={`Remove ${name}`} onClick={onRemove}>
            <Icon name="trash" />
          </button>
        </>
      )}
    </li>
  );
}

const pathOf = ({ remote, branch }: Link) => `${remote}/${branch}`;

type UpstreamProps = Pick<SettingProps, "host" | "workspaceId" | "all"> & { branch: BranchSettings; state: RepoState };

function UpstreamRow({ host, workspaceId, all, branch, state }: UpstreamProps) {
  const { name, upstream, isGone, isReadOnly } = branch;
  // Every row with every remote branch would be too much for a big repository.
  const [isOpen, setIsOpen] = useState(false);
  const id = `branch ${name}`;
  const noteId = useId();
  const current = upstream && pathOf(upstream);
  const isBusy = all.pending.has(id);
  const value = isBusy ? (all.pending.get(id) ?? "") : (current ?? "");
  const paths = isOpen ? state.remoteBranches.map(pathOf) : value === "" || value === current ? [] : [value];
  const showAll = () => setIsOpen(true);

  function follow(path: string): void {
    const chosen = state.remoteBranches.find((each) => pathOf(each) === path);
    if (path !== "" && !chosen) return;
    const next = chosen ? { remote: chosen.remote, branch: chosen.branch } : null;
    void all.change({ id, subject: `the upstream of ${name}`, value: next && path }, () =>
      host.request("branch.follow", { workspaceId, name, seen: upstream, upstream: next }),
    );
  }

  return (
    <li className="upstream">
      <span className="ellipsis" title={name}>
        {name}
      </span>
      <Icon name="chevronRight" size={14} />
      <span className="select">
        <select
          aria-label={`Upstream of ${name}`}
          aria-describedby={isReadOnly ? noteId : undefined}
          title={current ?? undefined}
          value={value}
          disabled={isReadOnly}
          onPointerDown={showAll}
          onFocus={showAll}
          onChange={(event) => follow(event.target.value)}
        >
          <option value="">None</option>
          {upstream && current !== null && (isGone || !paths.includes(current)) && (
            <option value={current}>
              {upstream.remote === "." ? `${upstream.branch} (local)` : current}
              {isGone && " (gone)"}
            </option>
          )}
          {paths.map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
          {isOpen && state.remoteBranchesTruncated && <option disabled>There are more. Set them in a terminal.</option>}
        </select>
        <Icon name="chevronDown" size={14} />
      </span>
      {isReadOnly && (
        <span id={noteId} className="field-note">
          {name === "HEAD"
            ? "Git takes this name for the current branch, read-only here"
            : "Set more than once or in another file, read-only here"}
        </span>
      )}
    </li>
  );
}
