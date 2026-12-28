import { useRef, useState } from "react";
import Icon from "./Icon";

/** A hash takes one line until it has to be selected by hand. A command always shows in full. */
const LOOKS = {
  hash: { box: "copy-hash", text: "mono ellipsis", button: "icon-button copy-button", iconSize: 12 },
  command: { box: "copy-command", text: "mono copy-whole", button: "icon-button", iconSize: 16 },
};

/** A text and its copy button. Where the clipboard is off limits, the text is left selected instead. */
export default function CopyText({ text, kind, label }: { text: string; kind: keyof typeof LOOKS; label: string }) {
  const element = useRef<HTMLSpanElement>(null);
  const [outcome, setOutcome] = useState<"copied" | "refused" | null>(null);
  const look = LOOKS[kind];

  async function copy(): Promise<void> {
    try {
      // Missing altogether in a page that is not served over HTTPS; that ends in `catch` too.
      await navigator.clipboard.writeText(text);
      setOutcome("copied");
    } catch (cause) {
      console.error(`[minimal-git] Could not copy the ${kind}`, cause);
      setOutcome("refused");
      if (element.current) window.getSelection()?.selectAllChildren(element.current);
    }
  }

  return (
    <>
      <span className={look.box}>
        <span ref={element} className={outcome === "refused" ? "mono copy-whole" : look.text}>
          {text}
        </span>
        <button type="button" className={look.button} aria-label={label} onClick={() => void copy()}>
          <Icon name={outcome === "copied" ? "check" : "copy"} size={look.iconSize} />
        </button>
      </span>
      <span className={outcome === "refused" ? "muted" : "visually-hidden"} aria-live="polite">
        {outcome === "refused" && `Orca does not allow copying here. The ${kind} is selected; press ⌘C.`}
        {outcome === "copied" && "Copied"}
      </span>
    </>
  );
}
