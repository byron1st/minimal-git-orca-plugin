import type { KeyboardEvent } from "react";
import { useFloating, type Point } from "./floating";
import Icon, { type IconName } from "./Icon";

export type MenuItem = {
  icon: IconName;
  text: string;
  /** A second line. */
  note?: string;
  danger?: boolean;
  /** A line goes above it. */
  separated?: boolean;
  /** It stays in the menu, and `note` says why it cannot be chosen. */
  disabled?: boolean;
  onSelect(): void;
};

type Props = {
  title: string;
  /** Whether the menu shows its title, too. */
  showTitle?: boolean;
  items: MenuItem[];
  at: Point;
  onClose(): void;
};

/** A context menu. Closes on Escape, Tab, a click outside, a scroll, and when the panel loses the focus. */
export default function Menu({ title, showTitle = true, items, at, onClose }: Props) {
  const element = useFloating(at, onClose);

  function onKeyDown(event: KeyboardEvent): void {
    const buttons = itemsOf(element.current);
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next: Record<string, number> = {
      ArrowDown: (index + 1) % buttons.length,
      ArrowUp: (index - 1 + buttons.length) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    };
    if (event.key === "Escape" || event.key === "Tab") onClose();
    else if (event.key in next) buttons[next[event.key]].focus();
    else return;
    event.preventDefault();
  }

  return (
    <div
      ref={element}
      className="menu"
      role="menu"
      aria-label={`Actions for ${title}`}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {showTitle && (
        <div className="popover-title ellipsis" title={title}>
          {title}
        </div>
      )}
      {items.map(({ icon, text, note, danger, separated, disabled, onSelect }) => (
        <button
          key={text}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={`menu-item${danger ? " menu-item-danger" : ""}${separated ? " menu-item-separated" : ""}`}
          aria-disabled={disabled}
          onClick={() => {
            if (disabled) return;
            onClose();
            onSelect();
          }}
        >
          <Icon name={icon} />
          <span>
            {text}
            {note && <span className="menu-item-note">{note}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

function itemsOf(menu: HTMLElement | null): HTMLElement[] {
  return [...(menu?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
}
