import { useRef } from "react";
import type { AppError, Changes, ChangedFile, Commit, CommitDetails, Person } from "../../protocol";
import type { PanelHost } from "../host/types";
import { useCommit } from "../state/commit";
import { describeTagStatus, type Label } from "../state/labels";
import CopyText from "./CopyText";
import FilePath from "./FilePath";
import Icon from "./Icon";
import type { Point } from "./floating";
import RefLabel, { kindOf } from "./RefLabel";
import { dateTime } from "./time";

type Props = {
  host: PanelHost;
  workspaceId: string;
  hash: string;
  /** The commit as the graph knows it. Missing while the graph is still being read up to it. */
  commit: Commit | undefined;
  labels: Label[];
  /** The remote that tags are compared with. */
  remote: string | null;
  onSelect(hash: string): void;
  onCreate(kind: "createBranch" | "createTag"): void;
  /** Null when HEAD is at this commit already and has no branch. */
  onCheckOut: (() => void) | null;
  /** Why nothing can be checked out now. */
  checkOutBlocked?: string;
  /** What the button of a label opens: a menu, or the place of a worktree. A detached HEAD has none. */
  popupOf(label: Label): "menu" | "dialog" | null;
  onPopup(kind: "menu" | "dialog", at: Point, label: Label): void;
  /** Whether to offer a push next to the label. */
  canPush(label: Label): boolean;
  onPush(label: Label): void;
  onClose(): void;
};

export default function CommitDetail(props: Props) {
  const {
    host,
    workspaceId,
    hash,
    commit,
    labels,
    remote,
    onSelect,
    onCreate,
    onCheckOut,
    checkOutBlocked,
    popupOf,
    onPopup,
    canPush,
    onPush,
    onClose,
  } = props;
  const { result, retry } = useCommit(host, workspaceId, hash);
  const section = useRef<HTMLElement>(null);
  const details = result?.ok ? result.value : null;
  const subject = details?.subject ?? commit?.subject;
  return (
    <section ref={section} className="detail" aria-label="Commit details" aria-busy={!result} tabIndex={-1}>
      <div className="detail-head">
        <h2>{subject || (details ? "No message" : `Commit ${hash.slice(0, 7)}`)}</h2>
        <button type="button" className="icon-button" aria-label="Close details" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div key={hash} className="detail-body">
        {details?.body && <p className="detail-message">{details.body}</p>}
        <div className="detail-actions">
          <button type="button" className="button button-outline" onClick={() => onCreate("createBranch")}>
            <Icon name="branch" size={14} />
            Branch…
          </button>
          <button type="button" className="button button-outline" onClick={() => onCreate("createTag")}>
            <Icon name="tag" size={14} />
            Tag…
          </button>
          {onCheckOut && (
            <button
              type="button"
              className="button button-outline"
              title={checkOutBlocked}
              aria-disabled={Boolean(checkOutBlocked)}
              onClick={() => !checkOutBlocked && onCheckOut()}
            >
              <Icon name="checkout" size={14} />
              Check out…
            </button>
          )}
        </div>
        {labels.length > 0 && (
          <ul className="detail-refs">
            {labels.map((label, index) => {
              const popup = popupOf(label);
              return (
                <li key={index}>
                  <RefLabel label={label.status ? { ...label, note: undefined } : label} />
                  <span className="ellipsis">{describeRef(label, remote)}</span>
                  {canPush(label) && (
                    <button
                      type="button"
                      className="button button-outline"
                      aria-label={`Push ${label.name}`}
                      onClick={() => onPush(label)}
                    >
                      <Icon name="upload" size={14} />
                      Push
                    </button>
                  )}
                  {popup && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`More actions for ${label.name}`}
                      aria-haspopup={popup}
                      onClick={({ currentTarget }) => {
                        const { right, bottom } = currentTarget.getBoundingClientRect();
                        onPopup(popup, { x: right, y: bottom }, label);
                      }}
                    >
                      <Icon name="more" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {details && (
          <Facts
            details={details}
            onSelect={(parent) => {
              onSelect(parent);
              // The link that has the focus goes away with the commit.
              section.current?.focus();
            }}
          />
        )}
        {details && <Files changes={details.changes} />}
        {!result && <p className="muted">Reading the commit…</p>}
        {result && !result.ok && <ReadError error={result.error} onRetry={retry} />}
      </div>
    </section>
  );
}

function describeRef(label: Label, remote: string | null): string {
  return label.status && remote !== null ? describeTagStatus(label.status, remote) : kindOf(label);
}

function Facts({ details, onSelect }: { details: CommitDetails; onSelect(hash: string): void }) {
  const { hash, parents, author, committer } = details;
  const isSamePerson = author.name === committer.name && author.email === committer.email;
  return (
    <dl className="detail-facts">
      <dt>Author</dt>
      <PersonAndDate person={author} />
      {(!isSamePerson || author.at !== committer.at) && (
        <>
          <dt>Committer</dt>
          <PersonAndDate person={committer} />
        </>
      )}
      <dt>Commit</dt>
      <dd>
        <CopyText text={hash} kind="hash" label="Copy full hash" />
      </dd>
      <dt>{parents.length > 1 ? "Parents" : "Parent"}</dt>
      <dd className="detail-parents">
        {parents.length === 0 && "None"}
        {parents.map((parent) => (
          <button
            key={parent}
            type="button"
            className="link-button mono"
            title={parent}
            onClick={() => onSelect(parent)}
          >
            {parent.slice(0, 7)}
          </button>
        ))}
      </dd>
    </dl>
  );
}

function PersonAndDate({ person: { name, email, at } }: { person: Person }) {
  return (
    <dd title={email}>
      {name} · {dateTime(at)}
    </dd>
  );
}

function Files({ changes }: { changes: Changes | null }) {
  if (!changes) return <p className="muted">This partial clone does not have the file list of this commit.</p>;
  const { files, fileCount, added, deleted } = changes;
  const isCounted = files.every(({ lines }) => lines !== "unknown");
  const count = fileCount.toLocaleString("en-US");
  return (
    <div className="detail-files">
      <h3>
        <span>{fileCount === 1 ? "1 file changed" : `${fileCount === 0 ? "No" : count} files changed`}</span>
        {isCounted && fileCount > 0 && <LineCounts added={added} deleted={deleted} />}
      </h3>
      {!isCounted && <p className="muted">This partial clone does not have the contents to count lines.</p>}
      <ul>
        {files.map((file) => (
          <File key={file.path} file={file} />
        ))}
      </ul>
      {files.length < fileCount && (
        <p className="muted">
          The first {files.length} of {count} files are shown.
        </p>
      )}
    </div>
  );
}

function File({ file: { path, oldPath, lines } }: { file: ChangedFile }) {
  return (
    <li>
      <FilePath path={path} before={oldPath === undefined ? "" : `${oldPath} → `} />
      {typeof lines === "object" && <LineCounts {...lines} />}
      {lines === "binary" && <span className="muted">binary</span>}
    </li>
  );
}

function LineCounts({ added, deleted }: { added: number; deleted: number }) {
  return (
    <span className="line-counts mono">
      +{added} −{deleted}
    </span>
  );
}

function ReadError({ error, onRetry }: { error: AppError; onRetry(): void }) {
  return (
    <div role="alert">
      <p className="detail-error">Could not read this commit. {error.message}</p>
      {error.detail && (
        <details className="git-output">
          <summary>Git output</summary>
          <pre>{error.detail}</pre>
        </details>
      )}
      <button type="button" className="button button-outline" onClick={onRetry}>
        <Icon name="refresh" size={14} />
        Try again
      </button>
    </div>
  );
}
