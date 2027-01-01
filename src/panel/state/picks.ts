import {
  canMove,
  CHANGE_SECTIONS,
  type ChangedEntry,
  type ChangeList,
  type ChangePick,
  type ChangeSection,
  type ChangesRead,
} from "../../protocol";

/** The files that are checked: some of a section by their path, or a whole section with those that are not listed. */
export type Picks = Record<ChangeSection, ReadonlySet<string> | "all">;

export const NO_PICKS: Picks = { staged: new Set(), unstaged: new Set(), untracked: new Set() };

const isCut = ({ files, count }: ChangeList) => files.length < count;
const movablePaths = ({ files }: ChangeList) => files.filter(canMove).map(({ path }) => path);

export const isPicked = (picks: Picks, section: ChangeSection, entry: ChangedEntry) =>
  canMove(entry) && (picks[section] === "all" || picks[section].has(entry.path));

export function pickedCount(picks: Picks, { sections }: ChangesRead, section: ChangeSection): number {
  const picked = picks[section];
  return picked === "all" ? sections[section].movable : picked.size;
}

/** Checks a file, or takes the check away. With a whole section, the others in the list stay checked. */
export function toggleFile(picks: Picks, { sections }: ChangesRead, section: ChangeSection, path: string): Picks {
  const picked = picks[section];
  const next = new Set(picked === "all" ? movablePaths(sections[section]) : picked);
  if (!next.delete(path)) next.add(path);
  return { ...picks, [section]: next };
}

/** Checks all files of a section, or none if that is so already. */
export function toggleSection(picks: Picks, read: ChangesRead, section: ChangeSection): Picks {
  const list = read.sections[section];
  if (pickedCount(picks, read, section) === list.movable) return { ...picks, [section]: new Set() };
  return { ...picks, [section]: isCut(list) ? "all" : new Set(movablePaths(list)) };
}

/** Keeps the checks of the files that are still there. */
export function keepPicks(picks: Picks, { sections }: ChangesRead): Picks {
  const keep = (section: ChangeSection) => {
    const [picked, list] = [picks[section], sections[section]];
    if (picked === "all") return isCut(list) ? "all" : new Set(movablePaths(list));
    return new Set(movablePaths(list).filter((path) => picked.has(path)));
  };
  return { staged: keep("staged"), unstaged: keep("unstaged"), untracked: keep("untracked") };
}

/** Takes the checks away from the files of `moved`. A whole section stays checked unless it was moved as a whole. */
export function dropPicks(picks: Picks, { files, all }: ChangePick): Picks {
  const drop = (section: ChangeSection) => {
    const picked = picks[section];
    if (all.includes(section)) return new Set<string>();
    if (picked === "all") return picked;
    const moved = new Set(files.flatMap((file) => (file.section === section ? [file.path] : [])));
    return new Set([...picked].filter((path) => !moved.has(path)));
  };
  return { staged: drop("staged"), unstaged: drop("unstaged"), untracked: drop("untracked") };
}

/** Those of the picks that are in `sections`, as a request names them. */
export function pickFrom(picks: Picks, sections: readonly ChangeSection[]): ChangePick {
  const wanted = CHANGE_SECTIONS.filter((section) => sections.includes(section));
  return {
    all: wanted.filter((section) => picks[section] === "all"),
    files: wanted.flatMap((section) => {
      const picked = picks[section];
      return picked === "all" ? [] : [...picked].map((path) => ({ section, path }));
    }),
  };
}
