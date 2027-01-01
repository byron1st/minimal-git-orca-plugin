import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import {
  deferred,
  fakeHost,
  fakeRepository,
  graph,
  offline,
  open as openPanel,
  settle,
  wait,
  type FakeRepository,
} from "../../../test/fakeApp";
import type { AppError, Committed, DiscardReview, OperationSummary, Result, Staging } from "../../protocol";
import { manyChanges, noChanges, partialChanges, setChanges, type DevChanges } from "../host/devChanges";
import { detachedOrdersApi, ordersApi } from "../host/devData";
import App from "./App";

/** How many rows of files were drawn. */
const drawn = vi.hoisted(() => ({ rows: 0 }));
vi.mock("./FilePath", async (importActual) => {
  const { default: FilePath } = await importActual<typeof import("./FilePath")>();
  return {
    default: (props: Parameters<typeof FilePath>[0]) => {
      drawn.rows++;
      return FilePath(props);
    },
  };
});

const ok = <T,>(value: T): Result<T> => ({ ok: true, value });
const refused = (error: Partial<AppError>): Result<never> => ({ ok: false, error: { ...offline, ...error } });

const view = () => screen.getByRole("main", { name: "Uncommitted changes" });
const isOpen = () => screen.queryByRole("main", { name: "Uncommitted changes" }) !== null;
const button = (name: string | RegExp, inside: HTMLElement = view()) => within(inside).getByRole("button", { name });
const hasButton = (name: string | RegExp) => within(view()).queryByRole("button", { name }) !== null;
const box = (name: string) => within(view()).getByRole("checkbox", { name });
const section = (name: string) => within(view()).getByRole("region", { name });
/** The rows of a section, without the texts of the buttons. */
const rows = (name: string) =>
  within(section(name))
    .queryAllByRole("listitem")
    .map((row) => within(row).getByTitle("Open in the editor").textContent);
const dialog = () => screen.getByRole("dialog");
const dialogTitle = () => within(dialog()).getByRole("heading").textContent;
const message = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Commit message" });

async function click(element: HTMLElement): Promise<void> {
  fireEvent.click(element);
  await settle();
}
/** The buttons of a new dialog wait a moment for the end of a double click. */
async function confirm(name: string): Promise<void> {
  await wait(500);
  await click(button(name, dialog()));
}
const choose = (item: string) => click(screen.getByRole("menuitem", { name: item }));
async function type(text: string): Promise<void> {
  fireEvent.change(message(), { target: { value: text } });
  await settle();
}

function ordersWith(changes: DevChanges, from = ordersApi()): FakeRepository {
  const repository = fakeRepository(from);
  setChanges(repository, changes);
  return repository;
}

/** Opens the panel, and from its graph the screen of the changes. */
async function open(repository = fakeRepository(ordersApi())) {
  const fake = await openPanel(repository);
  await click(within(graph()).getByTitle("See the changed files"));
  return fake;
}

/** What Git does outside of the panel. */
async function changeOutside(repository: FakeRepository, changes: DevChanges): Promise<void> {
  setChanges(repository, changes);
  repository.fingerprint += "!";
  await wait(3_000);
}

test("the row above the commits opens the screen, and back returns to it", async () => {
  await openPanel(fakeRepository(ordersApi()));
  const row = within(graph()).getByRole("button", { name: /^Uncommitted ?changes \(5\)$/ });
  await click(row);
  expect(rows("Staged")).toEqual(["internal/webhook/sender.goModified", "internal/webhook/retry.goModified"]);
  expect(rows("Unstaged")).toEqual(["internal/log/redact.goModified"]);
  expect(rows("Untracked")).toEqual(["internal/webhook/jitter.goNew file", "docs/retry.mdNew file"]);
  expect(within(view()).getByText("5 changed files")).toBeTruthy();
  expect(graph().closest("[inert]")).not.toBeNull();
  expect(document.activeElement).toBe(button("Back to the graph"));
  await click(button("Back to the graph"));
  expect(isOpen()).toBe(false);
  expect(graph().closest("[inert]")).toBeNull();
  expect(document.activeElement).toBe(within(graph()).getByRole("button", { name: /^Uncommitted ?changes \(5\)$/ }));
});

