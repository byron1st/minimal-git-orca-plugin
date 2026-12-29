import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mockHost, mountWorker } from "orca/testing";
import { expect, test, vi } from "vitest";
import App from "../src/panel/components/App";
import { createOrcaHost } from "../src/panel/host/orcaHost";
import * as main from "../src/worker/main";
import { initRepo, type TestRepo } from "./gitRepo";

/**
 * The panel and the worker together on a real repository: conflicts, a skipped commit, a stash and a hook, as the user
 * goes through them.
 */

/** Every step runs several Git commands, one after another. */
const SLOW = { timeout: 8_000 };
const WORKSPACE = "w0";

function repoWith(files: Record<string, string>): TestRepo {
  const repo = initRepo();
  repo.git("config", "user.name", "Ada");
  repo.git("config", "user.email", "ada@example.com");
  for (const [name, content] of Object.entries(files)) repo.write(name, content);
  repo.git("add", ".");
  repo.commit("first");
  return repo;
}

async function openPanel(repo: TestRepo): Promise<void> {
  const workspaces = [{ id: WORKSPACE, kind: "worktree", name: "w0", branch: null, path: repo.path, hostId: "local" }];
  const context = { branch: "main", displayName: "orders", terminals: [], workspaceId: WORKSPACE };
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.readContext": context,
        "workspace.list": { workspaces, truncated: false },
      },
    }),
  });
  vi.stubGlobal("orca", {
    plugin: { request: (name: string, input: unknown) => worker.request(name as never, input as never) },
    on(_event: string, handler: (payload: unknown) => void) {
      handler({ context });
      return { dispose: () => undefined };
    },
    settings: { get: async () => ({}), onDidChange: () => ({ dispose: () => undefined }) },
  });
  render(<App host={createOrcaHost()} />);
  await screen.findByRole("main", { name: "Commit graph" }, SLOW);
}

const graph = () => screen.getByRole("main", { name: "Commit graph" });
const button = (name: string | RegExp) => screen.findByRole("button", { name }, SLOW);
const click = async (name: string | RegExp) => fireEvent.click(await button(name));
/** The dialog is looked up each time: one that is still reading gives way to another. */
const inDialog = (name: string | RegExp) =>
  waitFor(() => within(screen.getByRole("dialog")).getByRole("button", { name }), SLOW);
const confirm = async (name: string | RegExp) => fireEvent.click(await inDialog(name));
const read = (repo: TestRepo, file: string) => readFileSync(join(repo.path, file), "utf8");

/** Waits until the screen has been read again and the button is on. */
const enabled = (name: string) =>
  waitFor(() => expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("false"), SLOW);

/** Continues and confirms, once the screen has been read and the button is on. */
async function continueOperation(name: "merge" | "cherry-pick"): Promise<void> {
  await enabled(`Continue ${name}`);
  await click(`Continue ${name}`);
  await confirm("Continue");
}

/** Cherry-picks the commit of the graph with this subject, and waits for the conflicts. */
async function pickIntoConflict(subject: string): Promise<void> {
  const row = (await within(graph()).findByText(subject, {}, SLOW)).closest("li")!;
  fireEvent.contextMenu(row.querySelector("button")!);
  fireEvent.click(screen.getByRole("menuitem", { name: "Cherry-pick…" }));
  await confirm("Cherry-pick");
  await button("Mark file resolved");
}

