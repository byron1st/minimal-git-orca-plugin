import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { RemoteTags, RepoState } from "../../protocol";
import {
  branchSections,
  filterSections,
  offersPush,
  statusOf,
  tagSections,
  type RefListKind,
  type RefRow,
  type RefSection,
} from "../state/refs";
import { nameOf, refOf } from "../state/targets";
import { isMenuKey, type Point } from "./floating";
import Age from "./Age";
import { ROW_HEIGHT } from "./geometry";
import { useNow, useSize } from "./hooks";
import Icon from "./Icon";
import Marked from "./Marked";
import { Notice } from "./Notice";
import { iconOf } from "./RefLabel";

/** Rows drawn above and below the visible ones. */
const OVERSCAN_ROWS = 10;
/** The same as in panel.css. */
const HEADER_HEIGHT = 28;
const SECTION_GAP = 8;

type Props = {
  kind: RefListKind;
  state: RepoState;
  /** Those of the default remote, missing until they have been read. */
  remoteTags: RemoteTags | undefined;
  /** What is typed into the filter. */
  text: string;
  /** The sections that are closed, by their `remote`. */
  closed: ReadonlySet<string | null>;
  /** The full name of the branch or tag that a menu or a dialog is about. */
  marked: string | null;
  onFilter(text: string): void;
  onToggle(remote: string | null): void;
  /** Goes to the commit in the graph. */
  onShow(commit: string): void;
  onMenu(at: Point, row: RefRow): void;
  onPush(row: RefRow): void;
  /** null where no branch can be made. */
  onCreateBranch: (() => void) | null;
};

/** The branches of the repository and its remotes, or the tags. */
export default function RefList(props: Props) {
  const { kind, state, remoteTags, onCreateBranch } = props;
  const all = useMemo(
    () => (kind === "branches" ? branchSections(state) : tagSections(state, remoteTags)),
    [kind, state, remoteTags],
  );
  const missing = missingOf(kind, state);
  const create = onCreateBranch && (
    <button type="button" className="icon-button" aria-label="New branch" onClick={onCreateBranch}>
      <Icon name="plus" />
    </button>
  );
  if (missing.length === 0 && all.every(({ rows }) => rows.length === 0)) {
    return (
      <>
        {create && <div className="filter-bar filter-bar-empty">{create}</div>}
        <Notice
          icon={kind === "branches" ? "branch" : "tag"}
          title={`No ${kind} yet`}
          text="To create one, right-click a commit in the graph."
        />
      </>
    );
  }
  return <FilledList {...props} all={all} missing={missing} create={create} />;
}

type FilledProps = Props & { all: RefSection[]; missing: string[]; create: ReactNode };

/** Apart from the empty screen, because it measures the element that scrolls when it is mounted. */
function FilledList(props: FilledProps) {
  const { kind, state, text, closed, marked, onFilter, onToggle, onShow, onMenu, onPush, all, missing, create } = props;
  const scroller = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const { height } = useSize(scroller);
  const [scrollTop, setScrollTop] = useState(0);
  const now = useNow();
  const query = text.trim();
  const sections = useMemo(() => filterSections(all, query), [all, query]);

  /** The part of the list that had the focus last. */
  const focused = useRef<Element>(null);
  // After every render: a push takes its button away, and a delete or a new name takes the row.
  useEffect(() => {
    if (!focused.current || focused.current.isConnected || document.activeElement !== document.body) return;
    scroller.current?.focus({ preventScroll: true });
  });

  function filter(next: string): void {
    onFilter(next);
    setScrollTop(0);
    if (scroller.current) scroller.current.scrollTop = 0;
  }

  /** Draws the rows near the visible part. `top` is where the first one is. */
  function rowsOf({ rows }: RefSection, top: number) {
    const first = Math.floor((scrollTop - top) / ROW_HEIGHT) - OVERSCAN_ROWS;
    const last = Math.ceil((scrollTop + height - top) / ROW_HEIGHT) + OVERSCAN_ROWS;
    const start = Math.min(Math.max(0, first), rows.length);
    const end = Math.max(start, Math.min(last, rows.length));
    return (
      <ul className="refs-rows" style={{ height: rows.length * ROW_HEIGHT, paddingTop: start * ROW_HEIGHT }}>
        {rows.slice(start, end).map((row, index) => (
          <Row
            key={refOf(row.target)}
            row={row}
            state={state}
            query={query}
            now={now}
            isMarked={refOf(row.target) === marked}
            position={start + index + 1}
            total={rows.length}
            onShow={onShow}
            onMenu={onMenu}
            onPush={onPush}
          />
        ))}
      </ul>
    );
  }

  const isOpen = ({ remote }: RefSection) => !closed.has(remote);
  const heightOf = (section: RefSection) =>
    HEADER_HEIGHT + (isOpen(section) ? section.rows.length * ROW_HEIGHT : 0) + SECTION_GAP;
  return (
    <>
      <div className="filter-bar">
        <label className="search-field">
          <Icon name="search" size={14} />
          <input
            ref={input}
            aria-label={`Filter ${kind}`}
            placeholder={`Filter ${kind}`}
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(event) => filter(event.target.value)}
            onKeyDown={(event) => {
              // Escape also ends the composition of Korean and other text.
              if (event.key === "Escape" && !event.nativeEvent.isComposing) filter("");
            }}
          />
          {text !== "" && (
            <button
              type="button"
              className="icon-button"
              aria-label="Clear filter"
              onClick={() => {
                filter("");
                input.current?.focus();
              }}
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </label>
        {create}
      </div>
      <main
        ref={scroller}
        className="refs"
        aria-label={kind === "branches" ? "Branches" : "Tags"}
        tabIndex={-1}
        onFocus={({ target }) => {
          focused.current = target;
        }}
        onScroll={(event) => setScrollTop(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT) * ROW_HEIGHT)}
      >
        {sections.map((section, index) => {
          if (kind === "tags") return <div key="tags">{rowsOf(section, 0)}</div>;
          const { remote, rows } = section;
          const top = sections.slice(0, index).reduce((sum, each) => sum + heightOf(each), HEADER_HEIGHT);
          const name = remote ?? "Local";
          return (
            // A remote can have the name `Local`, but not an empty one.
            <section key={remote ?? ""} className="refs-section" aria-label={name}>
              <button
                type="button"
                className="refs-header"
                aria-expanded={isOpen(section)}
                onClick={() => onToggle(remote)}
              >
                <Icon name={isOpen(section) ? "chevronDown" : "chevronRight"} size={14} />
                <span className="ellipsis">{name}</span>
                <span className="refs-count">{rows.length.toLocaleString("en-US")}</span>
              </button>
              {isOpen(section) && rowsOf(section, top)}
            </section>
          );
        })}
        {query !== "" && sections.length === 0 && <p className="refs-none">No {kind} match this filter.</p>}
        {missing.map((what) => (
          <p key={what} className="refs-missing">
            Older {what} are not shown.
          </p>
        ))}
      </main>
    </>
  );
}