test("names each kind of change, and offers only what can be done with it", async () => {
  await open(ordersWith(partialChanges()));
  expect(rows("Staged")).toEqual([
    "internal/webhook/sender.goModified",
    "internal/order/legacy.goDeleted",
    "internal/log/mask.goRenamed from redact.go",
  ]);
  expect(rows("Unstaged")).toEqual([
    "internal/webhook/sender.goModified",
    "third_party/protoSubmodule at another commit",
    "third_party/toolsSubmodule with changes inside",
  ]);
  expect(rows("Untracked")).toEqual(["scratch/orders-cliAnother repository"]);
  expect(within(section("Unstaged")).getAllByRole("checkbox")).toHaveLength(3);
  expect(within(section("Untracked")).queryAllByRole("checkbox")).toHaveLength(0);
  expect(hasButton(/^Discard changes in (proto|tools)$/)).toBe(false);
  await click(button("More actions for orders-cli"));
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Open in the editor", "Copy path"]);
});

test("checked files are staged and unstaged, and nothing else", async () => {
  const { inputsOf } = await open();
  expect(box("Select all untracked files").getAttribute("aria-checked")).toBe("false");
  await click(box("Select retry.go"));
  await click(box("Select jitter.go"));
  expect(box("Select all untracked files").getAttribute("aria-checked")).toBe("mixed");
  await click(box("Select all unstaged files"));
  expect(within(view()).getByText("3 selected")).toBeTruthy();
  expect(hasButton("Stash…")).toBe(false);
  await click(button("Stage 2"));
  expect(inputsOf("changes.stage")).toEqual([
    {
      workspaceId: "a",
      pick: {
        all: [],
        files: [
          { section: "unstaged", path: "internal/log/redact.go" },
          { section: "untracked", path: "internal/webhook/jitter.go" },
        ],
      },
    },
  ]);
  expect(rows("Staged")).toHaveLength(4);
  // Those that were staged before keep their check.
  expect(within(view()).getByText("1 selected")).toBeTruthy();
  expect(hasButton(/^Stage /)).toBe(false);
  await click(button("Unstage 1"));
  expect(rows("Staged")).toHaveLength(3);
  expect(within(view()).getByText("5 changed files")).toBeTruthy();
});

test("a checked file that is gone from the list loses its check", async () => {
  const repository = fakeRepository(ordersApi());
  await open(repository);
  await click(box("Select jitter.go"));
  await click(box("Select retry.md"));
  await changeOutside(repository, {
    ...repository.changes,
    untracked: repository.changes.untracked.filter(({ path }) => path === "docs/retry.md"),
  });
  expect(within(view()).getByText("1 selected")).toBeTruthy();
});

test("a whole section covers the files that are not listed", async () => {
  const { inputsOf } = await open(ordersWith(manyChanges()));
  expect(within(view()).getByText("1,207 changed files")).toBeTruthy();
  expect(
    within(section("Untracked")).getByText("And 704 more files. Selecting all untracked files covers these too."),
  ).toBeTruthy();
  await click(box("Select all untracked files"));
  expect(button("Stage 1,204")).toBeTruthy();
  await click(box("Select 0a1f.bin"));
  expect(button("Stage 499")).toBeTruthy();
  await click(box("Select all untracked files"));
  await click(button("Stage 1,204"));
  expect(inputsOf("changes.stage")).toEqual([{ workspaceId: "a", pick: { all: ["untracked"], files: [] } }]);
  expect(button("Commit 1,206 files")).toBeTruthy();
  expect(within(section("Staged")).getByRole("heading").textContent).toBe("Staged 1,206");
  // jsdom is slow to find a role among 500 rows, and more so when all tests run at once.
}, 20_000);

test("the menu of all files stages, unstages and discards whole sections", async () => {
  const { inputsOf } = await open();
  await click(button("More actions for all files"));
  await choose("Stage all");
  expect(inputsOf("changes.stage")).toEqual([
    { workspaceId: "a", pick: { all: ["unstaged", "untracked"], files: [] } },
  ]);
  await click(button("More actions for all files"));
  const discard = screen.getByRole("menuitem", { name: "Discard all unstaged…" });
  expect(discard.getAttribute("aria-disabled")).toBe("true");
  await choose("Unstage all");
  expect(within(view()).getByText("Nothing staged yet. Select files below, then stage them.")).toBeTruthy();
});

test("a file opens in the editor, also a deleted one, and Orca says when it cannot", async () => {
  const { answers, inputsOf } = await open(ordersWith(partialChanges()));
  await click(within(section("Staged")).getByText("legacy.go"));
  expect(inputsOf("file.open")).toEqual([{ workspaceId: "a", path: "internal/order/legacy.go" }]);
  expect(screen.queryByRole("status", { name: /could not/ })).toBeNull();
  answers["file.open"] = async ({ path }) => ok({ kind: "refused", path: `/code/${path}`, detail: "no editor" });
  await click(within(section("Staged")).getByText("legacy.go"));
  expect(screen.getByText("Orca could not open this file")).toBeTruthy();
  expect(screen.getByText("/code/internal/order/legacy.go")).toBeTruthy();
});

