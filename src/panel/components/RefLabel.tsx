import type { MouseEvent } from "react";
import type { Label, LabelKind, TagStatus } from "../state/labels";
import Icon, { type IconName } from "./Icon";

const LOOKS: Record<LabelKind, { icon: IconName; title: string }> = {
  current: { icon: "check", title: "Checked out here" },
  branch: { icon: "branch", title: "Local branch" },
  worktree: { icon: "folder", title: "In another worktree" },
  missingWorktree: { icon: "folder", title: "Worktree folder is gone" },
  remote: { icon: "cloud", title: "Remote branch" },
  tag: { icon: "tag", title: "Tag" },
};

const TAG_TITLES: Record<TagStatus, string> = {
  same: "Tag, same on the remote",
  local: "Tag, only on this machine",
  differs: "Tag, different on the remote",
  unknown: "Tag, remote not read yet",
};

export const iconOf = (kind: LabelKind): IconName => LOOKS[kind].icon;

/** What the shape of a label says, in words. */
export function kindOf({ kind, status }: Label): string {
  return status ? TAG_TITLES[status] : LOOKS[kind].title;
}

type Props = { label: Label; onClick?(event: MouseEvent): void; onContextMenu?(event: MouseEvent): void };

export default function RefLabel({ label, onClick, onContextMenu }: Props) {
  const { kind, name, note, status } = label;
  const title = kindOf(label);
  return (
    <span className={`label label-${kind}`} title={`${title}: ${name}`} onClick={onClick} onContextMenu={onContextMenu}>
      <Icon name={iconOf(kind)} size={11} />
      <span className="visually-hidden">{title}: </span>
      <span className="ellipsis">{name}</span>
      {note && <span className={status === "differs" ? "label-note label-note-warning" : "label-note"}>{note}</span>}
    </span>
  );
}