/** Chooses `item` in the menu of the label of a branch. */
async function chooseOnLabel(branch: string, item: string | RegExp): Promise<void> {
  const label = (await within(graph()).findByText(branch, {}, SLOW)).closest<HTMLElement>(".label")!;
  fireEvent.contextMenu(label);
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

/** `main` and `topic` change the same lines of `files`, and `topic` also adds a file. Ends on `main`. */
function conflicting(files: string[]): TestRepo {
  const repo = repoWith(Object.fromEntries(files.map((file) => [file, "one\n"])));
  repo.git("switch", "--quiet", "-c", "topic");
  for (const file of files) repo.write(file, "topic\n");
  repo.git("commit", "--quiet", "-am", "change on topic");
  repo.git("switch", "--quiet", "main");
  for (const file of files) repo.write(file, "main\n");
  repo.git("commit", "--quiet", "-am", "change on main");
  return repo;
}

test("a merge that conflicts takes one side of each file and is continued", async () => {
  // A name outside of ASCII, and one that Git would take for a pattern.
  const repo = conflicting(["결제 내역.txt", "a[1].txt"]);
  await openPanel(repo);

  await chooseOnLabel("topic", /^Merge into current branch/);
  await confirm("Merge");
  await screen.findByRole("heading", { name: "Merging topic into main" }, SLOW);

  await click("Actions for 결제 내역.txt");
  fireEvent.click(screen.getByRole("menuitem", { name: /Use the whole file from topic/ }));
  await confirm("Use topic’s file");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Actions for 결제 내역.txt" })).toBeNull(), SLOW);
  await click("Actions for a[1].txt");
  fireEvent.click(screen.getByRole("menuitem", { name: /Use the whole file from main/ }));
  await confirm("Use main’s file");

  await continueOperation("merge");

  await screen.findByText("Merged topic", {}, SLOW);
  expect(repo.git("show", "HEAD:결제 내역.txt")).toBe("topic");
  expect(repo.git("show", "HEAD:a[1].txt")).toBe("main");
  expect(repo.git("rev-parse", "HEAD^2")).toBe(repo.git("rev-parse", "topic"));
  expect(repo.git("status", "--porcelain")).toBe("");
}, 60_000);

test("a rebase that conflicts skips one commit and goes on with the next", async () => {
  const repo = conflicting(["file"]);
  repo.git("switch", "--quiet", "topic");
  repo.write("added", "kept\n");
  repo.git("add", "added");
  repo.commit("add a file on topic");
  await openPanel(repo);

  await chooseOnLabel("main", /^Rebase current branch onto this/);
  await confirm("Rebase");
  await screen.findByRole("heading", { name: "Rebasing onto main" }, SLOW);
  await click("Skip…");
  await confirm("Skip commit");

  await screen.findByText("Skipped the commit", {}, SLOW);
  expect(repo.git("symbolic-ref", "HEAD")).toBe("refs/heads/topic");
  expect(repo.git("log", "--format=%s", "main..HEAD")).toBe("add a file on topic");
  expect(read(repo, "file")).toBe("main\n");
}, 60_000);

test("a stash that is popped into a conflict is resolved and stays in the list", async () => {
  const repo = repoWith({ file: "one\n" });
  repo.write("file", "stashed\n");
  repo.git("stash", "push", "--quiet", "-m", "work in progress");
  repo.write("file", "later\n");
  repo.git("commit", "--quiet", "-am", "later");
  await openPanel(repo);

  await click(/^Stashes/);
  await click(/^Actions for On main: work in progress/);
  fireEvent.click(screen.getByRole("menuitem", { name: /^Apply and delete/ }));
  await confirm("Apply and delete");

  await screen.findByRole("heading", { name: "1 file has unresolved conflicts" }, SLOW);
  expect(screen.getByText(/it is still in Stashes/i)).toBeTruthy();
  repo.write("file", "both\n");
  await click("Mark file resolved");

  await screen.findByText("All conflicts are resolved", {}, SLOW);
  expect(read(repo, "file")).toBe("both\n");
  expect(repo.git("stash", "list")).toContain("work in progress");
}, 60_000);

test("a hook that stops the merge commit is told with its output, and the merge can be continued later", async () => {
  const repo = conflicting(["file"]);
  const hook = join(repo.git("rev-parse", "--absolute-git-dir"), "hooks", "commit-msg");
  writeFileSync(hook, "#!/bin/sh\necho the message needs a ticket >&2\nexit 1\n", { mode: 0o755 });
  await openPanel(repo);

  await chooseOnLabel("topic", /^Merge into current branch/);
  await confirm("Merge");
  await screen.findByRole("heading", { name: "Merging topic into main" }, SLOW);
  repo.write("file", "fixed\n");
  await click("Mark file resolved");
  await continueOperation("merge");

  await screen.findByRole("heading", { name: "The merge commit was not made" }, SLOW);
  expect(screen.getByText("the message needs a ticket")).toBeTruthy();
  expect(repo.git("log", "-1", "--format=%s")).toBe("change on main");
  await confirm("Close");

  rmSync(hook);
  await continueOperation("merge");
  await screen.findByText("Merged topic", {}, SLOW);
  expect(repo.git("show", "HEAD:file")).toBe("fixed");
}, 60_000);

test("changes that the review finds can be stashed from there, also before the next check has seen them", async () => {
  const repo = conflicting(["file"]);
  await openPanel(repo);
  await within(graph()).findByText("topic", {}, SLOW);

  // Saved in the editor just now: the panel looks for changes only every few seconds.
  repo.write("file", "edited\n");
  await chooseOnLabel("topic", /^Merge into current branch/);
  await screen.findByRole("heading", { name: "Stash your changes first" }, SLOW);
  await confirm("Stash changes…");

  // What the dialog offers is there to be taken, at the latest after the panel has looked again.
  await waitFor(() => {
    expect(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Stash" }).getAttribute("aria-disabled"),
    ).toBe("false");
  }, SLOW);
  await confirm("Stash");
  await screen.findByText("Stashed the changes", {}, SLOW);
  expect(repo.git("stash", "list")).not.toBe("");
  expect(read(repo, "file")).toBe("main\n");
}, 60_000);

/**
 * `topic` has three commits on top of the common one: one with `first`, one that adds `u` and one that removes it again.
 * Ends on `topic`, with an untracked file of the user where the second commit wants to write. The start does not see it,
 * and Git stops at that commit without applying it.
 */
function untrackedInTheWay(first: Record<string, string>): TestRepo {
  const repo = repoWith({ file: "one\n" });
  repo.git("switch", "--quiet", "-c", "topic");
  for (const [name, content] of Object.entries(first)) repo.write(name, content);
  repo.git("add", ".");
  repo.commit("first on topic");
  repo.write("u", "committed\n");
  repo.git("add", "u");
  repo.commit("second on topic");
  repo.git("rm", "--quiet", "u");
  repo.commit("third on topic");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main\n");
  repo.git("commit", "--quiet", "-am", "change on main");
  repo.git("switch", "--quiet", "topic");
  repo.write("u", "mine\n");
  return repo;
}

test("a skip that dropped its commit is not told as one that could not skip", async () => {
  const repo = untrackedInTheWay({ file: "topic\n" });
  await openPanel(repo);
  await chooseOnLabel("main", /^Rebase current branch onto this/);
  await confirm("Rebase");
  await screen.findByRole("heading", { name: "Rebasing onto main" }, SLOW);
  await click("Skip…");
  await confirm("Skip commit");

  // The second commit cannot be applied, so the rebase stops again. The first one is gone by now.
  await screen.findByText(/The rebase is still in progress/, {}, SLOW);
  expect(read(repo, "file")).toBe("main\n");
  expect(screen.queryByRole("heading", { name: "Could not skip the commit" })).toBeNull();
}, 60_000);

test("between two commits of a rebase no skip is offered, and Continue applies what is left", async () => {
  // The first commit applies, so the rebase stops at the second one, before it is applied.
  const repo = untrackedInTheWay({ other: "topic\n" });
  await openPanel(repo);
  await chooseOnLabel("main", /^Rebase current branch onto this/);
  await confirm("Rebase");
  await screen.findByRole("heading", { name: "The rebase could not go on" }, SLOW);
  await confirm("Close");

  // The file is moved out of the way.
  rmSync(join(repo.path, "u"));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Continue rebase" }).getAttribute("aria-disabled")).toBe("false");
  }, SLOW);
  expect(screen.queryByRole("button", { name: "Skip…" })).toBeNull();
  expect(document.querySelector(".commit-chip")).toBeNull();

  await click("Continue rebase");
  await confirm("Continue");
  await screen.findByText("Rebased onto main", {}, SLOW);
  expect(repo.git("log", "--format=%s", "main..topic")).toContain("second on topic");
}, 60_000);

