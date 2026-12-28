import type { ToastMessage } from "../state/refresh";
import Icon from "./Icon";

export default function Toast({ toast, onDismiss }: { toast: ToastMessage; onDismiss(): void }) {
  const { kind, title, text, detail } = toast;
  return (
    <div role="status" className={`toast toast-${kind}`}>
      <Icon name={kind === "done" ? "check" : "warning"} />
      <div className="toast-body">
        <div className="toast-title">{title}</div>
        {text && <div className="toast-text">{text}</div>}
        {detail && (
          <details className="git-output">
            <summary>Git output</summary>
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
