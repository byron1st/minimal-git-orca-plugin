import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type {
  AppError,
  ConflictFile,
  ConflictKind,
  ConflictSide,
  OperationRead,
  RepoState,
  Result,
} from "../../protocol";
import type { PanelHost } from "../host/types";
import { ask } from "../state/ask";
import { describeFailure, useDialogWork, type Problem } from "../state/dialogWork";
import {
  inProgress,
  kindOfConflict,
  nameAt,
  nameOfOperation,
  rebasing,
  sidesOf,
  stoppedProblem,
  titleOfOperation,
  type InProgress,
  type Side,
} from "../state/operation";
import type { ToastMessage } from "../state/refresh";
import { capitalize } from "../text";
import Dialog, { Caution, CommitChip, Words } from "./Dialog";
import FileList from "./FileList";
import FilePath from "./FilePath";
import Icon from "./Icon";
import Menu, { type MenuItem } from "./Menu";
import ProblemDialog from "./ProblemDialog";
import type { Point } from "./floating";

type Props = {
  host: PanelHost;
  workspaceId: string;
  /** null on this machine. */
  hostName: string | null;
  state: RepoState;
  /** Why the start that led here stopped. */
  problem?: Problem;
  onChanged(): void;
  say(toast: ToastMessage): void;
  /** `isOver`: nothing is left to do here. */
  onClose(isOver?: boolean): void;
};

/** What the screen showed when a confirmation opened. Its request takes the token of that. */
type Shown = { read: OperationRead; branch: string | null };

type Confirm = Shown &
  (
    | { kind: "side"; file: ConflictFile; side: ConflictSide }
    | { kind: "skip" | "abort" }
    | { kind: "markers" | "unstaged"; files: string[]; filesTruncated?: true }
  );

type Verb = "continue" | "skip" | "abort";

/** The sides that have the file, as in the worker. */
const VERSIONS: Record<ConflictKind, ("ours" | "theirs")[]> = {
  bothModified: ["ours", "theirs"],
  bothAdded: ["ours", "theirs"],
  deletedByThem: ["ours"],
  addedByUs: ["ours"],
  deletedByUs: ["theirs"],
  addedByThem: ["theirs"],
  bothDeleted: [],
};

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** For a file that one side does not have. `added`: that side never had it, and did not delete it. */
const oneSided = (kind: ConflictKind, ours: Side, theirs: Side) => ({
  ...(VERSIONS[kind][0] === "theirs" ? { has: theirs, lacks: ours } : { has: ours, lacks: theirs }),
  added: kind === "addedByUs" || kind === "addedByThem",
});

/** The other side of a revert is the state before the commit. */
const isPast = ({ place }: Side) => place.startsWith("before ");

