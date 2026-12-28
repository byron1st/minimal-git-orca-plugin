import { useEffect, useRef, useState } from "react";
import type { PanelHost, ViewSettings } from "../host/types";

const DEFAULTS: ViewSettings = { showRemoteBranches: true, showTags: true };

/**
 * The saved view settings, and a function that flips one of them and saves it. They follow a change that is made
 * elsewhere, such as on the settings screen of Orca.
 */
export function useViewSettings(host: PanelHost): [ViewSettings, (key: keyof ViewSettings) => void] {
  const [saved, setSaved] = useState(DEFAULTS);
  // Apart from the saved ones, because a click can be faster than their answer.
  const [changes, setChanges] = useState<Partial<ViewSettings>>({});
  const reads = useRef(0);
  const writes = useRef({ started: 0, running: 0 });

  useEffect(() => {
    /** `isNew`: the saved settings have changed, so they count more than an earlier click. */
    const read = (isNew: boolean) => {
      const turn = ++reads.current;
      const { started, running } = writes.current;
      host.readSettings().then(
        (settings) => {
          if (turn !== reads.current) return;
          setSaved(settings);
          if (isNew && running === 0 && started === writes.current.started) setChanges({});
        },
        (cause: unknown) => console.error("[minimal-git] Could not read the settings", cause),
      );
    };
    read(false);
    return host.onSettings(() => read(true));
  }, [host]);

  const current = { ...saved, ...changes };

  async function toggle(key: keyof ViewSettings): Promise<void> {
    const value = !current[key];
    setChanges({ ...changes, [key]: value });
    writes.current.started++;
    writes.current.running++;
    try {
      await host.writeSetting(key, value);
    } catch (cause) {
      console.error("[minimal-git] Could not save the settings", cause);
    }
    writes.current.running--;
  }
  return [current, (key) => void toggle(key)];
}
