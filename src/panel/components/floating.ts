import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";

/** In the coordinates of the window. */
export type Point = { x: number; y: number };

/** The keys that open the menu of a row. */
export const isMenuKey = ({ key, shiftKey }: KeyboardEvent) => key === "ContextMenu" || (key === "F10" && shiftKey);

/** The space that stays free between the element and the edge of the window. */
const EDGE_PX = 8;

/**
 * Puts an element next to `at`, and moves the focus to its first button and back. Closes on a click outside, a scroll,
 * and when the panel loses the focus.
 */
export function useFloating(at: Point, onClose: () => void): RefObject<HTMLDivElement | null> {
  const element = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const floating = element.current;
    if (!floating) return;
    const { width, height } = floating.getBoundingClientRect();
    const below = at.y + height + EDGE_PX <= window.innerHeight;
    floating.style.left = `${Math.max(EDGE_PX, Math.min(at.x, window.innerWidth - width - EDGE_PX))}px`;
    floating.style.top = `${Math.max(EDGE_PX, below ? at.y : Math.min(at.y, window.innerHeight - EDGE_PX) - height)}px`;
  }, [at]);

  useLayoutEffect(() => {
    const opener = document.activeElement;
    element.current?.querySelector("button")?.focus({ preventScroll: true });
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

  return element;
}
