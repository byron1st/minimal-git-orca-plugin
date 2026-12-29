import type { Ref } from "react";
import type { RepoState, OperationSummary } from "../../protocol";
import { stripOf } from "../state/operation";
import Icon from "./Icon";

type Props = {
  operation: OperationSummary;
  state: RepoState;
  onResolve(): void;
  /** Of the Resolve button. */
  ref?: Ref<HTMLButtonElement>;
};

/** The in-progress operation, on every tab. */
export default function OperationStrip({ operation, state, onResolve, ref }: Props) {
  const canResolve = operation.kind !== "am" && operation.kind !== "bisect";
  const files =
    operation.kind === "am" || operation.kind === "bisect"
      ? "Finish it in a terminal"
      : operation.conflicts === 0
        ? "No files to resolve"
        : operation.conflicts === 1
          ? "1 file to resolve"
          : `${operation.conflicts} files to resolve`;
  return (
    <div role="status" className="stale operation-strip">
      <Icon name="warning" size={14} />
      <span className="stale-text">
        <strong>{stripOf(operation, state)}</strong>
        <span>{files}</span>
      </span>
      {canResolve && (
        <button ref={ref} type="button" className="button button-outline" onClick={() => onResolve()}>
          Resolve
        </button>
      )}
    </div>
  );
}
