import Icon from "./Icon";
import { useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";

/** Longer than between the two clicks of a double click. */
const SETTLE_MS = 500;

type Props = {
  title: string;
  /** While a change runs, the dialog stays open. */
  locked?: boolean;
  /** The label of the button that only closes. Without one, the other buttons and Escape do. */
  closeLabel?: string | null;
  /** The buttons after that one. */
  buttons?: ReactNode;
  children: ReactNode;
  /** Makes it a form, which Enter in a text field sends. Dialogs that delete have none, so no key press slips through. */
  onSubmit?(): void;
  onClose(): void;
};

/**
 * The frame of every dialog. The browser keeps the focus inside and gives it back when the dialog closes. A dialog that
 * asks something new needs a new `key`: then its buttons ignore the end of a double click on what was there before.
 */
export default function Dialog(props: Props) {
  const { title, locked = false, closeLabel = "Cancel", buttons, children, onSubmit, onClose } = props;
  const element = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const shownAt = useRef(0);

  useLayoutEffect(() => {
    const dialog = element.current;
    dialog?.showModal();
    shownAt.current = performance.now();
    // The browser takes the first element, which can be a list that scrolls.
    if (!dialog?.querySelector("input")) closeButton.current?.focus();
    return () => dialog?.close();
  }, []);
  // A button that is replaced takes the focus with it, and the next key press must not go to a new one.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) closeButton.current?.focus();
  });

  /** Stops a click that was not meant for the buttons as they are now. Forms need a text first, so they are safe. */
  function dropHastyClick(event: MouseEvent): void {
    // Without a mouse, `detail` is 0. The focus never starts on one of these buttons, so no key gets here by accident.
    const isTooSoon = event.detail > 0 && performance.now() - shownAt.current < SETTLE_MS;
    if (!onSubmit && (event.detail > 1 || isTooSoon)) event.stopPropagation();
  }

  const content = (
    <>
      <h2 id={titleId}>
        <Words text={title} />
      </h2>
      {children}
      <div className="dialog-buttons">
        {closeLabel !== null && (
          <button
            ref={closeButton}
            type="button"
            className="button button-outline"
            aria-disabled={locked}
            // The end of a double click on what opened the dialog is not for it.
            onClick={(event) => event.detail < 2 && !locked && onClose()}
          >
            {closeLabel}
          </button>
        )}
        <div className="dialog-actions" onClickCapture={dropHastyClick}>
          {buttons}
        </div>
      </div>
    </>
  );
  return (
    <dialog
      ref={element}
      className="dialog"
      aria-labelledby={titleId}
      // Holding Enter presses a button again and again.
      onKeyDown={(event) => {
        if (!onSubmit && event.repeat && event.key === "Enter") event.preventDefault();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!locked) onClose();
      }}
      // The browser lets nobody hold a dialog open against a second Escape.
      onClose={() => {
        if (!element.current?.open) onClose();
      }}
    >
      {onSubmit ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!locked) onSubmit();
          }}
        >
          {content}
        </form>
      ) : (
        <div>{content}</div>
      )}
    </dialog>
  );
}

/** A text that breaks between its words, and not inside of a name such as `feature/webhook-retry` while that fits. */
export function Words({ text }: { text: string }) {
  return text.split(/(\S*[-/]\S*)/).map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <span key={index} className="whole">
        {part}
      </span>
    ),
  );
}

/** What to know before the button is pressed. */
export function Caution({ children }: { children: ReactNode }) {
  return (
    <div className="dialog-caution">
      <Icon name="warning" size={14} />
      <span>{children}</span>
    </div>
  );
}

/** The commit that a dialog is about. */
export function CommitChip({ hash, subject }: { hash: string; subject: string | undefined }) {
  return (
    <div className="commit-chip">
      <span className="mono">{hash.slice(0, 7)}</span>
      <span className="ellipsis" title={subject}>
        {subject}
      </span>
    </div>
  );
}