test("a commit takes what is staged, whatever is checked, and empties the message", async () => {
  const { inputsOf } = await open();
  expect(within(view()).getByText("Write a message to commit")).toBeTruthy();
  await click(button("Commit 2 files"));
  await type("  \n ");
  await click(button("Commit 2 files"));
  expect(inputsOf("changes.commit")).toEqual([]);
  await click(box("Select redact.go"));
  await type("Add jitter\n\n# kept");
  await click(button("Commit 2 files"));
  expect(inputsOf("changes.commit")).toMatchObject([
    { workspaceId: "a", branch: "feature/webhook-retry", message: "Add jitter\n\n# kept" },
  ]);
  expect(screen.getByText("Committed 2 files")).toBeTruthy();
  expect(message().value).toBe("");
  expect(isOpen()).toBe(true);
  expect(within(view()).getByText("Stage files to commit")).toBeTruthy();
  expect(within(view()).getByText("3 to push, up to date with origin")).toBeTruthy();
});

test("a commit cannot start twice, nor before the list is read again", async () => {
  const { answers, inputsOf } = await open();
  await type("Once");
  const slow = deferred<Result<Committed>>();
  answers["changes.commit"] = () => slow.promise;
  await click(button("Commit 2 files"));
  await click(button("Committing…"));
  const list = deferred<Awaited<ReturnType<(typeof answers)["changes.read"]>>>();
  answers["changes.read"] = () => list.promise;
  await type("Once and more");
  slow.resolve(ok({ kind: "done", files: 1, isChanged: true }));
  await settle();
  expect(screen.getByText("A hook of this repository changed what was committed.")).toBeTruthy();
  // What was typed after the click is not lost.
  expect(message().value).toBe("Once and more");
  await click(button("Commit 2 files"));
  expect(inputsOf("changes.commit")).toHaveLength(1);
});

test.each<[string, Committed, string, string]>([
  ["staged files that changed", { kind: "moved" }, "The staged files changed", "Check the new list"],
  ["another branch", { kind: "moved", head: true }, "The current branch has changed", "Look where you are now"],
  ["nothing staged", { kind: "nothing" }, "Nothing is staged", "Stage files first"],
])("a commit with %s keeps the message", async (_, answer, title, text) => {
  const { answers, takeRequests } = await open();
  await type("Mine");
  answers["changes.commit"] = async () => ok(answer);
  takeRequests();
  await click(button("Commit 2 files"));
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText(new RegExp(text))).toBeTruthy();
  expect(message().value).toBe("Mine");
  expect(takeRequests()).toContain("changes.read");
});

test.each<[string, Committed, string]>([
  ["a hook", { kind: "refused", isHook: true, detail: "lint: unused" }, "A hook in this repository stopped it."],
  ["a signature", { kind: "refused", detail: "error: gpg failed to sign the data" }, "Git could not complete it."],
])("a commit that fails because of %s keeps the message and shows the output", async (_, answer, text) => {
  const { answers } = await open();
  await type("Mine");
  answers["changes.commit"] = async () => ok(answer);
  await click(button("Commit 2 files"));
  expect(dialogTitle()).toBe("The commit was not made");
  const kept = "Your files stay staged and your message is kept.";
  expect(within(dialog()).getByText(`${text} ${kept}`)).toBeTruthy();
  expect(within(dialog()).getByText(answer.kind === "refused" ? answer.detail! : "")).toBeTruthy();
  await click(button("Close", dialog()));
  expect(message().value).toBe("Mine");
});

test("without a name the settings open, and the screen comes back with the message", async () => {
  const { answers } = await open();
  await type("Mine");
  answers["changes.commit"] = async () => ok({ kind: "noIdentity" });
  await click(button("Commit 2 files"));
  expect(dialogTitle()).toBe("Git needs your name and email");
  await confirm("Open settings");
  const settings = screen.getByRole("main", { name: "Repository settings" });
  expect(view().closest("[inert]")).not.toBeNull();
  await click(within(settings).getByRole("button", { name: /^Back/ }));
  expect(view().closest("[inert]")).toBeNull();
  expect(document.activeElement).toBe(button("Back to the graph"));
  expect(message().value).toBe("Mine");
});

