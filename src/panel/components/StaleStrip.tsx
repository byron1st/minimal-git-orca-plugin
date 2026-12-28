import type { ReactNode } from "react";
import type { AppError } from "../../protocol";
import type { Stale } from "../state/repository";
import Icon from "./Icon";
import { clock } from "./time";

/** Says that the graph below is the last one that could be read. */
export default function StaleStrip({ stale, host, onRetry }: { stale: Stale; host: string | null; onRetry(): void }) {
  const { code, message } = stale.error;
  const isSilent = host !== null && (code === "host_unreachable" || code === "timeout");
  return (
    <Strip onRetry={onRetry}>
      Last checked {clock(stale.checkedAt)}. {isSilent ? `${host} is not answering.` : message}
    </Strip>
  );
}

/** Says that the graph below ends too early. */
export function PageErrorStrip({ error, onRetry }: { error: AppError; onRetry(): void }) {
  return <Strip onRetry={onRetry}>Could not read older commits. {error.message}</Strip>;
}

function Strip({ children, onRetry }: { children: ReactNode; onRetry(): void }) {
  return (
    <div role="status" className="stale">
      <Icon name="warning" size={14} />
      <span className="stale-text">{children}</span>
      <button type="button" className="button button-ghost" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}
