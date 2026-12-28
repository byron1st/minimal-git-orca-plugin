import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import Icon, { type IconName } from "./Icon";

export type MenuItem = {
  icon: IconName;
  text: string;
  /** A second line. */
  note?: string;
  danger?: boolean;
  /** A line goes above it. */
  separated?: boolean;
  onSelect(): void;
};

/** In the coordinates of the window. */
export type Point = { x: number; y: number };

type Props = { title: string; items: MenuItem[]; at: Point; onClose(): void };

/** The space that stays free between the menu and the edge of the window. */
const EDGE_PX = 8;

/** A context menu. Closes on Escape, Tab, a click outside, a scroll, and when the panel loses the focus. */
export default function Menu({ title, items, at, onClose }: Props) {
  const element = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = element.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    const below = at.y + height + EDGE_PX <= window.innerHeight;
    menu.style.left = `${Math.max(EDGE_PX, Math.min(at.x, window.innerWidth - width - EDGE_PX))}px`;
    menu.style.top = `${Math.max(EDGE_PX, below ? at.y : Math.min(at.y, window.innerHeight - EDGE_PX) - height)}px`;
  }, [at]);

  useLayoutEffect(() => {
    const opener = document.activeElement;
    itemsOf(element.current)[0]?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    // Not `popover="auto"`: on macOS the menu opens while the mouse button is down, and that closes when it goes up.
    const closeOutside = ({ target }: Event) => {
      if (!(target instanceof Node && element.current?.contains(target))) onClose();
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("scroll", closeOutside, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("scroll", closeOutside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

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
      <div className="popover-title ellipsis" title={title}>
        {title}
      </div>
      {items.map(({ icon, text, note, danger, separated, onSelect }) => (
        <button
          key={text}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={`menu-item${danger ? " menu-item-danger" : ""}${separated ? " menu-item-separated" : ""}`}
          onClick={() => {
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
