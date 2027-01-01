import { isAbsolute } from "node:path/posix";
import type { OrcaWorkerApi, PanelRequestContext } from "orca/worker";
import {
  MAX_PAGE_COMMITS,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_COMMITS,
  SETTING_KEYS,
  textProblem,
  urlProblem,
  type ChangePick,
  type ChangeSection,
  type ConflictSide,
  type DeleteInput,
  type Link,
  type LostInput,
  type PushInput,
  type RefAt,
  type RemoteBranch,
  type Result,
  type SearchInput,
  type SeenRemote,
  type Setting,
  type SettingKey,
  type HistoryInput,
  type StashPlace,
  type StashSeen,
  type SwitchTarget,
  type UpdateInput,
  type WorkspaceInput,
} from "../protocol";
import { AppFailure, hostError, maskCredentials } from "./errors";
import { field } from "./field";
import { createBranch, readLostCommits, renameBranch } from "./git/branch";
import { requestDeadline } from "./git/change";
import { readChangeList, stageFiles, unstageFiles } from "./git/changes";
import { readCommit } from "./git/commit";
import { commitStaged } from "./git/commitStaged";
import { resolveConflict } from "./git/conflicts";
import { followBranch, isAllowed, readSettings, writeSetting } from "./git/config";
import { deleteRef } from "./git/deleteRef";
import { discardFiles, reviewDiscard } from "./git/discard";
import { abortOperation, continueOperation, reviewHistory, runHistoryAction, skipOperation } from "./git/history";
import { readOperationDetails } from "./git/operation";
import { forcePush, pushRef, reviewForcePush } from "./git/push";
import { fullName, requireValidName } from "./git/refName";
import { fetchRemote, readRemoteRefs, readRemoteTags, requireRemote } from "./git/remote";
import { addRemote, editRemote, removeRemote } from "./git/remoteConfig";
import { applyStash, branchFromStash, dropStash, listStashes, saveStash } from "./git/stash";
import { readFingerprint, readGraphPage, readState, searchGraph } from "./git/state";
import { switchTo } from "./git/switch";
import { createTag } from "./git/tag";
import { updateBranch } from "./git/update";
import { createWorkspaces, describeWorkspace, type Workspace } from "./workspaces";

/** Git reads `--skip` as a 32-bit number. */
const MAX_SKIP = 2 ** 31 - 1;

