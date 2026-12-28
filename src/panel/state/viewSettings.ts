import { useEffect, useState } from "react";
import type { PanelHost, ViewSettings } from "../host/types";

const DEFAULTS: ViewSettings = { showRemoteBranches: true, showTags: true };

/** The saved view settings, and a function that flips one of them and saves it. */
export function useViewSettings(host: PanelHost): [ViewSettings, (key: keyof ViewSettings) => void] {
  const [saved, setSaved] = useState(DEFAULTS);
  // Apart from the saved ones, because a click can be faster than their answer.
  const [changes, setChanges] = useState<Partial<ViewSettings>>({});

  useEffect(() => {
    host.readSettings().then(setSaved, (cause: unknown) => {
      console.error("[minimal-git] Could not read the settings", cause);
    });
  }, [host]);

  const current = { ...saved, ...changes };
  return [
    current,
    (key) => {
      const value = !current[key];
      setChanges({ ...changes, [key]: value });
      host.writeSetting(key, value).catch((cause: unknown) => {
        console.error("[minimal-git] Could not save the settings", cause);
      });
    },
  ];
}
