import { useId } from "react";
import type { Worktree } from "../../protocol";
import { useFloating, type Point } from "./floating";
import Icon from "./Icon";

type Props = { name: string; worktree: Worktree; at: Point; onOpen(): void; onClose(): void };

/** Where another worktree is, and the way there unless its folder is gone. */
export default function WorktreePopover({ name, worktree: { path, prunable, branch }, at, onOpen, onClose }: Props) {
  const element = useFloating(at, onClose);
  const id = useId();
  const place = branch === null ? `${name} is another worktree` : `${name} is open in another worktree`;
  const title = prunable ? `The worktree folder of ${name} is gone` : place;
  return (
    <div
      ref={element}
      className="menu worktree"
      role="dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-path`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" && event.key !== "Tab") return;
        event.preventDefault();
        onClose();
      }}
    >
      <div id={`${id}-title`} className="worktree-title">
        {title}
      </div>
      <div id={`${id}-path`} className="worktree-path mono">
        {path}
      </div>
      {prunable ? (
        <button type="button" className="button button-outline" onClick={onClose}>
          Close
        </button>
      ) : (
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            onClose();
            onOpen();
          }}
        >
          <Icon name="folder" size={14} />
          Open workspace
        </button>
      )}
    </div>
  );
}
