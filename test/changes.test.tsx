import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { openPanel, SLOW } from "./realApp";
import { repoWith } from "./repoWorker";

/** The screen of the uncommitted changes and the worker together on a real repository. */

const region = (name: string) => screen.findByRole("region", { name }, SLOW);
const button = (name: string | RegExp) => screen.findByRole("button", { name }, SLOW);
const click = async (name: string | RegExp) => fireEvent.click(await button(name));
const check = async (name: string) => fireEvent.click(await screen.findByRole("checkbox", { name }, SLOW));
/** Waits until the list has been read again and the button of the dialog is on. */
async function confirm(name: string): Promise<void> {
  await waitFor(() => {
    const found = within(screen.getByRole("dialog")).getByRole("button", { name });
    expect(found.getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(found);
  }, SLOW);
}

test("files are staged, committed and discarded from the screen", async () => {
  const repo = repoWith({ "[id].tsx": "1\n", "i.tsx": "1\n", "결제.txt": "1\n" });
  for (const file of ["[id].tsx", "i.tsx", "결제.txt"]) repo.write(file, "2\n");
  repo.write("new.txt", "new\n");
  await openPanel(repo);
  fireEvent.click(screen.getByTitle("See the changed files"));
  await screen.findByText("4 changed files", {}, SLOW);

  await check("Select [id].tsx");
  await check("Select 결제.txt");
  await click("Stage 2");
  await within(await region("Staged")).findByText("[id].tsx", {}, SLOW);
  fireEvent.change(await screen.findByRole("textbox", { name: "Commit message" }), {
    target: { value: "Fix ids\n\n#42 stays" },
  });
  await waitFor(async () => expect((await button("Commit 2 files")).getAttribute("aria-disabled")).toBe("false"), SLOW);
  await click("Commit 2 files");
  await screen.findByText("Committed 2 files", {}, SLOW);
  expect(repo.git("log", "-1", "--format=%B")).toBe("Fix ids\n\n#42 stays");
  expect(repo.git("status", "--porcelain")).toBe("M i.tsx\n?? new.txt");

  await waitFor(async () => {
    fireEvent.click(await button("Discard changes in i.tsx"));
    expect(screen.queryByRole("dialog")).not.toBeNull();
  }, SLOW);
  await confirm("Discard changes");
  await screen.findByText("Discarded the changes in i.tsx", {}, SLOW);
  expect(readFileSync(join(repo.path, "i.tsx"), "utf8")).toBe("1\n");
  await waitFor(async () => {
    fireEvent.click(await button("Delete new.txt"));
    expect(screen.queryByRole("dialog")).not.toBeNull();
  }, SLOW);
  await confirm("Delete file");
  await screen.findByRole("heading", { name: "No changes" }, SLOW);
  expect(existsSync(join(repo.path, "new.txt"))).toBe(false);
}, 60_000);
