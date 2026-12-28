import type { Label, LabelKind } from "../state/labels";
import Icon, { type IconName } from "./Icon";

const LOOKS: Record<LabelKind, { icon: IconName; title: string }> = {
  current: { icon: "check", title: "Checked out here" },
  branch: { icon: "branch", title: "Local branch" },
  worktree: { icon: "folder", title: "In another worktree" },
  missingWorktree: { icon: "folder", title: "Worktree folder is gone" },
  remote: { icon: "cloud", title: "Remote branch" },
  tag: { icon: "tag", title: "Tag" },
};

export default function RefLabel({ label: { kind, name, note } }: { label: Label }) {
  const { icon, title } = LOOKS[kind];
  return (
    <span className={`label label-${kind}`} title={`${title}: ${name}`}>
      <Icon name={icon} size={11} />
      <span className="ellipsis">{name}</span>
      {note && <span className="label-note">{note}</span>}
    </span>
  );
}
