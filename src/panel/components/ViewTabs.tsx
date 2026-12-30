import { capitalize } from "../text";

const VIEWS = ["graph", "branches", "tags", "stashes"] as const;
export type ViewName = (typeof VIEWS)[number];

export default function ViewTabs({ current, onSelect }: { current: ViewName; onSelect(view: ViewName): void }) {
  return (
    <nav className="tabs" aria-label="Views">
      {VIEWS.map((view) => (
        <button
          key={view}
          type="button"
          aria-current={view === current ? "page" : undefined}
          onClick={() => onSelect(view)}
        >
          {capitalize(view)}
        </button>
      ))}
    </nav>
  );
}
