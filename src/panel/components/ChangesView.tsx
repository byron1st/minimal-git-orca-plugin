import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  canDiscard,
  canMove,
  type AppError,
  type ChangedEntry,
  type ChangePick,
  type ChangeSection,
  type ChangesRead,
  type DiscardReview,
  type OperationSummary,
  type RepoState,
  type Result,
  type Staging,
} from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "../state/ask";
import { describeFailure, unsettledToast, useDialogWork, type Problem } from "../state/dialogWork";
import { countFiles, fileActions, fileName } from "../state/files";
import type { Message } from "../state/messages";
import { busyProblem, kindOfConflict, nameOfOperation, sidesOf } from "../state/operation";
import {
  dropPicks,
  isPicked,
  keepPicks,
  NO_PICKS,
  pickedCount,
  pickFrom,
  toggleFile,
  toggleSection,
  type Picks,
} from "../state/picks";
import type { ToastMessage } from "../state/refresh";
import { capitalize } from "../text";
import { Caution } from "./Dialog";
import DiscardDialog, { type DiscardTarget } from "./DiscardDialog";
import FilePath from "./FilePath";
import type { Point } from "./floating";
import { BranchBar } from "./Header";
import { useSize } from "./hooks";
import Icon from "./Icon";
import Menu, { type MenuItem } from "./Menu";
import { Notice } from "./Notice";
import OperationStrip from "./OperationStrip";
import ProblemDialog from "./ProblemDialog";

type Props = {
  host: PanelHost;
  workspaceId: string;
  /** null on this machine. */
  hostName: string | null;
  state: RepoState;
  /** Another screen is in front of this one. */
  isCovered: boolean;
  /** Says that the state is out of date. */
  stale: ReactNode;
  /** What is typed for the next commit. */
  message: Message;
  onUpdate(): void;
  onPush(): void;
  onSetUpstream(): void;
  onCreateBranch(): void;
  onStash(): void;
  onResolve(): void;
  onSettings(): void;
  onChanged(): void;
  say(toast: ToastMessage): void;
  /** How much of the bottom is taken, in pixels. */
  onFooter(height: number): void;
  onClose(): void;
};

const NAMES: Record<ChangeSection, string> = { staged: "Staged", unstaged: "Unstaged", untracked: "Untracked" };
const NOT_STAGED = ["unstaged", "untracked"] as const;

type Kept = Extract<Staging, { kind: "done" }>["kept"];
type OpenMenu = { at: Point } & ({ kind: "all" } | { kind: "file"; section: ChangeSection; entry: ChangedEntry });

