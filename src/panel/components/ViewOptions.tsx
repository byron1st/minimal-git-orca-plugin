import type { ViewSettings } from "../host/types";
import Icon from "./Icon";

type Props = { settings: ViewSettings; onToggle(key: keyof ViewSettings): void };

const OPTIONS: { key: keyof ViewSettings; text: string }[] = [
  { key: "showRemoteBranches", text: "Remote branches" },
  { key: "showTags", text: "Tags" },
];

/** The filter button and its popover. The browser closes it on Escape and on a click outside. */
export default function ViewOptions({ settings, onToggle }: Props) {
  return (
    <>
      <button type="button" className="icon-button" aria-label="Choose visible labels" popoverTarget="view-options">
        <Icon name="filter" />
      </button>
      <div id="view-options" className="popover" popover="auto" role="group" aria-labelledby="view-options-title">
        <div id="view-options-title" className="popover-title">
          Show labels for
        </div>
        {OPTIONS.map(({ key, text }) => (
          <label key={key} className="option">
            <input type="checkbox" checked={settings[key]} onChange={() => onToggle(key)} />
            {text}
          </label>
        ))}
      </div>
    </>
  );
}