test("a cherry-pick resolved to what the branch has says that nothing is left, and is skipped", async () => {
  const repo = conflicting(["file"]);
  const head = repo.git("rev-parse", "HEAD");
  await openPanel(repo);
  await pickIntoConflict("change on topic");

  repo.write("file", "main\n");
  await click("Mark file resolved");

  await screen.findByRole("heading", { name: "Nothing left to commit" }, SLOW);
  expect(screen.getByText(/resolved the conflicts to what main already has/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Continue cherry-pick" })).toBeNull();
  await click("Skip…");
  await confirm("Skip commit");

  await screen.findByText("Skipped the commit", {}, SLOW);
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(existsSync(join(repo.git("rev-parse", "--absolute-git-dir"), "CHERRY_PICK_HEAD"))).toBe(false);
}, 60_000);

test("a cherry-pick that is continued after a conflict keeps the lines of the message that start with #", async () => {
  const repo = conflicting(["file"]);
  const message = "change on topic\n\n#123 is fixed\n## Summary\n# Conflicts: none expected";
  repo.git("switch", "--quiet", "topic");
  repo.git("commit", "--quiet", "--amend", "-m", message);
  repo.git("switch", "--quiet", "main");
  await openPanel(repo);
  await pickIntoConflict("change on topic");

  repo.write("file", "both\n");
  await click("Mark file resolved");
  await continueOperation("cherry-pick");

  await screen.findByText(/^Cherry-picked [0-9a-f]{7}$/, {}, SLOW);
  expect(repo.git("log", "-1", "--format=%B").trim()).toBe(message);
}, 60_000);

test("an abort names an ignored file that it would overwrite, and works once that is moved away", async () => {
  const repo = conflicting(["file"]);
  // Both branches ignore `local.cfg` but have it committed, and `topic` removes it.
  repo.write(".gitignore", "local.cfg\n");
  repo.write("local.cfg", "committed\n");
  repo.git("add", "--force", ".gitignore", "local.cfg");
  repo.commit("add a config file");
  repo.git("switch", "--quiet", "topic");
  repo.git("merge", "--quiet", "--no-edit", "-X", "ours", "main");
  repo.git("rm", "--quiet", "local.cfg");
  repo.write("file", "topic again\n");
  repo.git("commit", "--quiet", "-am", "remove the config file on topic");
  repo.git("switch", "--quiet", "main");
  repo.write("file", "main again\n");
  repo.git("commit", "--quiet", "-am", "change on main again");
  const head = repo.git("rev-parse", "HEAD");
  await openPanel(repo);
  await chooseOnLabel("topic", /^Merge into current branch/);
  await confirm("Merge");
  await screen.findByRole("heading", { name: "Merging topic into main" }, SLOW);

  // Made again by a tool while the merge is stopped.
  repo.write("local.cfg", "mine\n");
  await click("Abort…");
  await confirm("Abort merge");
  await screen.findByRole("heading", { name: "Could not abort the merge" }, SLOW);
  expect(within(screen.getByRole("dialog")).getByText("local.cfg")).toBeTruthy();
  expect(read(repo, "local.cfg")).toBe("mine\n");
  await confirm("Close");

  renameSync(join(repo.path, "local.cfg"), join(repo.path, "local.cfg.kept"));
  await enabled("Abort…");
  await click("Abort…");
  await confirm("Abort merge");
  await screen.findByText("Aborted the merge", {}, SLOW);
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
  expect(read(repo, "local.cfg")).toBe("committed\n");
  expect(read(repo, "local.cfg.kept")).toBe("mine\n");
}, 60_000);
