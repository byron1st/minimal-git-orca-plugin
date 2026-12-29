import type { ReactNode } from "react";
import { MIN_GIT, type AppError } from "../../protocol";
import CopyText from "./CopyText";
import Icon, { type IconName } from "./Icon";

/** The screen instead of a graph: an icon, what happened, and what to do. */
export function Notice({
  icon,
  title,
  text,
  children,
}: {
  icon: IconName;
  title: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <main className="notice">
      <Icon name={icon} size={22} />
      <h2>{title}</h2>
      <p>{text}</p>
      {children}
    </main>
  );
}

/**
 * When Orca names no workspace: none is focused, or it cannot look the focused one up yet, as while it connects to a
 * paired server. Nothing is known about a repository then, so this must not say that there is none.
 */
export function NoWorkspace() {
  return (
    <Notice
      icon="folder"
      title="No workspace to show"
      text="Open a workspace that holds a Git repository and its graph appears here. If one on another machine is open, wait until Orca is connected to it, then switch to it again."
    />
  );
}

/** For a folder without Git (`not_a_repo`). */
export function NoRepository() {
  return (
    <Notice
      icon="folder"
      title="This workspace is not a Git repository"
      text="Open a workspace that holds one and its graph appears here."
    />
  );
}

export function Failure({ error, host, onRetry }: { error: AppError; host: string | null; onRetry(): void }) {
  const { icon = "warning", title, text, detail } = describe(error, host);
  return (
    <Notice icon={icon} title={title} text={text}>
      {error.command && (
        <div>
          <CopyText text={error.command} kind="command" label="Copy command" />
        </div>
      )}
      {detail && (
        <details className="git-output">
          <summary>Details</summary>
          <pre>{detail}</pre>
        </details>
      )}
      <div>
        <button type="button" className="button button-primary" onClick={onRetry}>
          <Icon name="refresh" size={14} />
          Try again
        </button>
      </div>
    </Notice>
  );
}

type Description = { icon?: IconName; title: string; text: string; detail?: string };

function describe({ code, message, detail, command, gitVersion }: AppError, host: string | null): Description {
  if (code === "host_unreachable") {
    const text = command ? `${message} Check that this command works in a terminal:` : message;
    return { icon: "host", title: `Could not reach ${host ?? "the host"}`, text, detail };
  }
  if (code !== "git_missing") return { title: "Could not open this repository", text: message, detail };
  const title = `Git ${MIN_GIT.major}.${MIN_GIT.minor} or later is needed on ${host ?? "this machine"}`;
  if (gitVersion) return { title, text: `It has Git ${gitVersion}. Update Git there, then try again.` };
  // The shell of an SSH command often has a shorter PATH than a terminal, on macOS without the folder of Homebrew.
  const where = host === null ? "" : ", or add its folder to the PATH that SSH commands get";
  return { title, text: `Git is missing or does not run. Install it there${where}, then try again.`, detail };
}