/** The conflict screen that covers the repository, like settings. */
export default function ConflictsView({
  host,
  workspaceId,
  hostName,
  state,
  onChanged,
  say,
  onClose,
  ...props
}: Props) {
  const work = useDialogWork({ onChanged, say, onClose: () => onClose(true) });
  const backButton = useRef<HTMLButtonElement>(null);
  /** Goes up with every change, so that the screen is read again. Until that has arrived, it is not acted on. */
  const [wanted, setWanted] = useState(0);
  const [answered, setAnswered] = useState(0);
  const [read, setRead] = useState<OperationRead | null>(null);
  const [readError, setReadError] = useState<AppError | null>(null);
  const [operation, setOperation] = useState(state.operation);
  const [startProblem, setStartProblem] = useState(props.problem);
  const [menu, setMenu] = useState<{ at: Point; file: ConflictFile } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** The user has heard from us how things ended, so it was not someone outside this panel. */
  const isTold = useRef(false);
  const hasLeft = useRef(false);

  useEffect(() => {
    let isLate = false;
    void ask(host.request("operation.read", { workspaceId })).then((result) => {
      if (isLate) return;
      setAnswered(wanted);
      setReadError(result.ok ? null : result.error);
      if (!result.ok) return;
      const { summary } = result.value;
      setRead(result.value);
      if (summary) setOperation(summary);
    });
    return () => {
      isLate = true;
    };
  }, [host, workspaceId, state.fingerprint, wanted]);

  useLayoutEffect(() => backButton.current?.focus(), []);
  // A row that is resolved takes its buttons with it, and the focus must not leave the screen then.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) backButton.current?.focus();
  });

  const busy = work.busy === "changing" || answered < wanted;
  const problem =
    work.problem ??
    startProblem ??
    (readError && describeFailure(readError, { action: "read the conflicts", done: "read them" }));
  const isOver = read !== null && !read.summary && read.files.length === 0;

  function sayEnded(): void {
    const ended = operation && inProgress(operation);
    say({
      kind: "note",
      title: ended ? `The ${nameOfOperation(ended)} already ended` : "The conflicts are already resolved",
      text: `Someone ${ended ? "finished it" : "resolved them"} outside this panel. Nothing else was changed.`,
    });
  }

  // An effect, because the screen closes itself. A problem that is shown stays until the user has read it.
  useEffect(() => {
    if (!isOver || busy || problem || hasLeft.current) return;
    hasLeft.current = true;
    if (!isTold.current) sayEnded();
    onClose(true);
  });

  /** Sends a change, and reads the screen again whatever comes of it. null after a failure, which is shown. */
  async function change<T>(
    request: Promise<Result<T>>,
    /** `button` is what the user pressed. */
    { button, action, done }: { button: string; action: string; done: string },
  ): Promise<T | null> {
    const result = await work.change(request);
    setConfirm(null);
    setWanted((count) => count + 1);
    if (result.ok) return result.value;
    isTold.current = true;
    const { code, message, detail, unsettled } = result.error;
    // It is not known whether it was done, so this does not say that it failed.
    if (unsettled) {
      const title =
        code !== "timeout" && hostName !== null ? `${hostName} stopped answering` : "The result is not known";
      const text = `${code === "timeout" ? `${message} ` : ""}${button} may or may not have finished. The state shown here was read again.`;
      say({ kind: "failed", title, text, detail });
    } else work.fail(describeFailure(result.error, { action, done }));
    return null;
  }

  function fail(next: Problem): void {
    isTold.current = true;
    work.fail(next);
  }

  /** Nothing was done, because the state is not what the user saw. */
  const sayChanged = (title: string, what = "state") =>
    say({ kind: "note", icon: "refresh", title, text: `Nothing was changed. The ${what} shown here was read again.` });

  /** `shown` is what the screen showed when this was chosen, or when its confirmation opened. */
  async function resolve({ read }: Shown, path: string, side?: ConflictSide): Promise<void> {
    const input = { workspaceId, token: read.token, path, ...(side && { side }) };
    const name = fileName(path);
    const value = await change(host.request("conflict.resolve", input), {
      button: "Mark resolved",
      action: `mark ${name} resolved`,
      done: `marked ${name} resolved`,
    });
    if (!value) return;
    switch (value.kind) {
      case "done":
        return work.finish("All conflicts are resolved", value.warning);
      case "stopped":
        return;
      case "moved":
        return sayChanged("The file or the operation has changed", "list");
      case "nothing":
        sayEnded();
        isTold.current = true;
        return;
      case "unstaged":
      case "markers":
      case "unresolved":
        // Only a step of the operation answers so.
        return;
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  async function step(
    verb: Verb,
    { read, branch }: Shown,
    options?: { confirmMarkers?: true; restage?: true },
  ): Promise<void> {
    const current = inProgress(read.summary);
    if (!current) return;
    const name = nameOfOperation(current);
    const input = { workspaceId, token: read.token };
    const request =
      verb === "continue"
        ? host.request("operation.continue", { ...input, ...options })
        : host.request(verb === "skip" ? "operation.skip" : "operation.abort", input);
    const value = await change(request, {
      button: capitalize(verb),
      action: verb === "skip" ? "skip the commit" : `${verb} the ${name}`,
      done: verb === "skip" ? "skipped the commit" : `${verb === "abort" ? "aborted" : "continued"} the ${name}`,
    });
    if (!value) return;
    switch (value.kind) {
      case "done":
        return work.finish(
          verb === "continue"
            ? doneTitle(current, read.current !== undefined)
            : verb === "skip"
              ? "Skipped the commit"
              : `Aborted the ${name}`,
          value.warning,
        );
      case "stopped":
        // About the commit that was made before it stopped again.
        if (value.warning) {
          const { message: text, detail } = value.warning;
          say({ kind: "warning", title: `Went on with the ${name}`, text, detail });
        }
        if (value.error) fail(stoppedProblem(verb, current.kind, value.error));
        return;
      case "unstaged":
      case "markers":
        if (work.isOpen()) return setConfirm({ read, branch, ...value });
        return fail({ title: `Could not continue the ${name}`, text: "Nothing was committed. Open Resolve again." });
      case "moved":
        return sayChanged("The operation has changed");
      case "unresolved":
        return sayChanged("Some files are still conflicted", "list");
      case "nothing":
        sayEnded();
        isTold.current = true;
        if (work.isOpen()) onClose(true);
        return;
      default: {
        const _exhaustive: never = value;
        return _exhaustive;
      }
    }
  }

  /** Without a commit that the continue was for, only the operation can be named. */
  function doneTitle(current: InProgress, hasCommit: boolean): string {
    switch (current.kind) {
      case "merge":
        return `Merged ${nameAt(state, current.target)}`;
      case "rebase":
        return `Rebased onto ${nameAt(state, current.onto)}`;
      case "cherryPick":
        return hasCommit ? `Cherry-picked ${current.commit.slice(0, 7)}` : "Finished the cherry-pick";
      case "revert":
        return hasCommit ? `Reverted ${current.commit.slice(0, 7)}` : "Finished the revert";
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  }

  // Not through `work`, which would say that no change is running while one is.
  async function openFile(path: string): Promise<void> {
    const result = await ask(host.request("conflict.open", { workspaceId, path }));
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
  }

  async function copyPath(path: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      say({ kind: "done", title: "Copied the path" });
    } catch (cause) {
      console.error("[minimal-git] Could not copy the path", cause);
      say({ kind: "failed", title: "Could not copy the path", text: path });
    }
  }

  const shown: Shown | null = read && { read, branch: state.head.kind === "detached" ? null : state.head.name };
  const summary = read ? read.summary : state.operation;
  const files = read?.files ?? [];
  const resolved = read?.resolved ?? [];
  const current = inProgress(read?.summary ?? null);
  const sides = read && sidesOf(read);

  /** Closes the problem that is shown, not one that waits behind it. */
  function closeProblem(): void {
    if (work.problem) return work.restart();
    if (startProblem) return setStartProblem(undefined);
    setReadError(null);
    // Without a first read there is nothing to go back to.
    if (!read) onClose();
  }

  return (
    <main className="settings" aria-label="Conflicts">
      <div className="settings-bar">
        <button ref={backButton} type="button" className="icon-button" aria-label="Back" onClick={() => onClose()}>
          <Icon name="back" />
        </button>
        <h1>{summary ? titleOfOperation(summary) : "Conflicts"}</h1>
      </div>
      <div className="settings-body conflicts">
        {!shown || !sides ? (
          !readError && (
            <p className="conflict-head muted" role="status">
              Reading…
            </p>
          )
        ) : shown.read.empty ? (
          <Empty
            {...shown}
            busy={busy}
            onSkip={() => setConfirm({ ...shown, kind: "skip" })}
            onAbort={() => setConfirm({ ...shown, kind: "abort" })}
          />
        ) : (
          <Head {...shown} state={state} />
        )}
        {files.length > 0 && shown && sides && (
          <>
            <h2>
              To resolve{" "}
              <span className="muted">
                {files.length}
                {read?.filesTruncated && "+"}
              </span>
            </h2>
            <ul className="conflict-list">
              {files.map((file) => (
                <li key={file.path} className={menu?.file.path === file.path ? "row-marked" : undefined}>
                  <Icon name="warning" size={14} />
                  <button
                    type="button"
                    className="conflict-file"
                    title="Open in the editor"
                    onClick={() => void openFile(file.path)}
                  >
                    <FilePath path={file.path} />
                    <span className="muted ellipsis">{kindOfConflict(file, sides)}</span>
                  </button>
                  <button
                    type="button"
                    className="button button-outline mark-resolved"
                    aria-label={`Mark ${file.path} resolved`}
                    title="Mark as resolved"
                    aria-disabled={busy}
                    // The end of a double click can be on the next file, which has moved up here.
                    onClick={(event) => event.detail < 2 && !busy && void resolve(shown, file.path)}
                  >
                    <Icon name="check" />
                    <span>Mark resolved</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Actions for ${file.path}`}
                    onClick={(event) => {
                      const { left, bottom } = event.currentTarget.getBoundingClientRect();
                      setMenu({ at: { x: left, y: bottom + 4 }, file });
                    }}
                  >
                    <Icon name="more" />
                  </button>
                </li>
              ))}
            </ul>
            {read?.filesTruncated && <p className="conflict-note muted">There are more.</p>}
          </>
        )}
        {resolved.length > 0 && (
          <>
            <h2>
              Resolved <span className="muted">{resolved.length}</span>
            </h2>
            <ul className="conflict-list">
              {resolved.map((path) => (
                <li key={path}>
                  <Icon name="check" size={14} />
                  <FilePath path={path} />
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {current && shown && !shown.read.empty && (
        <div className="conflict-actions">
          <button
            type="button"
            className="button button-outline"
            aria-disabled={busy}
            onClick={() => !busy && setConfirm({ ...shown, kind: "abort" })}
          >
            Abort…
          </button>
          {/* Between two commits, and for a merge, there is none to leave out. */}
          {shown.read.current && (
            <button
              type="button"
              className="button button-outline"
              aria-disabled={busy}
              onClick={() => !busy && setConfirm({ ...shown, kind: "skip" })}
            >
              Skip…
            </button>
          )}
          <button
            type="button"
            className="button button-primary conflict-continue"
            aria-disabled={busy || files.length > 0}
            onClick={() => !busy && files.length === 0 && void step("continue", shown)}
          >
            <span>
              Continue <span className="continue-what">{nameOfOperation(current)}</span>
            </span>
          </button>
        </div>
      )}
      {menu && shown && (
        <FileMenu
          file={menu.file}
          read={shown.read}
          busy={busy}
          at={menu.at}
          onOpen={() => void openFile(menu.file.path)}
          onMark={() => void resolve(shown, menu.file.path)}
          onChoose={(side) => setConfirm({ ...shown, kind: "side", file: menu.file, side })}
          onCopy={() => void copyPath(menu.file.path)}
          onClose={() => setMenu(null)}
        />
      )}
      {problem ? (
        <ProblemDialog problem={problem} onClose={closeProblem} />
      ) : (
        confirm && (
          <ConfirmDialog
            // A new question ignores the end of a double click on the one before.
            key={`${confirm.kind} ${wanted}`}
            confirm={confirm}
            isAmbiguous={
              confirm.kind === "side" &&
              [...files.map(({ path }) => path), ...resolved].filter(
                (path) => fileName(path) === fileName(confirm.file.path),
              ).length > 1
            }
            busy={work.busy === "changing"}
            onClose={() => setConfirm(null)}
            onResolve={(path, side) => void resolve(confirm, path, side)}
            onStep={(verb, options) => void step(verb, confirm, options)}
            onOpen={(path) => {
              setConfirm(null);
              void openFile(path);
            }}
          />
        )
      )}
    </main>
  );
}

/** There is nothing to commit, so the operation can only be skipped or aborted. */
function Empty({ read, branch, busy, onSkip, onAbort }: Shown & { busy: boolean; onSkip(): void; onAbort(): void }) {
  const { summary, current, empty } = read;
  const [title, text] =
    empty === "resolved"
      ? [
          "Nothing left to commit",
          `You resolved the conflicts to what ${branch ?? "the detached HEAD"} already has, so there is nothing to commit.${current ? " Skipping this commit drops nothing more." : ""}`,
        ]
      : summary?.kind === "revert"
        ? [
            "These changes are already undone on your branch",
            "Reverting this commit would change nothing here, so Git stopped.",
          ]
        : [
            "These changes are already on your branch",
            "Cherry-picking this commit would change nothing here, so Git stopped.",
          ];
  return (
    <div className="notice">
      <Icon name={summary?.kind === "revert" ? "revert" : "pick"} size={22} />
      <h2>{title}</h2>
      {current && <CommitChip hash={current.hash} subject={current.subject} />}
      <p>{text}</p>
      <div className="conflict-ways">
        {current && (
          <button
            type="button"
            className="button button-primary"
            aria-disabled={busy}
            onClick={() => !busy && onSkip()}
          >
            Skip commit…
          </button>
        )}
        <button type="button" className="button button-outline" aria-disabled={busy} onClick={() => !busy && onAbort()}>
          Abort…
        </button>
      </div>
    </div>
  );
}

type FileMenuProps = {
  file: ConflictFile;
  read: OperationRead;
  busy: boolean;
  at: Point;
  onOpen(): void;
  onMark(): void;
  onChoose(side: ConflictSide): void;
  onCopy(): void;
  onClose(): void;
};

/** What can be done with a conflicted file, by the sides that have it. */
function FileMenu({ file, read, busy, at, onOpen, onMark, onChoose, onCopy, onClose }: FileMenuProps) {
  const { ours, theirs } = sidesOf(read);
  const versions = VERSIONS[file.kind];
  const open: MenuItem = { icon: "file", text: "Open in the editor", onSelect: onOpen };
  const copy: MenuItem = { icon: "copy", text: "Copy path", separated: true, onSelect: onCopy };
  const title = file.path;
  if (versions.length === 2) {
    const whole = (side: "ours" | "theirs", { name }: Side): MenuItem => ({
      icon: "branch",
      text: `Use the whole file from ${name}…`,
      disabled: busy,
      onSelect: () => onChoose(side),
    });
    const mark: MenuItem = { icon: "check", text: "Mark as resolved", disabled: busy, onSelect: onMark };
    // The branch that the changes meet comes first: in a rebase that is the one it goes onto.
    const [first, second] =
      read.summary?.kind === "rebase"
        ? [whole("ours", ours), whole("theirs", theirs)]
        : [whole("theirs", theirs), whole("ours", ours)];
    const items = [open, mark, { ...first, separated: true }, second, copy];
    return <Menu title={title} isWide items={items} at={at} onClose={onClose} />;
  }
  // One side does not have the file, or neither has.
  const { has, lacks, added } = oneSided(file.kind, ours, theirs);
  const keep: MenuItem = {
    icon: "check",
    text: "Keep the file…",
    note: isPast(has) ? `As it was ${has.place}` : `As ${added ? "added" : "changed"} ${has.place}`,
    separated: true,
    disabled: busy,
    onSelect: () => onChoose("keep"),
  };
  const remove: MenuItem = {
    icon: "trash",
    text: "Delete the file…",
    note: versions.length === 0 ? "Deleted on both sides" : `As ${lacks.place}`,
    danger: true,
    separated: versions.length === 0,
    disabled: busy,
    onSelect: () => onChoose("delete"),
  };
  const items = versions.length === 0 ? [open, remove, copy] : [open, keep, remove, copy];
  return <Menu title={title} isWide items={items} at={at} onClose={onClose} />;
}

/** What is in progress, and what to do about it. */
function Head({ read, branch, state }: Shown & { state: RepoState }) {
  const { summary, current, files } = read;
  const onto = branch ?? "the detached HEAD";
  const todo = "Click a file to fix it in the Orca editor, then mark it resolved.";
  const isResolved = files.length === 0;
  const chip = current && <CommitChip hash={current.hash} subject={current.subject} />;
  const block = (title: string, text: string, between?: ReactNode) => (
    <div className="conflict-head">
      <h2>{title}</h2>
      {between}
      <p className="muted">{text}</p>
    </div>
  );
  switch (summary?.kind) {
    case "merge":
      return block(
        `Merging ${nameAt(state, summary.target)} into ${onto}`,
        isResolved ? "Every file is resolved. Continue to make the merge commit." : todo,
      );
    case "rebase": {
      const title = rebasing(summary, state);
      // Between two commits, the step would name one that is not waiting.
      if (!current) return block(title, isResolved ? "Continue to go on with the rebase." : todo);
      return block(
        title,
        isResolved
          ? "Every file is resolved. Continue to go on with the rebase."
          : "Fix this commit’s files, then continue. The next commit may conflict too.",
        <>
          <div className="conflict-step">
            <span>
              Commit {summary.step} of {summary.total}
            </span>
            <Steps step={summary.step} total={summary.total} />
          </div>
          {chip}
        </>,
      );
    }
    case "cherryPick":
    case "revert": {
      const picks = summary.kind === "cherryPick";
      if (!current) {
        const title = picks ? `Cherry-picking onto ${onto}` : `Reverting on ${onto}`;
        return block(title, isResolved ? "Continue to go on with the rest." : todo);
      }
      return block(
        picks
          ? `Cherry-picking ${summary.commit.slice(0, 7)} onto ${onto}`
          : `Reverting ${summary.commit.slice(0, 7)} on ${onto}`,
        isResolved ? "Every file is resolved. Continue to make the commit." : todo,
        chip,
      );
    }
    case "conflicts": {
      // All of them, also when the list is cut.
      const count = summary.conflicts;
      const stash = state.stashCount > 0 ? " If a stash caused this, it is still in Stashes." : "";
      return block(
        count === 1 ? "1 file has unresolved conflicts" : `${count} files have unresolved conflicts`,
        `Nothing is in progress in Git, so there is nothing to continue or abort. Mark every file as resolved to finish.${stash}`,
      );
    }
    case "am":
    case "bisect":
      return block(titleOfOperation(summary), "Finish it in a terminal.");
    case undefined:
      return null;
    default: {
      const _exhaustive: never = summary;
      return _exhaustive;
    }
  }
}

/** More than this would be too thin to count. */
const MAX_STEPS = 24;

/** A piece for each commit: those that are done, the one in progress, and those to come. */
function Steps({ step, total }: { step: number; total: number }) {
  const isCounted = total <= MAX_STEPS;
  const pieces = isCounted
    ? Array.from({ length: total }, (_, index) => ({ kind: index + 1 - step, size: 1 }))
    : [step - 1, 1, total - step].map((size, index) => ({ kind: index - 1, size }));
  return (
    <span className="steps" aria-hidden="true">
      {pieces.map(({ kind, size }, index) => (
        <span
          key={index}
          className={kind < 0 ? "steps-done" : kind === 0 ? "steps-current" : undefined}
          style={{ flexGrow: size }}
        />
      ))}
    </span>
  );
}

type ConfirmProps = {
  confirm: Confirm;
  /** Another file of the conflicts has the same name in another folder. */
  isAmbiguous: boolean;
  busy: boolean;
  onClose(): void;
  onResolve(path: string, side: ConflictSide): void;
  onStep(verb: Verb, options?: { confirmMarkers?: true; restage?: true }): void;
  onOpen(path: string): void;
};

function ConfirmDialog({ confirm, isAmbiguous, busy, onClose, onResolve, onStep, onOpen }: ConfirmProps) {
  const button = (text: string, run: () => void, kind: "primary" | "danger" | "outline" = "primary") => (
    <button type="button" className={`button button-${kind}`} aria-disabled={busy} onClick={() => !busy && run()}>
      {busy ? "Working…" : text}
    </button>
  );
  const dialog = (title: string, buttons: ReactNode, children: ReactNode, closeLabel?: string | null) => (
    <Dialog title={title} locked={busy} closeLabel={closeLabel} buttons={buttons} onClose={onClose}>
      {children}
    </Dialog>
  );
  const { read, branch } = confirm;
  const current = inProgress(read.summary);

  if (confirm.kind === "side") {
    const { file, side } = confirm;
    const { ours, theirs } = sidesOf(read);
    const name = fileName(file.path);
    const path = isAmbiguous && <p className="dialog-path mono">{file.path}</p>;
    const run = () => onResolve(file.path, side);
    switch (side) {
      case "ours":
      case "theirs": {
        const [used, dropped] = side === "ours" ? [ours, theirs] : [theirs, ours];
        // Some names are a few words, which do not go before "’s".
        const label = used.name.includes(" ") ? "Use that version" : `Use ${used.name}’s file`;
        return dialog(
          `Use all of ${name} from ${used.name}?`,
          button(label, run, "danger"),
          <>
            {path}
            <p>
              <Words
                text={`What ${dropped.name} changed in this file is dropped, and so are the edits you made while resolving it. The file is then marked resolved.`}
              />
            </p>
          </>,
        );
      }
      case "keep": {
        const { has, lacks, added } = oneSided(file.kind, ours, theirs);
        const dropped = added
          ? `It stays, although it is not there ${lacks.place}.`
          : isPast(lacks)
            ? "The revert would delete it, and that deletion is dropped."
            : `It was deleted ${lacks.place}, and that deletion is dropped.`;
        return dialog(
          `Keep ${name}?`,
          button("Keep the file", run),
          <>
            {path}
            <p>
              It stays as it {isPast(has) ? "was" : "is"} {has.place}, and the edits you made while resolving it are
              dropped. The file is then marked resolved.
            </p>
            {file.kind !== "bothDeleted" && <p>{dropped}</p>}
          </>,
        );
      }
      case "delete": {
        const { has, added } = oneSided(file.kind, ours, theirs);
        const dropped = isPast(has)
          ? "The revert would bring it back, and that is dropped."
          : added
            ? `What was added ${has.place} is dropped.`
            : `The changes made to it ${has.place} are dropped.`;
        return dialog(
          `Delete ${name}?`,
          button("Delete the file", run, "danger"),
          <>
            {path}
            <p>The file is deleted, and so are the edits you made while resolving it. It is then marked resolved.</p>
            {file.kind !== "bothDeleted" && <p>{dropped}</p>}
          </>,
        );
      }
      default: {
        const _exhaustive: never = side;
        return _exhaustive;
      }
    }
  }

  if (!current) return null;
  const name = nameOfOperation(current);
  const lostEdits = current.kind === "rebase" && (
    <Caution>Edits to tracked files that you made since it stopped are lost too.</Caution>
  );

  switch (confirm.kind) {
    case "markers": {
      const [first] = confirm.files;
      const one = confirm.files.length === 1;
      return dialog(
        one ? "A file still has conflict markers" : "Files still have conflict markers",
        <>
          {button("Continue anyway", () => onStep("continue", { confirmMarkers: true }), "outline")}
          {button(one ? "Open the file" : "Open the first file", () => onOpen(first))}
        </>,
        <>
          <p>
            {"<<<<<<<"}{" "}
            {one
              ? "is still in this file. Git would commit it as it is."
              : "is still in these files. Git would commit them as they are."}
          </p>
          <FileList files={confirm.files} truncated={confirm.filesTruncated} label="Files with conflict markers" />
        </>,
        null,
      );
    }
    case "unstaged":
      return dialog(
        "Edited after being marked resolved",
        button("Stage and continue", () => onStep("continue", { restage: true })),
        <>
          <p>
            These files were edited after they were marked as resolved. Git would leave those edits out. Stage them to
            take them along, then continue.
          </p>
          <FileList files={confirm.files} truncated={confirm.filesTruncated} label="Edited files" />
        </>,
      );
    case "skip": {
      if (read.empty) {
        return dialog(
          "Skip this commit?",
          button("Skip commit", () => onStep("skip")),
          <>
            {read.current && <CommitChip hash={read.current.hash} subject={read.current.subject} />}
            <p>
              Git goes on without it.{" "}
              {read.empty === "resolved"
                ? "Your resolution left nothing to commit, so skipping drops nothing more."
                : "It would change nothing here."}
            </p>
          </>,
        );
      }
      const onto = branch ?? "the detached HEAD";
      const left =
        current.kind === "rebase"
          ? `Its changes will not be on ${current.branch ?? "the detached HEAD"} after the rebase.`
          : current.kind === "revert"
            ? `It is not reverted, so ${onto} keeps its changes.`
            : `Its changes will not be on ${onto}.`;
      return dialog(
        "Skip this commit?",
        button("Skip commit", () => onStep("skip"), "danger"),
        <>
          {read.current && <CommitChip hash={read.current.hash} subject={read.current.subject} />}
          <p>
            <Words text={`${left} What you resolved for it is lost.`} />
          </p>
          {lostEdits}
        </>,
      );
    }
    case "abort": {
      const whose = `${(current.kind === "rebase" ? current.branch : branch) ?? "The detached HEAD"} and your files go`;
      const still = {
        merge: "Keep merging",
        rebase: "Keep rebasing",
        cherryPick: "Keep cherry-picking",
        revert: "Keep reverting",
      }[current.kind];
      return dialog(
        `Abort the ${name}?`,
        button(`Abort ${name}`, () => onStep("abort"), "danger"),
        <>
          <p>
            <Words
              text={`${whose} back to how they were before the ${name}.${read.empty ? "" : " What you resolved so far is lost."}`}
            />
          </p>
          {lostEdits}
          {current.kind === "merge" && (
            <Caution>If this merge started with uncommitted changes, some of them may not come back.</Caution>
          )}
        </>,
        still,
      );
    }
    default: {
      const _exhaustive: never = confirm;
      return _exhaustive;
    }
  }
}
