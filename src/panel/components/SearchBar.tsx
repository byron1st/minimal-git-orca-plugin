import { MAX_QUERY_LENGTH } from "../../protocol";
import type { SearchResult } from "../state/search";
import Icon from "./Icon";

type Props = {
  text: string;
  /** null while nothing is typed or the first answer is on its way. */
  result: SearchResult | null;
  /** The current match in `result.matches`. */
  index: number;
  onChange(text: string): void;
  /** Goes to the next match, or to the previous one. */
  onStep(by: 1 | -1): void;
  onClose(): void;
};

export default function SearchBar({ text, result, index, onChange, onStep, onClose }: Props) {
  const hasMatches = result !== null && result.matches.length > 0;
  return (
    <div role="search" className="search-bar">
      <label className="search-field">
        <Icon name="search" size={14} />
        <input
          aria-label="Find commits"
          placeholder="Message, hash, branch or tag"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_QUERY_LENGTH}
          value={text}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            // Enter also ends the composition of Korean and other text.
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") onStep(event.shiftKey ? -1 : 1);
            if (event.key === "Escape") onClose();
          }}
        />
        <span className="search-count" aria-live="polite">
          {describe(result, index)}
        </span>
      </label>
      <button
        type="button"
        className="icon-button"
        aria-label="Previous match"
        disabled={!hasMatches}
        onClick={() => onStep(-1)}
      >
        <Icon name="chevronUp" />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Next match"
        disabled={!hasMatches}
        onClick={() => onStep(1)}
      >
        <Icon name="chevronDown" />
      </button>
      <button type="button" className="icon-button" aria-label="Close search" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function describe(result: SearchResult | null, index: number): string {
  if (!result) return "";
  if (result.matches.length > 0) return `${format(index + 1)} of ${format(result.matches.length)}`;
  return result.done ? "No matches" : "";
}

const format = (count: number) => count.toLocaleString("en-US");

/** Below the graph while older commits are searched, or when that failed. */
export function SearchProgress({ result, onRetry }: { result: SearchResult; onRetry(): void }) {
  const { scanned, total, error } = result;
  if (error) {
    return (
      <footer className="search-progress search-progress-failed">
        <Icon name="warning" size={12} />
        <span className="ellipsis" title={error.message}>
          The search stopped. {error.message}
        </span>
        <button type="button" className="link-button" onClick={onRetry}>
          Try again
        </button>
      </footer>
    );
  }
  return (
    <footer className="search-progress">
      <Icon name="refresh" size={12} />
      <span className="ellipsis">
        Searching older commits. {format(scanned)}
        {total !== null && ` of ${format(total)}`} checked.
      </span>
    </footer>
  );
}
