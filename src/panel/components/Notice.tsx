import type { ReactNode } from "react";
import { MIN_GIT, type AppError } from "../../protocol";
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

/** For a folder without Git, and when no workspace is focused. */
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
  const { title, text, detail } = describe(error, host ?? "this machine");
  return (
    <Notice icon="warning" title={title} text={text}>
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

function describe({ code, message, detail }: AppError, machine: string) {
  if (code !== "git_missing") return { title: "Could not open this repository", text: message, detail };
  const title = `Git ${MIN_GIT.major}.${MIN_GIT.minor} or later is needed on ${machine}`;
  const found = /^git version (\S+)/.exec(detail ?? "")?.[1];
  return found
    ? { title, text: `It has Git ${found}. Update Git there, then try again.` }
    : { title, text: "Git is missing or does not run. Install it there, then try again.", detail };
}
