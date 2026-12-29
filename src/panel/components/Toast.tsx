import { useLayoutEffect, useRef } from "react";
import { toastKey, type ToastMessage } from "../state/refresh";
import Icon from "./Icon";

type Props = {
  toasts: ToastMessage[];
  /** Above the buttons at the bottom of the conflict screen. */
  isRaised?: boolean;
  onDismiss(toast: ToastMessage): void;
};

/** The messages, with the newest at the bottom. */
export default function Toasts({ toasts, isRaised = false, onDismiss }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const newest = toasts.at(-1);
  // They scroll when they are too many for the panel.
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [newest]);
  return (
    <div ref={list} className={isRaised ? "toasts toasts-raised" : "toasts"}>
      {toasts.map((toast) => (
        <Toast key={toastKey(toast)} toast={toast} onDismiss={() => onDismiss(toast)} />
      ))}
    </div>
  );
}

function Toast({ toast, onDismiss }: { toast: ToastMessage; onDismiss(): void }) {
  const { kind, title, text, path, detail, icon } = toast;
  return (
    <div role="status" className={`toast toast-${kind}`}>
      <Icon name={icon ?? (kind === "done" || kind === "note" ? "check" : "warning")} />
      <div className="toast-body">
        <div className="toast-title">{title}</div>
        {path && <div className="toast-text mono">{path}</div>}
        {text && <div className="toast-text">{text}</div>}
        {detail && (
          <details className="git-output">
            <summary>{path ? "Details" : "Git output"}</summary>
            <pre>{detail}</pre>
          </details>
        )}
      </div>
      <button type="button" className="icon-button toast-close" aria-label="Dismiss" onClick={onDismiss}>
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
