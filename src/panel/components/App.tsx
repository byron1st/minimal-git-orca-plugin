import { useEffect, useState } from "react";
import type { PanelHost } from "../host/types";

type Connection = "connecting" | "connected" | "failed";

const MESSAGES: Record<Connection, string> = {
  connecting: "Connecting to the plugin worker…",
  connected: "The plugin worker is connected.",
  failed: "The plugin worker did not answer. See the plugin logs for the cause.",
};

/** Placeholder screen: shows that the panel and the worker can talk to each other. */
export default function App({ host }: { host: PanelHost }) {
  const [connection, setConnection] = useState<Connection>("connecting");

  useEffect(() => {
    let active = true;
    host.ping().then(
      () => active && setConnection("connected"),
      (cause: unknown) => {
        console.error("[minimal-git] The worker did not answer app.ping", cause);
        if (active) setConnection("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [host]);

  return (
    <main className="placeholder">
      <h1>MinimalGit</h1>
      <p>In development. The commit graph is not available yet.</p>
      <p role={connection === "failed" ? "alert" : "status"}>{MESSAGES[connection]}</p>
    </main>
  );
}