/** The files that are not committed yet: what the next commit takes, and everything that can be done with them. */
export default function ChangesView({
  host,
  workspaceId,
  hostName,
  state,
  isCovered,
  stale,
  message,
  onChanged,
  say,
  onClose,
  ...on
}: Props) {
  // Nothing closes with a change. The screen stays.
  const work = useDialogWork({ onChanged, say, onClose: () => undefined });
  const { open: openFile, copyPath } = fileActions({ host, workspaceId, hostName, say });
  const backButton = useRef<HTMLButtonElement>(null);
  const resolveButton = useRef<HTMLButtonElement>(null);
  /** Goes up with every change, so that the files are read again. Until they have arrived, nothing else is changed. */
  const [wanted, setWanted] = useState(0);
  const [answered, setAnswered] = useState(0);
  const [read, setRead] = useState<ChangesRead | null>(null);
  const [readError, setReadError] = useState<AppError | null>(null);
  const [picks, setPicks] = useState<Picks>(NO_PICKS);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [discard, setDiscard] = useState<DiscardTarget | null>(null);
  const [isCommitting, setIsCommitting] = useState(false);
  /** What the problem on screen was about, to look at it again. */
  const [refused, setRefused] = useState<DiscardTarget | null>(null);

  useEffect(() => {
    // It is read again once it is in sight.
    if (isCovered) return;
    let isLate = false;
    void ask(host.request("changes.read", { workspaceId })).then((result) => {
      if (isLate) return;
      setAnswered(wanted);
      setReadError(result.ok ? null : result.error);
      if (!result.ok) return;
      setRead(result.value);
      setPicks((picks) => keepPicks(picks, result.value));
    });
    return () => {
      isLate = true;
    };
  }, [host, workspaceId, state.fingerprint, wanted, isCovered]);

  // Also after another screen was in front.
  useLayoutEffect(() => {
    if (!isCovered) (resolveButton.current ?? backButton.current)?.focus();
  }, [isCovered]);
  // A file that moves takes its buttons with it, and the focus must not leave the screen then.
  useLayoutEffect(() => {
    if (!isCovered && document.activeElement === document.body) backButton.current?.focus();
  });

  const busy = work.busy === "changing" || answered < wanted;
  const operation = read ? (read.operation?.summary ?? null) : state.operation;

  /** Sends a change, and reads the files again whatever comes of it. null after a failure, which is shown. */
  async function change<T>(
    request: Promise<Result<T>>,
    /** `button` is what the user pressed. */
    { button, action, done }: { button: string; action: string; done: string },
  ): Promise<T | null> {
    const result = await work.change(request);
    setWanted((count) => count + 1);
    if (result.ok) return result.value;
    if (result.error.unsettled) say(unsettledToast(result.error, { button, hostName }));
    else work.fail(describeFailure(result.error, { action, done }));
    return null;
  }

  /** Nothing was done, because the files are not those that the user saw. */
  const sayMoved = (title: string, done: string) =>
    say({ kind: "note", icon: "refresh", title, text: `Nothing was ${done}. This is the new list.` });

  async function move(verb: "stage" | "unstage", pick: ChangePick): Promise<void> {
    const value = await change(host.request(`changes.${verb}`, { workspaceId, pick }), {
      button: capitalize(verb),
      action: `${verb} the files`,
      done: `${verb}d them`,
    });
    if (!value) return;
    switch (value.kind) {
      case "done": {
        setPicks((picks) => dropPicks(picks, pick));
        if (value.warning) work.finish(`${capitalize(verb)}d the files`, value.warning);
        if (value.kept) say(keptNote(verb, value.kept));
        return;
      }
      case "moved":
        return sayMoved("The files changed", `${verb}d`);
      case "busy":
        return work.fail(busyProblem(state));
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  async function commit(token: string): Promise<void> {
    setIsCommitting(true);
    const sent = message.read();
    const branch = state.head.kind === "detached" ? null : state.head.name;
    const value = await change(host.request("changes.commit", { workspaceId, token, branch, message: sent }), {
      button: "Commit",
      action: "commit",
      done: "made the commit",
    });
    setIsCommitting(false);
    if (!value) return;
    const kept = "Your files stay staged and your message is kept.";
    switch (value.kind) {
      case "done": {
        // Something new can have been typed in the meantime.
        if (message.read() === sent) message.write("");
        const title = `Committed ${countFiles(value.files)}`;
        const changed = value.isChanged ? "A hook of this repository changed what was committed." : undefined;
        if (!value.warning) return say({ kind: "done", title, text: changed });
        const { message: text, detail } = value.warning;
        return say({ kind: "warning", title, text: changed ? `${text} ${changed}` : text, detail });
      }
      case "moved":
        return say({
          kind: "note",
          icon: "refresh",
          title: value.head ? "The current branch has changed" : "The staged files changed",
          text: `Nothing was committed. ${value.head ? "Look where you are now" : "Check the new list"}, then commit again.`,
        });
      case "nothing":
        return say({ kind: "note", title: "Nothing is staged", text: "Nothing was committed. Stage files first." });
      case "noIdentity":
        return work.fail({
          title: "Git needs your name and email",
          text: "This repository has no user name or email to put on the commit. Nothing was committed, and your message is kept.",
          next: "settings",
        });
      case "refused":
        return work.fail({
          title: "The commit was not made",
          text: `${value.isHook ? "A hook in this repository stopped it." : "Git could not complete it."} ${kept}`,
          detail: value.detail,
        });
      case "busy":
        return work.fail(busyProblem(state));
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  async function discardFiles(
    target: DiscardTarget,
    pick: ChangePick,
    { token, count }: Extract<DiscardReview, { kind: "ready" }>,
  ): Promise<void> {
    const name = target.kind === "file" ? fileName(target.path) : null;
    const isDeletion = target.kind === "file" && target.section === "untracked";
    const value = await change(host.request("changes.discard", { workspaceId, pick, token }), {
      button: isDeletion ? "Delete" : "Discard",
      action: isDeletion ? `delete ${name}` : "discard the changes",
      done: isDeletion ? `deleted ${name}` : "discarded them",
    });
    setDiscard(null);
    if (!value) return;
    switch (value.kind) {
      case "done":
        return work.finish(
          name === null
            ? `Discarded ${countFiles(count)}`
            : isDeletion
              ? `Deleted ${name}`
              : `Discarded the changes in ${name}`,
          value.warning,
        );
      case "partial":
        return work.fail(partialProblem(value));
      case "moved":
        setRefused(target);
        return work.fail(movedProblem(target));
      case "busy":
        return work.fail(busyProblem(state));
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  function askToDiscard(section: ChangeSection, { path }: ChangedEntry): void {
    if (section === "staged" || !read) return;
    const isStaged = read.sections.staged.files.some((file) => file.path === path);
    setDiscard({ kind: "file", section, path, isStaged });
  }

  function askToDiscardAll({ sections: { unstaged, untracked } }: ChangesRead): void {
    const files = unstaged.files.filter((entry) => canDiscard("unstaged", entry)).map(({ path }) => path);
    const newFiles = untracked.files.filter((entry) => canDiscard("untracked", entry));
    setDiscard({
      kind: "all",
      files,
      count: files.length + unstaged.count - unstaged.files.length,
      untracked: newFiles.length + untracked.count - untracked.files.length,
    });
  }

  const problem =
    work.problem ??
    (readError && !isCovered && describeFailure(readError, { action: "read the changed files", done: "read them" }));

  /** Closes the problem that is shown, not one that waits behind it. */
  function closeProblem(): void {
    if (work.problem) return work.restart();
    setReadError(null);
    // Without a first read there is nothing to show.
    if (!read) onClose();
  }

  const isEmpty = read !== null && read.total === 0 && !operation;
  const names = read && namesOf(read);
  const [toUnstage, toStage] = read
    ? [
        pickedCount(picks, read, "staged"),
        NOT_STAGED.reduce((count, section) => count + pickedCount(picks, read, section), 0),
      ]
    : [0, 0];
  const selected = operation ? 0 : toStage + toUnstage;

  function fileItems(section: ChangeSection, entry: ChangedEntry): MenuItem[] {
    const verb = section === "staged" ? "unstage" : "stage";
    return [
      { icon: "file", text: "Open in the editor", onSelect: () => void openFile(entry.path) },
      ...(canMove(entry)
        ? [
            {
              icon: verb === "stage" ? ("plus" as const) : ("minus" as const),
              text: capitalize(verb),
              disabled: busy,
              onSelect: () => void move(verb, { files: [{ section, path: entry.path }], all: [] }),
            },
          ]
        : []),
      { icon: "copy", text: "Copy path", onSelect: () => void copyPath(entry.path) },
      ...(canDiscard(section, entry)
        ? [
            {
              icon: "revert" as const,
              text: section === "untracked" ? "Delete file…" : "Discard changes…",
              danger: true,
              separated: true,
              disabled: busy,
              onSelect: () => askToDiscard(section, entry),
            },
          ]
        : []),
    ];
  }

  function allItems(read: ChangesRead): MenuItem[] {
    const { staged, unstaged, untracked } = read.sections;
    const discardable =
      unstaged.count > unstaged.files.length || unstaged.files.some((entry) => canDiscard("unstaged", entry));
    return [
      {
        icon: "plus",
        text: "Stage all",
        disabled: busy || unstaged.movable + untracked.movable === 0,
        onSelect: () => void move("stage", { files: [], all: [...NOT_STAGED] }),
      },
      {
        icon: "minus",
        text: "Unstage all",
        disabled: busy || staged.movable === 0,
        onSelect: () => void move("unstage", { files: [], all: ["staged"] }),
      },
      {
        icon: "revert",
        text: "Discard all unstaged…",
        danger: true,
        separated: true,
        disabled: busy || !discardable,
        onSelect: () => askToDiscardAll(read),
      },
    ];
  }

  return (
    <>
      <main className="settings changes" aria-label="Uncommitted changes" inert={isCovered}>
        <div className="changes-bar">
          <button
            ref={backButton}
            type="button"
            className="icon-button"
            aria-label="Back to the graph"
            onClick={() => onClose()}
          >
            <Icon name="back" />
          </button>
          <h1>Uncommitted changes</h1>
        </div>
        <div className="divided">
          <BranchBar
            state={state}
            onUpdate={on.onUpdate}
            onPush={on.onPush}
            onSetUpstream={on.onSetUpstream}
            onCreateBranch={on.onCreateBranch}
          />
        </div>
        {stale}
        {state.operation && (
          <OperationStrip ref={resolveButton} operation={state.operation} state={state} onResolve={on.onResolve} />
        )}
        {!read || !names ? (
          !readError && (
            <p className="changes-note" role="status">
              Reading…
            </p>
          )
        ) : isEmpty ? (
          <Notice
            icon="check"
            title="No changes"
            text="Your files match the last commit. Files you change show up here."
          >
            <div>
              <button type="button" className="button button-outline" onClick={() => onClose()}>
                Back to graph
              </button>
            </div>
          </Notice>
        ) : (
          <>
            <div className="changes-tools">
              <span className="changes-count" role="status">
                {selected > 0 ? `${selected.toLocaleString("en-US")} selected` : countFiles(read.total, "changed file")}
              </span>
              {operation ? null : selected > 0 ? (
                <>
                  {toUnstage > 0 && (
                    <button
                      type="button"
                      className="button button-outline"
                      aria-disabled={busy}
                      onClick={() => !busy && void move("unstage", pickFrom(picks, ["staged"]))}
                    >
                      Unstage {toUnstage.toLocaleString("en-US")}
                    </button>
                  )}
                  {toStage > 0 && (
                    <button
                      type="button"
                      className="button button-outline"
                      aria-disabled={busy}
                      onClick={() => !busy && void move("stage", pickFrom(picks, NOT_STAGED))}
                    >
                      Stage {toStage.toLocaleString("en-US")}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button type="button" className="button button-outline" onClick={on.onStash}>
                    <Icon name="stash" size={14} />
                    Stash…
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="More actions for all files"
                    aria-haspopup="menu"
                    onClick={(event) => setMenu({ kind: "all", at: below(event.currentTarget) })}
                  >
                    <Icon name="more" />
                  </button>
                </>
              )}
            </div>
            <div className={operation ? "settings-body changes-busy" : "settings-body"}>
              {read.operation && read.conflicts > 0 && <Conflicts read={read} onOpen={openFile} />}
              {(["staged", "unstaged", "untracked"] as const)
                .filter((section) => read.sections[section].count > 0 || (section === "staged" && !operation))
                .map((section) => (
                  <Section
                    key={section}
                    section={section}
                    read={read}
                    picks={operation ? null : picks}
                    nameOf={names}
                    markedPath={menu?.kind === "file" && menu.section === section ? menu.entry.path : null}
                    busy={busy}
                    onPicks={setPicks}
                    onOpen={openFile}
                    onMenu={(at, entry) => setMenu({ kind: "file", at, section, entry })}
                    onDiscard={(entry) => askToDiscard(section, entry)}
                  />
                ))}
            </div>
            <Footer isBusy={operation !== null} onHeight={on.onFooter}>
              {operation ? (
                <p>{waitText(operation)}</p>
              ) : (
                <CommitForm
                  isDetached={state.head.kind === "detached"}
                  message={message}
                  count={read.sections.staged.count}
                  isRunning={isCommitting}
                  busy={busy}
                  onCommit={() => void commit(read.token)}
                />
              )}
            </Footer>
          </>
        )}
      </main>
      {menu && read && (
        <Menu
          title={menu.kind === "all" ? "all files" : menu.entry.path}
          showTitle={menu.kind === "file"}
          items={menu.kind === "all" ? allItems(read) : fileItems(menu.section, menu.entry)}
          at={menu.at}
          onClose={() => setMenu(null)}
        />
      )}
      {problem ? (
        <ProblemDialog
          problem={problem}
          onNext={(next) => {
            work.restart();
            if (next === "resolve") on.onResolve();
            if (next === "settings") on.onSettings();
            if (next === "review") setDiscard(refused);
            if (next === "open file" && refused?.kind === "file") void openFile(refused.path);
          }}
          onClose={closeProblem}
        />
      ) : (
        discard && (
          <DiscardDialog
            host={host}
            workspaceId={workspaceId}
            target={discard}
            busy={work.busy === "changing"}
            onRefused={(kind) => {
              setDiscard(null);
              setWanted((count) => count + 1);
              if (kind === "busy") work.fail(busyProblem(state));
              else sayMoved("There is nothing to discard anymore", "discarded");
            }}
            onFailed={(error) => {
              setDiscard(null);
              setWanted((count) => count + 1);
              work.fail(describeFailure(error, { action: "read the files", done: "read them" }));
            }}
            onStash={() => {
              setDiscard(null);
              on.onStash();
            }}
            onDiscard={(pick, reviewed) => void discardFiles(discard, pick, reviewed)}
            onClose={() => setDiscard(null)}
          />
        )
      )}
    </>
  );
}

function below(button: HTMLElement): Point {
  const { left, bottom } = button.getBoundingClientRect();
  return { x: left, y: bottom + 4 };
}

/** What the buttons of a file call it: its name, or its path when another folder has a file of that name. */
function namesOf({ sections }: ChangesRead): (path: string) => string {
  const paths = new Set(Object.values(sections).flatMap(({ files }) => files.map(({ path }) => path)));
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const name of [...paths].map(fileName)) (seen.has(name) ? twice : seen).add(name);
  return (path) => (twice.has(fileName(path)) ? path : fileName(path));
}

function kindOf(section: ChangeSection, { kind, from, isSubmodule }: ChangedEntry): string {
  switch (kind) {
    case "modified":
      return "Modified";
    case "deleted":
      return isSubmodule ? "Deleted submodule" : "Deleted";
    case "added":
      return isSubmodule ? "New submodule" : "New file";
    case "renamed":
      return `Renamed from ${from === undefined ? "another path" : fileName(from)}`;
    case "submodule":
      return "Submodule at another commit";
    case "submoduleInside":
      return "Submodule with changes inside";
    case "repository":
      return section === "untracked" ? "Another repository" : "Replaced by another repository";
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function waitText(operation: OperationSummary): string {
  switch (operation.kind) {
    case "am":
    case "bisect":
      return `Finish ${operation.kind === "am" ? "git am" : "the bisect"} in a terminal. Staging, discarding and committing wait until it ends.`;
    case "conflicts":
      return "Resolve the conflicts first. Staging, discarding and committing wait until then.";
    case "merge":
    case "rebase":
    case "cherryPick":
    case "revert":
      return `Continue the ${nameOfOperation(operation)} to commit these files. Staging and discarding wait until it ends.`;
    default: {
      const _exhaustive: never = operation;
      return _exhaustive;
    }
  }
}

/** What was picked and stays staged, because Git has the only copy of it. */
function keptNote(verb: "stage" | "unstage", { files, count }: NonNullable<Kept>): ToastMessage {
  const isOne = count === 1;
  const [them, these] = isOne ? ["it", "this file"] : ["them", "these files"];
  return {
    kind: "note",
    title: isOne ? `${fileName(files[0])} stays staged` : `${countFiles(count)} stay staged`,
    text:
      verb === "stage"
        ? `The last commit does not have ${these}, so staging the deletion would lose the staged version. To bring ${them} back, discard the deletion under Unstaged.`
        : `Only Git still has the staged version of ${these}. Bring ${them} back first: discard the deletion under Unstaged.`,
  };
}

function movedProblem(target: DiscardTarget): Problem {
  if (target.kind === "file") {
    return {
      title: `${fileName(target.path)} changed again`,
      text: "Something edited it after you opened this. Nothing was discarded. Look at the file before you discard it.",
      files: [target.path],
      filesLabel: "File that changed",
      next: "review",
      also: "open file",
    };
  }
  return {
    title: "The files changed again",
    text: "Something edited them after you opened this. Nothing was discarded. Look at the files before you discard them.",
    next: "review",
  };
}

function partialProblem({
  deleted,
  restored,
  missing,
  left,
  filesTruncated,
  error,
}: {
  deleted: number;
  restored: number;
  missing: string[];
  left: string[];
  filesTruncated?: true;
  error?: AppError;
}): Problem {
  const done = [
    deleted > 0 && `Deleted ${countFiles(deleted, "new file")}.`,
    restored > 0 && `Took back ${countFiles(restored)}.`,
  ];
  const lost =
    missing.length > 0 &&
    `Git removed ${missing.length === 1 ? "a file" : "files"} and could not write ${missing.length === 1 ? "it" : "them"} again: ${missing.map(fileName).slice(0, 3).join(", ")}${missing.length > 3 ? " and more" : ""}. Discard the deletion to bring ${missing.length === 1 ? "it" : "them"} back.`;
  const rest = left.length > 0 && "The others still have changes.";
  return {
    title: "Not all files were discarded",
    text: [error?.message, ...done, lost, rest].filter(Boolean).join(" "),
    files: [...missing, ...left],
    filesTruncated,
    filesLabel: "Files that still have changes",
    detail: error?.detail,
  };
}

function Checkbox({ state, label, onToggle }: { state: boolean | "mixed"; label: string; onToggle(): void }) {
  return (
    <button type="button" role="checkbox" className="check" aria-checked={state} aria-label={label} onClick={onToggle}>
      <span className="check-box">
        {state !== false && <Icon name={state === true ? "check" : "minus"} size={12} />}
      </span>
    </button>
  );
}

type SectionProps = {
  section: ChangeSection;
  read: ChangesRead;
  /** null while nothing can be changed. */
  picks: Picks | null;
  nameOf(path: string): string;
  /** The file whose menu is open. */
  markedPath: string | null;
  busy: boolean;
  onPicks(change: (picks: Picks) => Picks): void;
  onOpen(path: string): Promise<void>;
  onMenu(at: Point, entry: ChangedEntry): void;
  onDiscard(entry: ChangedEntry): void;
};

function Section({ section, read, picks, nameOf, markedPath, busy, onPicks, onOpen, onMenu, onDiscard }: SectionProps) {
  const { files, count, movable } = read.sections[section];
  const picked = picks ? pickedCount(picks, read, section) : 0;
  const hidden = count - files.length;
  return (
    <section className="changes-section" aria-label={NAMES[section]}>
      <div className="changes-head">
        {picks && movable > 0 && (
          <Checkbox
            state={picked === 0 ? false : picked === movable ? true : "mixed"}
            label={`Select all ${section} files`}
            onToggle={() => onPicks((picks) => toggleSection(picks, read, section))}
          />
        )}
        {picks && movable === 0 && count > 0 && <span className="check" />}
        <h2>
          {NAMES[section]} <span className="muted">{count.toLocaleString("en-US")}</span>
        </h2>
      </div>
      {count === 0 && <p className="changes-note">Nothing staged yet. Select files below, then stage them.</p>}
      <ul hidden={count === 0}>
        {files.map((entry) => (
          <li key={entry.path} className={entry.path === markedPath ? "row-marked" : undefined}>
            {picks &&
              (canMove(entry) ? (
                <Checkbox
                  state={isPicked(picks, section, entry)}
                  label={`Select ${nameOf(entry.path)}`}
                  onToggle={() => onPicks((picks) => toggleFile(picks, read, section, entry.path))}
                />
              ) : (
                <span className="check" />
              ))}
            <FileButton
              path={entry.path}
              isDeleted={entry.kind === "deleted"}
              text={kindOf(section, entry)}
              onOpen={onOpen}
            />
            {picks && canDiscard(section, entry) && (
              <button
                type="button"
                className="icon-button"
                aria-label={`${section === "untracked" ? "Delete" : "Discard changes in"} ${nameOf(entry.path)}`}
                aria-disabled={busy}
                onClick={() => !busy && onDiscard(entry)}
              >
                <Icon name="revert" />
              </button>
            )}
            {picks && (
              <button
                type="button"
                className="icon-button"
                aria-label={`More actions for ${nameOf(entry.path)}`}
                aria-haspopup="menu"
                onClick={(event) => onMenu(below(event.currentTarget), entry)}
              >
                <Icon name="more" />
              </button>
            )}
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <p className="changes-note">
          And {countFiles(hidden, "more file")}.
          {picks && ` Selecting all ${section} files covers ${hidden === 1 ? "this" : "these"} too.`}
        </p>
      )}
    </section>
  );
}

function FileButton({
  path,
  text,
  isDeleted = false,
  onOpen,
}: {
  path: string;
  text: string;
  isDeleted?: boolean;
  onOpen(path: string): Promise<void>;
}) {
  return (
    <button
      type="button"
      className={isDeleted ? "conflict-file changes-deleted" : "conflict-file"}
      title="Open in the editor"
      onClick={() => void onOpen(path)}
    >
      <FilePath path={path} />
      <span className="muted ellipsis">{text}</span>
    </button>
  );
}

/** The files that Git could not merge, without the buttons of the conflict screen. */
function Conflicts({ read, onOpen }: { read: ChangesRead; onOpen(path: string): Promise<void> }) {
  if (!read.operation) return null;
  const { files } = read.operation;
  const sides = sidesOf(read.operation);
  const hidden = read.conflicts - files.length;
  return (
    <section className="changes-section" aria-label="Conflicts">
      <div className="changes-head">
        <h2>
          Conflicts <span className="muted">{read.conflicts.toLocaleString("en-US")}</span>
        </h2>
      </div>
      <ul>
        {files.map((file) => (
          <li key={file.path}>
            <FileButton path={file.path} text={kindOfConflict(file, sides)} onOpen={onOpen} />
          </li>
        ))}
      </ul>
      {hidden > 0 && <p className="changes-note">And {countFiles(hidden, "more file")}.</p>}
    </section>
  );
}

/** The bottom of the screen. Messages stay above it, so it tells its height. */
function Footer({
  isBusy,
  onHeight,
  children,
}: {
  isBusy: boolean;
  onHeight(height: number): void;
  children: ReactNode;
}) {
  const element = useRef<HTMLDivElement>(null);
  const { height } = useSize(element);
  useLayoutEffect(() => {
    // `useSize` leaves out the border.
    onHeight(height + 1);
    return () => onHeight(0);
    // The callback is new with each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [height]);
  return (
    <div ref={element} className={isBusy ? "changes-footer changes-wait" : "changes-footer"}>
      {children}
    </div>
  );
}

type CommitFormProps = {
  isDetached: boolean;
  message: Message;
  /** How many files are staged. */
  count: number;
  isRunning: boolean;
  busy: boolean;
  onCommit(): void;
};

function CommitForm({ isDetached, message, count, isRunning, busy, onCommit }: CommitFormProps) {
  const text = useSyncExternalStore(message.subscribe, message.read);
  const hasMessage = text.trim() !== "";
  const canCommit = count > 0 && hasMessage && !busy;
  return (
    <>
      {isDetached && <Caution>The new commit will not belong to a branch. Create a branch first to keep it.</Caution>}
      <textarea
        aria-label="Commit message"
        placeholder="Commit message"
        rows={3}
        value={text}
        onChange={(event) => message.write(event.target.value)}
      />
      <div className="changes-commit">
        <span className="muted">
          {count === 0 ? "Stage files to commit" : hasMessage ? "" : "Write a message to commit"}
        </span>
        <button
          type="button"
          className="button button-primary"
          aria-disabled={!canCommit}
          onClick={() => canCommit && onCommit()}
        >
          {isRunning ? "Committing…" : count === 0 ? "Commit" : `Commit ${countFiles(count)}`}
        </button>
      </div>
    </>
  );
}