/** What the state leaves out because there is too much of it. */
function missingOf(kind: RefListKind, state: RepoState): string[] {
  if (kind === "tags") return state.tagsTruncated ? ["tags"] : [];
  return [
    ...(state.branchesTruncated ? ["local branches"] : []),
    ...(state.remoteBranchesTruncated ? ["remote branches"] : []),
  ];
}

type RowProps = Pick<Props, "state" | "onShow" | "onMenu" | "onPush"> & {
  row: RefRow;
  query: string;
  now: number;
  isMarked: boolean;
  position: number;
  total: number;
};

function Row({ row, state, query, now, isMarked, position, total, onShow, onMenu, onPush }: RowProps) {
  const { kind, name, commit, at } = row;
  const fullName = nameOf(row.target);
  const status = statusOf(row, state);
  const noteId = useId();

  function onKeyDown(event: KeyboardEvent): void {
    if (!isMenuKey(event)) return;
    event.preventDefault();
    const { left, bottom } = event.currentTarget.getBoundingClientRect();
    onMenu({ x: left + 12, y: bottom }, row);
  }

  const content = (
    <>
      <Icon name={iconOf(kind)} size={14} />
      <span className="ref-text">
        <span className="ref-name ellipsis" title={fullName}>
          <Marked text={name} query={query} />
        </span>
        <span id={noteId} className="ref-note ellipsis">
          {status && <span className={status.differs ? "ref-differs" : undefined}>{status.text}</span>}
          {status && at !== null && " · "}
          {at !== null && <Age at={at} now={now} />}
        </span>
      </span>
    </>
  );
  return (
    <li
      className={`ref ref-${kind}${isMarked ? " ref-marked" : ""}`}
      aria-posinset={position}
      aria-setsize={total}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ x: event.clientX, y: event.clientY }, row);
      }}
      onKeyDown={onKeyDown}
    >
      {commit === null ? (
        <span className="ref-content">{content}</span>
      ) : (
        <button
          type="button"
          className="ref-content"
          aria-label={`Show ${fullName} in the graph`}
          aria-describedby={noteId}
          aria-keyshortcuts="Shift+F10"
          onClick={() => onShow(commit)}
        >
          {content}
        </button>
      )}
      {offersPush(row, state) && (
        <button
          type="button"
          className="button button-outline"
          aria-label={`Push ${fullName}`}
          onClick={() => onPush(row)}
        >
          <Icon name="upload" size={14} />
          <span>Push</span>
        </button>
      )}
      <button
        type="button"
        className="icon-button"
        aria-label={`More actions for ${fullName}`}
        aria-haspopup="menu"
        onClick={({ currentTarget }) => {
          const { right, bottom } = currentTarget.getBoundingClientRect();
          onMenu({ x: right, y: bottom }, row);
        }}
      >
        <Icon name="more" />
      </button>
    </li>
  );
}