test("a commit that nobody saw the end of is not called failed", async () => {
  const { answers } = await open();
  await type("Mine");
  answers["changes.commit"] = async () =>
    refused({ code: "timeout", message: "Git is still at work.", unsettled: true });
  await click(button("Commit 2 files"));
  expect(screen.getByText("The result is not known")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(message().value).toBe("Mine");
});

test("the message stays for its worktree, on the graph and in another repository", async () => {
  const fake = await openPanel(fakeRepository(ordersApi()));
  await click(within(graph()).getByTitle("See the changed files"));
  await type("Half a sentence");
  await click(button("Back to the graph"));
  await fake.focus(null);
  await fake.focus("a");
  await click(within(graph()).getByTitle("See the changed files"));
  expect(message().value).toBe("Half a sentence");
});

test("discarding asks first, and waits until the files are read", async () => {
  const { answers, inputsOf } = await open();
  const review = answers["changes.review"];
  const wait = deferred<void>();
  answers["changes.review"] = async (input) => {
    await wait.promise;
    return review(input);
  };
  await click(button("Discard changes in redact.go"));
  expect(dialogTitle()).toBe("Discard your changes in redact.go?");
  await confirm("Discard changes");
  expect(inputsOf("changes.discard")).toEqual([]);
  wait.resolve();
  await settle();
  await confirm("Discard changes");
  expect(inputsOf("changes.discard")).toMatchObject([
    { pick: { all: [], files: [{ section: "unstaged", path: "internal/log/redact.go" }] } },
  ]);
  expect(screen.getByText("Discarded the changes in redact.go")).toBeTruthy();
  expect(within(view()).queryByRole("region", { name: "Unstaged" })).toBeNull();
});

test("says what a file goes back to, and that a new one is deleted", async () => {
  await open(ordersWith({ ...partialChanges(), untracked: ordersApi().changes.untracked }));
  await click(button("Discard changes in sender.go"));
  expect(dialogTitle()).toBe("Discard unstaged edits in sender.go?");
  await click(button("Cancel", dialog()));
  await click(button("More actions for jitter.go"));
  await choose("Delete file…");
  expect(dialogTitle()).toBe("Delete jitter.go?");
  await confirm("Delete file");
  expect(screen.getByText("Deleted jitter.go")).toBeTruthy();
  expect(rows("Untracked")).toEqual(["docs/retry.mdNew file"]);
});

test("discarding all can take the untracked files too, or become a stash", async () => {
  const { inputsOf } = await open();
  const start = async () => {
    await click(button("More actions for all files"));
    await choose("Discard all unstaged…");
  };
  await start();
  expect(dialogTitle()).toBe("Discard unstaged edits in 1 file?");
  await click(button("stash the changes", dialog()));
  expect(dialogTitle()).toBe("Stash 3 changes");
  await click(button("Cancel", dialog()));
  await start();
  await click(within(dialog()).getByRole("checkbox", { name: /^Also delete 2 untracked files/ }));
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(3);
  await confirm("Discard 3 files");
  expect(inputsOf("changes.discard")).toMatchObject([{ pick: { all: ["unstaged", "untracked"], files: [] } }]);
  expect(screen.getByText("Discarded 3 files")).toBeTruthy();
  expect(within(view()).getByText("2 changed files")).toBeTruthy();
});

test("a file that changed after the review is not discarded, and can be looked at or reviewed again", async () => {
  const { answers, inputsOf } = await open();
  const discard = answers["changes.discard"];
  answers["changes.discard"] = async () => ok({ kind: "moved" });
  await click(button("Discard changes in redact.go"));
  await confirm("Discard changes");
  expect(dialogTitle()).toBe("redact.go changed again");
  await confirm("Open file");
  expect(inputsOf("file.open")).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  await click(button("Discard changes in redact.go"));
  await confirm("Discard changes");
  answers["changes.discard"] = discard;
  await confirm("Review again");
  expect(dialogTitle()).toBe("Discard your changes in redact.go?");
  expect(inputsOf("changes.review")).toHaveLength(3);
  await confirm("Discard changes");
  expect(screen.getByText("Discarded the changes in redact.go")).toBeTruthy();
});

test("a discard that stopped halfway names the files that are missing now", async () => {
  const { answers } = await open();
  answers["changes.discard"] = async () =>
    ok({ kind: "partial", deleted: 1, restored: 0, missing: ["internal/log/redact.go"], left: [], error: offline });
  await click(button("Discard changes in redact.go"));
  await confirm("Discard changes");
  expect(dialogTitle()).toBe("Not all files were discarded");
  expect(dialog().textContent).toContain("Deleted 1 new file.");
  expect(dialog().textContent).toContain("Discard the deletion to bring it back.");
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(1);
});

test("files that only Git still has say why they stay staged", async () => {
  const { answers } = await open();
  answers["changes.unstage"] = async () =>
    ok({ kind: "done", kept: { files: ["internal/webhook/sender.go"], count: 1 } });
  await click(button("More actions for sender.go"));
  await choose("Unstage");
  expect(screen.getByText("sender.go stays staged")).toBeTruthy();
  expect(screen.getByText(/^Only Git still has the staged version of this file\./)).toBeTruthy();
  // The list can be shorter than the number.
  answers["changes.stage"] = async () => ok({ kind: "done", kept: { files: ["a", "b"], count: 1_200 } });
  await click(button("More actions for all files"));
  await choose("Stage all");
  expect(screen.getByText("1,200 files stay staged")).toBeTruthy();
  expect(screen.getByText(/so staging the deletion would lose the staged version\./)).toBeTruthy();
});

test("moving one file by its menu leaves a section that is picked as a whole", async () => {
  await open(ordersWith(manyChanges()));
  await click(box("Select all untracked files"));
  expect(button("Stage 1,204")).toBeTruthy();
  await click(button("More actions for 0a1f.bin"));
  await choose("Stage");
  expect(button("Stage 1,203")).toBeTruthy();
}, 20_000);

test("typing a message draws no file again", async () => {
  const { inputsOf } = await open();
  drawn.rows = 0;
  for (const text of ["M", "Mi", "Mine"]) await type(text);
  expect(message().value).toBe("Mine");
  expect(drawn.rows).toBe(0);
  await click(button("Commit 2 files"));
  expect(inputsOf("changes.commit")).toMatchObject([{ message: "Mine" }]);
  expect(message().value).toBe("");
  expect(drawn.rows).toBeGreaterThan(0);
});

test("behind the settings nothing is read, and no error of it is shown there", async () => {
  const repository = fakeRepository(ordersApi());
  const { answers, takeRequests } = await open(repository);
  await type("Mine");
  const commit = answers["changes.commit"];
  answers["changes.commit"] = async () => ok({ kind: "noIdentity" });
  await click(button("Commit 2 files"));
  await confirm("Open settings");
  answers["changes.commit"] = commit;
  const read = answers["changes.read"];
  answers["changes.read"] = async () => refused({ code: "timeout" });
  takeRequests();
  repository.fingerprint += "!";
  await wait(3_000);
  expect(takeRequests()).not.toContain("changes.read");
  expect(screen.queryByRole("dialog")).toBeNull();
  answers["changes.read"] = read;
  await click(within(screen.getByRole("main", { name: "Repository settings" })).getByRole("button", { name: /^Back/ }));
  expect(takeRequests()).toContain("changes.read");
  await click(button("Commit 2 files"));
  expect(screen.getByText("Committed 2 files")).toBeTruthy();
});

test("files that were checked before an operation began elsewhere are not called selected", async () => {
  const repository = fakeRepository(ordersApi());
  await open(repository);
  await click(box("Select jitter.go"));
  expect(within(view()).getByText("1 selected")).toBeTruthy();
  repository.state = { ...repository.state, operation: { kind: "bisect" } };
  await changeOutside(repository, repository.changes);
  expect(within(view()).queryByText("1 selected")).toBeNull();
  expect(within(view()).getByText("5 changed files")).toBeTruthy();
});

test("another review with as many files is another question, and the focus stays in the dialog", async () => {
  const { answers } = await open();
  const reviewed = deferred<Result<DiscardReview>>();
  answers["changes.review"] = () => reviewed.promise;
  await click(button("More actions for all files"));
  await choose("Discard all unstaged…");
  const first = button("Discard 1 file", dialog());
  first.focus();
  reviewed.resolve(
    ok({ kind: "ready", token: "seen", files: ["other.go"], count: 1, stagedCount: 0, untrackedCount: 0 }),
  );
  await settle();
  expect(button("Discard 1 file", dialog())).not.toBe(first);
  expect(document.activeElement).toBe(button("Cancel", dialog()));
});

test("the files of a problem are named for what they are", async () => {
  const { answers } = await open();
  const list = () => within(dialog()).getByRole("list").getAttribute("aria-label");
  answers["changes.discard"] = async () => ok({ kind: "moved" });
  await click(button("Discard changes in redact.go"));
  await confirm("Discard changes");
  expect(list()).toBe("File that changed");
  await click(button("Cancel", dialog()));
  answers["changes.discard"] = async () =>
    ok({ kind: "partial", deleted: 0, restored: 0, missing: [], left: ["a"], error: offline });
  await click(button("Discard changes in redact.go"));
  await confirm("Discard changes");
  expect(list()).toBe("Files that still have changes");
  await click(button("Close", dialog()));
  answers["changes.stage"] = async () => refused({ code: "dirty_conflict", files: ["a"] });
  await click(button("More actions for jitter.go"));
  await choose("Stage");
  expect(list()).toBe("Files in the way");
});

test("during a merge the screen only shows, and Resolve comes back to it", async () => {
  const repository = fakeRepository(ordersApi());
  const operation = { kind: "merge" as const, target: repository.state.branches[1].commit, conflicts: 3 };
  repository.state = { ...repository.state, operation };
  setChanges(repository, { ...noChanges(), staged: repository.changes.staged });
  await openPanel(repository);
  await click(within(graph()).getByRole("button", { name: "Merge in progress (5 files)" }));
  expect(within(section("Conflicts")).getAllByRole("listitem")).toHaveLength(3);
  expect(rows("Staged")).toHaveLength(2);
  expect(within(view()).queryAllByRole("checkbox")).toHaveLength(0);
  expect(hasButton(/^(More actions|Discard|Stash)/)).toBe(false);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(
    within(view()).getByText("Continue the merge to commit these files. Staging and discarding wait until it ends."),
  ).toBeTruthy();
  await click(button("Resolve"));
  const conflicts = screen.getByRole("main", { name: "Conflicts" });
  expect(view().closest("[inert]")).not.toBeNull();
  await click(within(conflicts).getByRole("button", { name: "Back" }));
  expect(document.activeElement).toBe(button("Resolve"));
});

test("a bisect shows its files and is ended in a terminal", async () => {
  const repository = fakeRepository(detachedOrdersApi());
  repository.state = { ...repository.state, operation: { kind: "bisect" } };
  setChanges(repository, ordersApi().changes);
  await open(repository);
  expect(rows("Unstaged")).toHaveLength(1);
  expect(within(view()).getByText(/^Finish the bisect in a terminal\./)).toBeTruthy();
  expect(hasButton("Resolve")).toBe(false);
});

test("without changes there is only the way back, and a detached HEAD warns before the commit", async () => {
  const repository = ordersWith(ordersApi().changes, detachedOrdersApi());
  await open(repository);
  expect(within(view()).getByText(/^The new commit will not belong to a branch/)).toBeTruthy();
  await changeOutside(repository, noChanges());
  expect(within(view()).getByRole("heading", { name: "No changes" })).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  await click(button("Back to graph"));
  expect(document.activeElement).toBe(graph());
});

test("a list that cannot be read says so and goes back to the graph", async () => {
  const fake = await openPanel(fakeRepository(ordersApi()));
  fake.answers["changes.read"] = async () => refused({ code: "timeout" });
  await click(within(graph()).getByTitle("See the changed files"));
  expect(dialogTitle()).toBe("Could not read the changed files");
  await click(button("Close", dialog()));
  expect(isOpen()).toBe(false);
});

test("each repository keeps a message of its own", async () => {
  const fake = fakeHost({ a: fakeRepository(ordersApi()), b: fakeRepository(ordersApi(), "other-api") });
  render(<App host={fake.host} />);
  await fake.focus("a");
  await click(within(graph()).getByTitle("See the changed files"));
  await type("For a");
  await fake.focus("b");
  // The screen belongs to the workspace that it was opened in.
  expect(isOpen()).toBe(false);
  await click(within(graph()).getByTitle("See the changed files"));
  expect(message().value).toBe("");
  await type("For b");
  await fake.focus("a");
  await click(within(graph()).getByTitle("See the changed files"));
  expect(message().value).toBe("For a");
});

test("files of the same name are told apart by their path", async () => {
  const untracked = ["a/index.ts", "b/index.ts", "c.ts"].map((path) => ({ path, kind: "added" as const }));
  const { inputsOf } = await open(ordersWith({ ...noChanges(), untracked }));
  await click(box("Select b/index.ts"));
  await click(box("Select c.ts"));
  await click(button("Stage 2"));
  expect(inputsOf("changes.stage")).toMatchObject([
    { pick: { files: [{ path: "b/index.ts" }, { path: "c.ts" }], all: [] } },
  ]);
  expect(rows("Untracked")).toEqual(["a/index.tsNew file"]);
});

test("the files are read again when only what is staged changed, and new files are not checked", async () => {
  const repository = fakeRepository(ordersApi());
  const { takeRequests } = await open(repository);
  await click(box("Select all untracked files"));
  const { staged, unstaged, untracked } = repository.changes;
  takeRequests();
  await changeOutside(repository, {
    staged: [...staged, ...unstaged],
    unstaged: [],
    untracked: [...untracked, { path: "later.md", kind: "added" }],
  });
  expect(takeRequests()).toContain("changes.read");
  expect(rows("Staged")).toHaveLength(3);
  expect(box("Select later.md").getAttribute("aria-checked")).toBe("false");
  expect(box("Select all untracked files").getAttribute("aria-checked")).toBe("mixed");
  await click(box("Select all untracked files"));
  await click(box("Select all untracked files"));
  expect(within(view()).getByText("6 changed files")).toBeTruthy();
});

test.each<[string, Result<Staging>, string, RegExp]>([
  ["files that are gone", ok({ kind: "moved" }), "The files changed", /Nothing was staged/],
  [
    "a warning",
    ok({ kind: "done", warning: { ...offline, message: "Git said something." } }),
    "Staged the files",
    /Git said something/,
  ],
  [
    "a timeout",
    refused({ code: "timeout", message: "Git is still at work.", unsettled: true }),
    "The result is not known",
    /Stage may or may not have finished/,
  ],
])("staging that ends with %s tells it in a message and reads the files again", async (_, answer, title, text) => {
  const { answers, takeRequests } = await open();
  answers["changes.stage"] = async () => answer;
  await click(box("Select jitter.go"));
  takeRequests();
  await click(button("Stage 1"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText(text)).toBeTruthy();
  expect(takeRequests()).toContain("changes.read");
});

test("staging that Git refuses names the files, and the checks stay", async () => {
  const { answers } = await open();
  answers["changes.stage"] = async () =>
    refused({ code: "dirty_conflict", message: "Select them too. Nothing was changed.", files: ["a/b"] });
  await click(box("Select jitter.go"));
  await click(button("Stage 1"));
  expect(dialog().textContent).toContain("Select them too.");
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(1);
  await click(button("Close", dialog()));
  expect(box("Select jitter.go").getAttribute("aria-checked")).toBe("true");
});

test("while files are staged, nothing else starts", async () => {
  const { answers, inputsOf } = await open();
  await type("Message");
  const slow = deferred<Result<Staging>>();
  answers["changes.stage"] = () => slow.promise;
  await click(box("Select jitter.go"));
  await click(button("Stage 1"));
  await click(button("Stage 1"));
  await click(button("Commit 2 files"));
  await click(button("Discard changes in redact.go"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(inputsOf("changes.stage")).toHaveLength(1);
  expect(inputsOf("changes.commit")).toEqual([]);
  slow.resolve(ok({ kind: "done" }));
  await settle();
  await click(button("Commit 2 files"));
  expect(inputsOf("changes.commit")).toHaveLength(1);
});

test("an operation that began elsewhere stops each action before the screen knows of it", async () => {
  const { answers } = await open();
  await type("Mine");
  const busy = async () => ok({ kind: "busy" as const });
  Object.assign(answers, { "changes.stage": busy, "changes.commit": busy, "changes.review": busy });
  await click(button("More actions for jitter.go"));
  await choose("Stage");
  const titleOfBusy = dialogTitle();
  await click(button("Close", dialog()));
  await click(button("Commit 2 files"));
  expect(dialogTitle()).toBe(titleOfBusy);
  await click(button("Close", dialog()));
  expect(message().value).toBe("Mine");
  await click(button("Discard changes in redact.go"));
  expect(dialogTitle()).toBe(titleOfBusy);
});

test("a commit that was made although Git failed is told with its warning", async () => {
  const { answers } = await open();
  await type("Mine");
  answers["changes.commit"] = async () =>
    ok({ kind: "done", files: 1, isChanged: true, warning: { ...offline, message: "A hook failed after it." } });
  await click(button("Commit 2 files"));
  expect(screen.getByText("Committed 1 file")).toBeTruthy();
  expect(
    screen.getByText("A hook failed after it. A hook of this repository changed what was committed."),
  ).toBeTruthy();
  expect(message().value).toBe("");
});

test("a commit that fails keeps the message and shows what Git said", async () => {
  const { answers } = await open();
  await type("Mine");
  answers["changes.commit"] = async () => refused({ code: "repo_locked", detail: "index.lock: File exists" });
  await click(button("Commit 2 files"));
  expect(dialogTitle()).toBe("Could not commit");
  expect(within(dialog()).getByText("index.lock: File exists")).toBeTruthy();
  await click(button("Close", dialog()));
  expect(message().value).toBe("Mine");
});

test("the dialog lists what the review has found, not what the screen showed", async () => {
  const { answers, inputsOf } = await open();
  const reviewed = deferred<Result<DiscardReview>>();
  answers["changes.review"] = () => reviewed.promise;
  await click(button("More actions for all files"));
  await choose("Discard all unstaged…");
  expect(button("Discard 1 file", dialog())).toBeTruthy();
  reviewed.resolve(
    ok({ kind: "ready", token: "seen", files: ["a.go", "b.go"], count: 2, stagedCount: 0, untrackedCount: 0 }),
  );
  await settle();
  expect(dialogTitle()).toBe("Discard unstaged edits in 2 files?");
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(2);
  expect(within(dialog()).queryByRole("checkbox")).toBeNull();
  await confirm("Discard 2 files");
  expect(inputsOf("changes.discard")).toMatchObject([{ token: "seen" }]);
  // The files are not those of this token.
  expect(dialogTitle()).toBe("The files changed again");
  expect(within(dialog()).queryByRole("button", { name: "Open file" })).toBeNull();
  expect(button("Review again", dialog())).toBeTruthy();
});

test("the answer of a review without the new files does not confirm their deletion", async () => {
  const { answers, inputsOf } = await open();
  const review = answers["changes.review"];
  await click(button("More actions for all files"));
  await choose("Discard all unstaged…");
  const slow = deferred<void>();
  answers["changes.review"] = async (input) => {
    await slow.promise;
    return review(input);
  };
  await click(within(dialog()).getByRole("checkbox"));
  await wait(500);
  await click(within(dialog()).getByRole("button", { name: /^Discard/ }));
  expect(inputsOf("changes.discard")).toEqual([]);
  // Off and on again: only the last answer counts.
  await click(within(dialog()).getByRole("checkbox"));
  slow.resolve();
  await settle();
  await confirm("Discard 1 file");
  expect(inputsOf("changes.discard")).toMatchObject([{ pick: { all: ["unstaged"], files: [] } }]);
  expect(rows("Untracked")).toHaveLength(2);
});

test("a review that finds nothing, or files in the way, does not ask", async () => {
  const { answers } = await open();
  answers["changes.review"] = async () => ok({ kind: "moved" });
  await click(button("Discard changes in redact.go"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("There is nothing to discard anymore")).toBeTruthy();
  answers["changes.review"] = async () =>
    refused({ code: "dirty_conflict", message: "Move them first. Nothing was discarded.", files: ["a/ig"] });
  await click(button("Discard changes in redact.go"));
  expect(dialog().textContent).toContain("Move them first.");
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(1);
  expect(within(dialog()).queryByRole("button", { name: /^Discard/ })).toBeNull();
});

test("a discard that nobody saw the end of is not called failed", async () => {
  const { answers } = await open();
  answers["changes.discard"] = async () => refused({ code: "timeout", message: "Still at work.", unsettled: true });
  await click(button("Delete jitter.go"));
  await confirm("Delete file");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("The result is not known")).toBeTruthy();
  expect(screen.getByText(/Delete may or may not have finished/)).toBeTruthy();
});

test.each<[string, OperationSummary, RegExp]>([
  ["git am", { kind: "am" }, /^Finish git am in a terminal\./],
  ["conflicts of a stash", { kind: "conflicts", conflicts: 1 }, /^Resolve the conflicts first\./],
])("during %s all files are shown and opened, but not changed", async (_, operation, text) => {
  const repository = fakeRepository(ordersApi());
  repository.state = { ...repository.state, operation };
  setChanges(repository, ordersApi().changes);
  const { inputsOf } = await openPanel(repository);
  await click(within(graph()).getByTitle("See the changed files"));
  expect(["Staged", "Unstaged", "Untracked"].map((name) => rows(name).length)).toEqual([2, 1, 2]);
  expect(within(view()).queryAllByRole("checkbox")).toHaveLength(0);
  expect(hasButton(/^(More actions|Discard|Delete|Stash|Commit)/)).toBe(false);
  expect(within(view()).getByText(text)).toBeTruthy();
  await click(within(section("Unstaged")).getByText("redact.go"));
  expect(inputsOf("file.open")).toEqual([{ workspaceId: "a", path: "internal/log/redact.go" }]);
});

test("copies the path of a file", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await open();
  await click(button("More actions for retry.md"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" })));
  expect(writeText).toHaveBeenCalledWith("docs/retry.md");
  vi.unstubAllGlobals();
});