/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
export default function activate(orca: OrcaWorkerApi): void {
  const workspaces = createWorkspaces(orca);

  /** Turns an expected failure of `run` into a `Result`, and logs every failure. */
  async function settle<T>(name: string, signal: AbortSignal, run: () => Promise<T>): Promise<Result<T>> {
    try {
      return { ok: true, value: await run() };
    } catch (cause) {
      if (cause instanceof AppFailure) {
        const { code, detail = "" } = cause.error;
        orca.log(`${name}: ${code}: ${cause.message}${detail && `\n${detail}`}`);
        return { ok: false, error: cause.error };
      }
      if (!signal.aborted) orca.log(`${name}: ${maskCredentials(String(cause))}`);
      throw cause;
    }
  }

  /** Logs how a change ended whose request was answered before that. */
  async function logLate(name: string, signal: AbortSignal, change: Promise<unknown>): Promise<void> {
    // `settle` logs a failure itself.
    const result = await settle(`${name}, late`, signal, () => change).catch(() => null);
    if (result?.ok) orca.log(`${name}, late: ${maskCredentials(JSON.stringify(result.value))}`);
  }

  /** Checks the input, finds the workspace, and answers with what `run` makes of them. */
  function answer<I extends WorkspaceInput, T>(
    name: string,
    parse: (input: unknown) => I,
    run: (workspace: Workspace, input: I, signal: AbortSignal) => T | Promise<T>,
    find = workspaces.find,
  ) {
    return async (rawInput: unknown, { signal }: PanelRequestContext): Promise<Result<T>> => {
      const input = parse(rawInput);
      const result = await settle(name, signal, async () => run(await find(input.workspaceId, signal), input, signal));
      if (!result.ok) workspaces.forget(input.workspaceId);
      const warning = result.ok ? field(result.value, "warning") : undefined;
      if (warning !== undefined) orca.log(`${name}, warning: ${maskCredentials(JSON.stringify(warning))}`);
      return result;
    };
  }

  orca.panels.handle("workspace.focused", (_input, { signal }) =>
    settle("workspace.focused", signal, async () => {
      const context = await orca.host.call("workspace.readContext");
      // The panel asks only while one is focused. Orca also answers null when it failed to look.
      if (!context?.workspaceId) {
        const message = "Orca did not say which workspace is focused.";
        throw new AppFailure({ code: "git_failed", message }, context ? "The workspace has no id" : "No workspace");
      }
      return { id: context.workspaceId, name: context.displayName };
    }),
  );
  orca.panels.handle("repo.open", answer("repo.open", parseWorkspace, describeWorkspace, workspaces.open));
  orca.panels.handle(
    "repo.state",
    answer("repo.state", parseWorkspace, ({ repo }, _input, signal) => readState(repo, signal)),
  );
  orca.panels.handle(
    "repo.check",
    answer("repo.check", parseCheck, async ({ repo }, { fingerprint }, signal) => ({
      changed: (await readFingerprint(repo, signal)) !== fingerprint,
    })),
  );
  orca.panels.handle(
    "graph.page",
    answer(
      "graph.page",
      (input) => parsePage(input),
      ({ repo }, input, signal) => readGraphPage(repo, input, signal),
    ),
  );
  orca.panels.handle(
    "graph.search",
    answer("graph.search", parseSearch, ({ repo }, input, signal) => searchGraph(repo, input, signal)),
  );
  orca.panels.handle(
    "commit.details",
    answer("commit.details", parseCommit, ({ repo }, { hash }, signal) => readCommit(repo, hash, signal)),
  );
  orca.panels.handle(
    "remote.fetch",
    answer("remote.fetch", parseRemote, async ({ repo }, { remote, deadline }, signal) => {
      await fetchRemote(repo, remote, deadline, signal);
      const readTags = () => readRemoteTags(repo, remote, deadline, signal);
      return { remoteTags: await settle("remote.fetch, tags", signal, readTags) };
    }),
  );
  orca.panels.handle(
    "remote.tag",
    answer("remote.tag", parseRemoteTag, async ({ repo }, { remote, name, deadline }, signal) => {
      await requireValidName(repo, "tag", name, signal);
      await requireRemote(repo, remote, signal);
      const [found] = await readRemoteRefs(repo, remote, [fullName("tag", name)], { deadline, signal });
      return { objectId: found?.objectId ?? null };
    }),
  );
  orca.panels.handle(
    "branch.create",
    answer("branch.create", parseNewRef, async ({ repo }, { deadline, ...branch }, signal) => {
      await createBranch(repo, branch, { deadline, signal });
      return null;
    }),
  );
  orca.panels.handle(
    "branch.rename",
    answer("branch.rename", parseRename, ({ repo }, { deadline, ...names }, signal) =>
      renameBranch(repo, names, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "branch.update",
    answer("branch.update", parseUpdate, ({ repo }, { deadline, ...branch }, signal) =>
      updateBranch(repo, branch, {
        deadline,
        signal,
        onLate: (change) => void logLate("branch.update", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "head.switch",
    answer("head.switch", parseSwitch, ({ repo }, { deadline, target }, signal) =>
      switchTo(repo, target, {
        deadline,
        signal,
        onLate: (change) => void logLate("head.switch", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "worktree.open",
    answer("worktree.open", parseFolder, (workspace, { path }, signal) =>
      workspaces.openWorktree(workspace, path, signal),
    ),
  );
  orca.panels.handle(
    "branch.lost",
    answer("branch.lost", parseLost, ({ repo }, input, signal) => readLostCommits(repo, input, signal)),
  );
  orca.panels.handle(
    "tag.create",
    answer("tag.create", parseNewTag, async ({ repo }, { deadline, ...tag }, signal) => {
      return { objectId: await createTag(repo, tag, { deadline, signal }) };
    }),
  );
  orca.panels.handle(
    "ref.push",
    answer("ref.push", parseRefPush, ({ repo }, { deadline, ...ref }, signal) =>
      pushRef(repo, ref, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "branch.reviewForcePush",
    answer("branch.reviewForcePush", parsePush, ({ repo }, { deadline, ...branch }, signal) =>
      reviewForcePush(repo, branch, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "branch.forcePush",
    answer("branch.forcePush", parseForcePush, ({ repo }, { deadline, ...branch }, signal) =>
      forcePush(repo, branch, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "ref.delete",
    answer("ref.delete", parseDelete, ({ repo }, { deadline, ...refs }, signal) =>
      deleteRef(repo, refs, { deadline, signal }, (run) => settle("ref.delete, local", signal, run)),
    ),
  );
  orca.panels.handle(
    "settings.read",
    answer("settings.read", parseWorkspace, ({ repo }, _input, signal) => readSettings(repo, signal)),
  );
  orca.panels.handle(
    "settings.write",
    answer("settings.write", parseSetting, ({ repo }, { deadline, ...setting }, signal) =>
      writeSetting(repo, setting, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "remote.add",
    answer("remote.add", parseNewRemote, ({ repo }, { deadline, ...remote }, signal) =>
      addRemote(repo, remote, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "remote.edit",
    answer("remote.edit", parseRemoteEdit, ({ repo }, { deadline, ...edit }, signal) =>
      editRemote(repo, edit, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "remote.remove",
    answer("remote.remove", parseSeenRemote, ({ repo }, { deadline, seen }, signal) =>
      removeRemote(repo, seen, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "branch.follow",
    answer("branch.follow", parseFollow, ({ repo }, { deadline, ...branch }, signal) =>
      followBranch(repo, branch, { deadline, signal }),
    ),
  );
  orca.panels.handle(
    "config.open",
    answer("config.open", parseWorkspace, (workspace, { workspaceId }, signal) =>
      workspaces.openConfig(workspace, workspaceId, signal),
    ),
  );
  orca.panels.handle(
    "history.review",
    answer("history.review", parseHistory, ({ repo }, input, signal) => reviewHistory(repo, input, signal)),
  );
  for (const action of ["merge", "rebase", "pick", "revert"] as const) {
    orca.panels.handle(
      `history.${action}`,
      answer(`history.${action}`, parseHistory, ({ repo }, { deadline, ...input }, signal) =>
        runHistoryAction(
          repo,
          { ...input, action },
          { deadline, signal, onLate: (change) => void logLate(`history.${action}`, signal, change) },
        ),
      ),
    );
  }
  orca.panels.handle(
    "operation.read",
    answer("operation.read", parseWorkspace, ({ repo }, _input, signal) => readOperationDetails(repo, signal)),
  );
  orca.panels.handle(
    "operation.continue",
    answer("operation.continue", parseContinue, ({ repo }, { deadline, token, restage, confirmMarkers }, signal) =>
      continueOperation(
        repo,
        { token, restage, confirmMarkers },
        {
          deadline,
          signal,
          onLate: (change) => void logLate("operation.continue", signal, change),
        },
      ),
    ),
  );
  orca.panels.handle(
    "operation.skip",
    answer("operation.skip", parseToken, ({ repo }, { deadline, token }, signal) =>
      skipOperation(repo, token, {
        deadline,
        signal,
        onLate: (change) => void logLate("operation.skip", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "operation.abort",
    answer("operation.abort", parseToken, ({ repo }, { deadline, token }, signal) =>
      abortOperation(repo, token, {
        deadline,
        signal,
        onLate: (change) => void logLate("operation.abort", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "conflict.resolve",
    answer("conflict.resolve", parseResolve, ({ repo }, { deadline, token, path, side }, signal) =>
      resolveConflict(
        repo,
        { token, path, side },
        {
          deadline,
          signal,
          onLate: (change) => void logLate("conflict.resolve", signal, change),
        },
      ),
    ),
  );
  orca.panels.handle(
    "file.open",
    answer("file.open", parseFile, (workspace, { workspaceId, path }, signal) =>
      workspaces.openFile(workspace, workspaceId, path, signal),
    ),
  );
  orca.panels.handle(
    "changes.read",
    answer("changes.read", parseWorkspace, ({ repo }, _input, signal) => readChangeList(repo, signal)),
  );
  for (const [action, run, sections] of [
    ["stage", stageFiles, ["unstaged", "untracked"]],
    ["unstage", unstageFiles, ["staged"]],
  ] as const) {
    const name = `changes.${action}` as const;
    const parse = (input: unknown) => ({ ...parseTimed(input), pick: parsePick(input, sections) });
    orca.panels.handle(
      name,
      answer(name, parse, ({ repo }, { deadline, pick }, signal) =>
        run(repo, pick, { deadline, signal, onLate: (change) => void logLate(name, signal, change) }),
      ),
    );
  }
  orca.panels.handle(
    "changes.review",
    answer("changes.review", parseDiscard, ({ repo }, { pick }, signal) => reviewDiscard(repo, pick, signal)),
  );
  orca.panels.handle(
    "changes.discard",
    answer(
      "changes.discard",
      (input) => ({ ...parseDiscard(input), ...parseToken(input) }),
      ({ repo }, { deadline, pick, token }, signal) =>
        discardFiles(repo, pick, token, {
          deadline,
          signal,
          onLate: (change) => void logLate("changes.discard", signal, change),
        }),
    ),
  );
  orca.panels.handle(
    "changes.commit",
    answer("changes.commit", parseMessage, ({ repo }, { deadline, token, branch, message }, signal) =>
      commitStaged(
        repo,
        { token, branch, message },
        { deadline, signal, onLate: (change) => void logLate("changes.commit", signal, change) },
      ),
    ),
  );
  orca.panels.handle(
    "stash.list",
    answer("stash.list", parseWorkspace, ({ repo }, _input, signal) => listStashes(repo, signal)),
  );
  orca.panels.handle(
    "stash.save",
    answer("stash.save", parseStashSave, ({ repo }, { deadline, message, includeUntracked }, signal) =>
      saveStash(
        repo,
        { message, includeUntracked },
        {
          deadline,
          signal,
          onLate: (change) => void logLate("stash.save", signal, change),
        },
      ),
    ),
  );
  orca.panels.handle(
    "stash.apply",
    answer("stash.apply", parseStashApply, ({ repo }, { deadline, ...seen }, signal) =>
      applyStash(repo, seen, {
        deadline,
        signal,
        onLate: (change) => void logLate("stash.apply", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "stash.drop",
    answer("stash.drop", parseStashSeen, ({ repo }, { deadline, ...seen }, signal) =>
      dropStash(repo, seen, {
        deadline,
        signal,
        onLate: (change) => void logLate("stash.drop", signal, change),
      }),
    ),
  );
  orca.panels.handle(
    "stash.branch",
    answer("stash.branch", parseStashBranch, ({ repo }, { deadline, ...seen }, signal) =>
      branchFromStash(repo, seen, {
        deadline,
        signal,
        onLate: (change) => void logLate("stash.branch", signal, change),
      }),
    ),
  );
}

function parseWorkspace(input: unknown): WorkspaceInput {
  const workspaceId = field(input, "workspaceId");
  if (typeof workspaceId !== "string" || workspaceId === "") throw invalid("workspaceId");
  return { workspaceId };
}

function parseCheck(input: unknown): WorkspaceInput & { fingerprint: string } {
  const fingerprint = field(input, "fingerprint");
  if (typeof fingerprint !== "string") throw invalid("fingerprint");
  return { ...parseWorkspace(input), fingerprint };
}

function parsePage(input: unknown, maxLimit = MAX_PAGE_COMMITS): WorkspaceInput & { skip: number; limit: number } {
  const skip = field(input, "skip");
  const limit = field(input, "limit");
  if (!isIntegerBetween(skip, 0, MAX_SKIP)) throw invalid("skip");
  if (!isIntegerBetween(limit, 1, maxLimit)) throw invalid("limit");
  return { ...parseWorkspace(input), skip, limit };
}

function parseSearch(input: unknown): SearchInput {
  const query = field(input, "query");
  if (typeof query !== "string" || query === "" || query.length > MAX_QUERY_LENGTH) throw invalid("query");
  return { ...parsePage(input, MAX_SEARCH_COMMITS), query };
}

function parseCommit(input: unknown): WorkspaceInput & { hash: string } {
  return { ...parseWorkspace(input), hash: parseHash(input, "hash") };
}

function parseHash(input: unknown, name: string): string {
  const hash = field(input, name);
  if (!isHash(hash)) throw invalid(name);
  return hash;
}

/** `deadline` counts from here, because finding the workspace takes a part of the time that Orca gives a request. */
type Timed = WorkspaceInput & { deadline: number };

function parseTimed(input: unknown): Timed {
  return { ...parseWorkspace(input), deadline: requestDeadline() };
}

function parseRemote(input: unknown): Timed & { remote: string } {
  return { ...parseTimed(input), remote: parseText(input, "remote") };
}

function parseRemoteTag(input: unknown): Timed & { remote: string; name: string } {
  return { ...parseRemote(input), name: parseText(input, "name") };
}

function parseNewRef(input: unknown): Timed & { name: string; commit: string } {
  return { ...parseTimed(input), name: parseText(input, "name"), commit: parseHash(input, "commit") };
}

function parseNewTag(input: unknown): Timed & { name: string; commit: string; message: string } {
  const message = field(input, "message");
  if (typeof message !== "string") throw invalid("message");
  return { ...parseNewRef(input), message };
}

function parseRename(input: unknown): Timed & { name: string; newName: string } {
  return { ...parseTimed(input), name: parseText(input, "name"), newName: parseText(input, "newName") };
}

function parseUpdate(input: unknown): Timed & UpdateInput {
  const upstream = field(input, "upstream");
  return {
    ...parseTimed(input),
    ...parseRefAt(input),
    upstream: { remote: parseText(upstream, "remote"), branch: parseText(upstream, "branch") },
  };
}

function parseSwitch(input: unknown): Timed & { target: SwitchTarget } {
  return { ...parseTimed(input), target: parseSwitchTarget(field(input, "target")) };
}

function parseSwitchTarget(value: unknown): SwitchTarget {
  const kind = field(value, "kind");
  switch (kind) {
    case "branch":
    case "tag":
      return { kind, ...parseRefAt(value) };
    case "remoteBranch":
      return { kind, ...parseRemoteBranch(value) };
    case "commit":
      return { kind, commit: parseHash(value, "commit") };
    case "newBranch":
      return { kind, name: parseText(value, "name"), commit: parseHash(value, "commit") };
    default:
      throw invalid("kind");
  }
}

function parseFolder(input: unknown): WorkspaceInput & { path: string } {
  const path = parseText(input, "path");
  if (!isAbsolute(path) || path.includes("\0")) throw invalid("path");
  return { ...parseWorkspace(input), path };
}

function parseLost(input: unknown): LostInput {
  const local = field(input, "local");
  const remoteBranch = field(input, "remoteBranch");
  if (local === null && remoteBranch === null) throw invalid("local and remoteBranch");
  return {
    ...parseWorkspace(input),
    local: local === null ? null : parseRefAt(local),
    remoteBranch: remoteBranch === null ? null : parseRemoteBranch(remoteBranch),
  };
}

function parseRemoteBranch(value: unknown): RemoteBranch {
  return {
    remote: parseText(value, "remote"),
    branch: parseText(value, "branch"),
    commit: parseHash(value, "commit"),
  };
}

function parsePush(input: unknown): Timed & PushInput {
  return { ...parseRemote(input), ...parseRefAt(input) };
}

function parseRefPush(input: unknown): Timed & PushInput & { kind: "branch" | "tag" } {
  return { ...parsePush(input), kind: parseKind(input) };
}

function parseForcePush(input: unknown): Timed & PushInput & { lease: string } {
  return { ...parsePush(input), lease: parseHash(input, "lease") };
}

function parseKind(input: unknown): "branch" | "tag" {
  const kind = field(input, "kind");
  if (kind !== "branch" && kind !== "tag") throw invalid("kind");
  return kind;
}

function parseDelete(input: unknown): Timed & DeleteInput {
  const kind = parseKind(input);
  const local = field(input, "local");
  const remote = field(input, "remote");
  if (local === null && remote === null) throw invalid("local and remote");
  return {
    ...parseTimed(input),
    kind,
    local: local === null ? null : parseRefAt(local),
    remote: remote === null ? null : { ...parseRefAt(remote), remote: parseText(remote, "remote") },
  };
}

function parseRefAt(value: unknown): RefAt {
  return { name: parseText(value, "name"), objectId: parseHash(value, "objectId") };
}

function parseSetting(input: unknown): Timed & { key: SettingKey; seen: Setting["own"]; value: string | null } {
  const key = SETTING_KEYS.find((each) => each === field(input, "key"));
  if (!key) throw invalid("key");
  const seen = field(input, "seen");
  if (!isListOf(seen, (each) => each === null || typeof each === "string")) throw invalid("seen");
  const value = field(input, "value") === null ? null : parseText(input, "value");
  if (value !== null && (!isAllowed(key, value) || textProblem(value) !== null)) throw invalid("value");
  return { ...parseTimed(input), key, seen, value };
}

function parseNewRemote(input: unknown): Timed & { name: string; url: string } {
  return { ...parseTimed(input), name: parseText(input, "name"), url: parseUrl(input) };
}

function parseSeenRemote(input: unknown): Timed & { seen: SeenRemote } {
  const seen = field(input, "seen");
  const [urls, pushUrls] = [field(seen, "urls"), field(seen, "pushUrls")];
  const isText = (value: unknown) => typeof value === "string";
  if (!isListOf(urls, isText) || !isListOf(pushUrls, isText)) throw invalid("seen");
  return { ...parseTimed(input), seen: { name: parseText(seen, "name"), urls, pushUrls } };
}

function parseRemoteEdit(input: unknown): Timed & { seen: SeenRemote; name: string; url: string | null } {
  const url = field(input, "url") === null ? null : parseUrl(input);
  return { ...parseSeenRemote(input), name: parseText(input, "name"), url };
}

function parseUrl(input: unknown): string {
  const url = parseText(input, "url");
  if (urlProblem(url) !== null) throw invalid("url");
  return url;
}

function parseFollow(input: unknown): Timed & { name: string; seen: Link | null; upstream: Link | null } {
  return {
    ...parseTimed(input),
    name: parseText(input, "name"),
    seen: parseLink(input, "seen"),
    upstream: parseLink(input, "upstream"),
  };
}

function parseLink(input: unknown, name: string): Link | null {
  const link = field(input, name);
  return link === null ? null : { remote: parseText(link, "remote"), branch: parseText(link, "branch") };
}

function parseHistory(input: unknown): Timed & Omit<HistoryInput, "workspaceId"> {
  const action = field(input, "action");
  if (action !== "merge" && action !== "rebase" && action !== "pick" && action !== "revert") throw invalid("action");
  const branch = field(input, "branch") === null ? null : parseText(input, "branch");
  const ref = field(input, "ref");
  if (ref !== undefined && (typeof ref !== "string" || !/^refs\/(heads|remotes|tags)\/./.test(ref))) {
    throw invalid("ref");
  }
  const noFf = field(input, "noFf");
  if (noFf !== undefined && typeof noFf !== "boolean") throw invalid("noFf");
  const mainline = field(input, "mainline");
  if (mainline !== undefined && mainline !== 1 && mainline !== 2) throw invalid("mainline");
  return {
    ...parseTimed(input),
    action,
    commit: parseHash(input, "commit"),
    head: parseHash(input, "head"),
    branch,
    ...(ref !== undefined && { ref }),
    ...(noFf === true && { noFf: true }),
    ...(mainline === 1 || mainline === 2 ? { mainline } : {}),
  };
}

function parseToken(input: unknown): Timed & { token: string } {
  return { ...parseTimed(input), token: parseText(input, "token") };
}

function parseContinue(input: unknown): Timed & { token: string; restage?: true; confirmMarkers?: true } {
  const restage = field(input, "restage");
  if (restage !== undefined && restage !== true) throw invalid("restage");
  const confirmMarkers = field(input, "confirmMarkers");
  if (confirmMarkers !== undefined && confirmMarkers !== true) throw invalid("confirmMarkers");
  return { ...parseToken(input), ...(restage && { restage }), ...(confirmMarkers && { confirmMarkers }) };
}

function parseFile(input: unknown): WorkspaceInput & { path: string } {
  return { ...parseWorkspace(input), path: parseRepoPath(input) };
}

function parseResolve(input: unknown): Timed & { token: string; path: string; side?: ConflictSide } {
  const side = field(input, "side");
  if (side !== undefined && side !== "ours" && side !== "theirs" && side !== "keep" && side !== "delete") {
    throw invalid("side");
  }
  return { ...parseToken(input), path: parseRepoPath(input), ...(side !== undefined && { side }) };
}

/** The files that the user picked, of these sections only. */
function parsePick(input: unknown, sections: readonly ChangeSection[]): ChangePick {
  const pick = field(input, "pick");
  const files = field(pick, "files");
  const all = field(pick, "all");
  const isSection = (value: unknown): value is ChangeSection => sections.some((section) => section === value);
  if (!Array.isArray(files) || !isListOf(all, isSection)) throw invalid("pick");
  return {
    all,
    files: files.map((file: unknown) => {
      const section = field(file, "section");
      if (!isSection(section)) throw invalid("section");
      return { section, path: parseRepoPath(file) };
    }),
  };
}

function parseDiscard(input: unknown): WorkspaceInput & { pick: ChangePick } {
  return { ...parseWorkspace(input), pick: parsePick(input, ["unstaged", "untracked"]) };
}

function parseMessage(input: unknown): Timed & { token: string; branch: string | null; message: string } {
  const message = parseText(input, "message");
  // Git would end the message at the first NUL.
  if (message.trim() === "" || message.includes("\0")) throw invalid("message");
  const branch = field(input, "branch") === null ? null : parseText(input, "branch");
  return { ...parseToken(input), branch, message };
}

function parseRepoPath(input: unknown): string {
  const path = parseText(input, "path");
  if (path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) throw invalid("path");
  return path;
}

function parseStashSave(input: unknown): Timed & { message: string; includeUntracked: boolean } {
  const message = field(input, "message");
  const includeUntracked = field(input, "includeUntracked");
  if (typeof message !== "string") throw invalid("message");
  if (typeof includeUntracked !== "boolean") throw invalid("includeUntracked");
  return { ...parseTimed(input), message, includeUntracked };
}

function parseStashSeen(input: unknown): Timed & StashSeen {
  const index = field(input, "index");
  if (!isIntegerBetween(index, 0, MAX_SKIP)) throw invalid("index");
  return { ...parseTimed(input), index, hash: parseHash(input, "hash") };
}

function parsePlace(input: unknown): StashPlace {
  const branch = field(input, "branch") === null ? null : parseText(input, "branch");
  // Before the first commit there is none.
  return { head: field(input, "head") === "" ? "" : parseHash(input, "head"), branch };
}

function parseStashApply(input: unknown): Timed & StashSeen & StashPlace & { drop: boolean } {
  const drop = field(input, "drop");
  if (typeof drop !== "boolean") throw invalid("drop");
  return { ...parseStashSeen(input), ...parsePlace(input), drop };
}

function parseStashBranch(input: unknown): Timed & StashSeen & StashPlace & { name: string } {
  return { ...parseStashSeen(input), ...parsePlace(input), name: parseText(input, "name") };
}

function isListOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem);
}

function parseText(input: unknown, name: string): string {
  const text = field(input, name);
  if (typeof text !== "string" || text === "") throw invalid(name);
  return text;
}

/** A full SHA-1 or SHA-256 hash. */
function isHash(value: unknown): value is string {
  return typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function invalid(name: string): Error {
  return hostError("invalid_params", `Invalid ${name}`);
}
