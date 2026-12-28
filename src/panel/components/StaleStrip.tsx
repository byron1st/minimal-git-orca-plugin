import type { Stale } from "../state/repository";
import Icon from "./Icon";
import { clock } from "./time";

/** Says that the graph below is the last one that could be read. */
export default function StaleStrip({ stale, host, onRetry }: { stale: Stale; host: string | null; onRetry(): void }) {
  const { code, message } = stale.error;
  const isSilent = host !== null && (code === "host_unreachable" || code === "timeout");
  return (
    <div role="status" className="stale">
      <Icon name="warning" size={14} />
      <span className="stale-text">
        Last checked {clock(stale.checkedAt)}. {isSilent ? `${host} is not answering.` : message}
      </span>
      <button type="button" className="button button-ghost" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}
