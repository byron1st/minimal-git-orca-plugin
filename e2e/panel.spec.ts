import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 380, height: 760 } });

const rows = (page: Page) => page.getByRole("main", { name: "Commit graph" }).getByRole("listitem");

test("the panel shows the graph without requests outside localhost", async ({ page }) => {
  const external: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).hostname !== "localhost") external.push(request.url());
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "orders-api" })).toBeVisible();
  await expect(page.getByText("2 to push, up to date with origin")).toBeVisible();
  await expect(rows(page).first()).toHaveText("Uncommitted changes (5)Stash…");
  await expect(rows(page).nth(1)).toContainText("Retry webhook delivery with backoff");
  expect(external).toEqual([]);
});

test("the view options hide labels and close on a click outside", async ({ page }) => {
  await page.goto("/");
  const release = rows(page).filter({ hasText: "Release 2.3.1" });
  await expect(release).toContainText("origin/main");

  await page.getByRole("button", { name: "Choose visible labels" }).click();
  await page.getByRole("checkbox", { name: "Remote branches" }).click();
  await expect(release).not.toContainText("origin/main");
  await expect(release).toContainText("v2.3.1");
  await page.getByRole("checkbox", { name: "Tags" }).click();
  await expect(release).not.toContainText("v2.3.1");

  await page.getByRole("heading", { name: "orders-api" }).click();
  await expect(page.getByRole("checkbox", { name: "Tags" })).toBeHidden();
});

test("a narrow sidebar shows one label and the number of the others", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/");
  const release = rows(page).filter({ hasText: "Release 2.3.1" });
  await expect(release).toContainText("main+2");
  const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflows).toBe(false);
});

test("a narrow sidebar has icons at the top, so that the branch and its counts can be read", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/");
  for (const text of ["feature/webhook-retry", "2 to push, up to date with origin"]) {
    const element = page.locator(".branch-text").getByText(text);
    await expect(element).toBeVisible();
    expect(await element.evaluate(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)).toBe(0);
  }
  const isIcon = async (name: string) => {
    const icon = page.getByRole("button", { name, exact: true });
    expect(await icon.boundingBox()).toMatchObject({ width: 28, height: 28 });
    await expect(icon).toHaveCSS("border-top-width", "0px");
  };
  await isIcon("Update");
  await isIcon("Push");
  await page.goto("/?scenario=detached");
  await isIcon("Create branch…");
  await expect(page.getByText("Detached at 2e91c05")).toBeVisible();
});

test("10,000 commits scroll to the end with few rows in the page", async ({ page }) => {
  await page.goto("/?scenario=large");
  const graph = page.getByRole("main", { name: "Commit graph" });
  await expect(rows(page).first()).toBeVisible();

  let mostRows = 0;
  await expect(async () => {
    await graph.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    mostRows = Math.max(mostRows, await rows(page).count());
    // The first commit has the last row: 10,000 commits and the uncommitted changes.
    await expect(rows(page).last()).toHaveAttribute("aria-posinset", "10001", { timeout: 50 });
  }).toPass({ timeout: 20_000, intervals: [20] });

  await expect(rows(page).last()).toBeInViewport();
  expect(mostRows).toBeGreaterThan(10);
  expect(mostRows).toBeLessThan(50);
});

test("the rows and lines stay in place in the middle of the graph and fill a taller panel", async ({ page }) => {
  await page.goto("/?scenario=large");
  const graph = page.getByRole("main", { name: "Commit graph" });
  await expect(rows(page).first()).toBeVisible();
  await graph.evaluate((element) => element.scrollTo(0, 150 * 44));

  const row = graph.locator('[aria-posinset="151"]');
  await expect(row).toBeVisible();
  const top = (await graph.boundingBox())!.y;
  expect((await row.boundingBox())!.y).toBeCloseTo(top, 0);
  // Every row has its dot at half its height.
  const middles = await rows(page).evaluateAll((items) =>
    items.map((item) => item.getBoundingClientRect()).map(({ top, height }) => Math.round(top + height / 2)),
  );
  const dots = await graph
    .locator("svg.graph-lines > circle")
    .evaluateAll((circles) =>
      circles.map((circle) => circle.getBoundingClientRect()).map(({ top, height }) => Math.round(top + height / 2)),
    );
  expect(dots).toEqual(middles);

  await page.setViewportSize({ width: 380, height: 1500 });
  await expect
    .poll(async () => {
      const last = (await rows(page).last().boundingBox())!;
      return last.y + last.height;
    })
    .toBeGreaterThanOrEqual(1500);
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("search finds a commit far below the loaded ones and scrolls to it", async ({ page }) => {
  await page.goto("/?scenario=large");
  await button(page, "Find commits").click();
  await page.getByRole("textbox", { name: "Find commits" }).fill("older change 6789");
  await expect(page.getByText("1 of 1")).toBeVisible();
  const row = rows(page).filter({ hasText: "Older change 6789" });
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect(row.locator("mark")).toHaveText("Older change 6789");

  await page.getByRole("textbox", { name: "Find commits" }).fill("order");
  await expect(page.getByText("1 of 5")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByText("2 of 5")).toBeVisible();
  await expect(rows(page).filter({ hasText: "Round order totals once" })).toBeInViewport({ ratio: 1 });
});

test("the details keep the commit in view, copy its hash and lead to its parent", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const row = rows(page).filter({ hasText: "Cache product lookups" });
  await row.click();
  const details = page.getByRole("region", { name: "Commit details" });
  await expect(details).toContainText("1 file changed");
  await expect(row).toBeInViewport({ ratio: 1 });
  await button(page, "Copy full hash").click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("d7719ab".padEnd(40, "0"));

  await button(page, "62cc0e4").click();
  await expect(details.getByRole("heading", { level: 2 })).toHaveText("Add the order export endpoint");
  await expect(rows(page).filter({ hasText: "Add the order export endpoint" })).toBeInViewport({ ratio: 1 });
  await button(page, "Close details").click();
  await expect(details).toBeHidden();
});

test("a hash that cannot be copied is left selected", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto("/");
  await rows(page).filter({ hasText: "Release 2.3.1" }).click();
  await button(page, "Copy full hash").click();
  await expect(page.getByText("The hash is selected")).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("e64f7d8".padEnd(40, "0"));
});

test("a refresh shows how the tags compare, and which remote failed", async ({ page }) => {
  await page.goto("/?scenario=fetch-partial");
  const tagged = rows(page).filter({ hasText: "v2.3.0" });
  await expect(tagged).toContainText("v2.3.0?");
  await button(page, "Fetch all remotes").click();
  await expect(tagged).toContainText("v2.3.0differs");
  const toast = page.getByRole("status").filter({ hasText: "Could not fetch mirror" });
  await expect(toast).toContainText("origin is up to date. mirror refused the sign-in on this machine.");
  await toast.getByText("Git output").click();
  await expect(toast).toContainText("Permission denied (publickey)");
  await button(page, "Dismiss").click();
  await expect(toast).toBeHidden();
});

test("an unreachable host shows a command to copy and a button to try again", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/?scenario=unreachable");
  const heading = page.getByRole("heading", { name: "Could not reach build-01" });
  await expect(heading).toBeVisible();
  await expect(page.getByRole("banner")).toContainText("build-01");
  await expect(page.getByText("ssh -o BatchMode=yes build-01 true")).toBeInViewport({ ratio: 1 });
  await button(page, "Copy command").click();
  await expect(page.getByText("Copied")).toBeAttached();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ssh -o BatchMode=yes build-01 true");
  await button(page, "Try again").click();
  await expect(heading).toBeVisible();
  // The new screen, not the one before.
  await expect(page.getByText("Copied")).toBeHidden();
});

const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
/** With separate steps for the mouse button, because on macOS the menu opens while it is down. */
async function rightClick(page: Page, title: string) {
  await page.getByTitle(title, { exact: true }).hover();
  await page.mouse.down({ button: "right" });
  await page.mouse.up({ button: "right" });
}

test("the keyboard alone creates a branch and gets back to its row", async ({ page }) => {
  await page.goto("/");
  const target = row(page, "Page orders by cursor").getByRole("button");
  await target.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menuItem(page, "Create branch…")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(target).toBeFocused();

  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(menuItem(page, "Create branch…")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Create branch" })).toBeVisible();
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("develop");
  await expect(page.getByText("A branch named develop already exists.")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.type("-2");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(target).toBeFocused();
  await expect(row(page, "Page orders by cursor")).toContainText("develop-2");
});

test("the menus open in the window, and close on a click outside", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 560 });
  await page.goto("/");
  for (const title of ["Checked out here: feature/webhook-retry", "Local branch: hotfix/mask-tokens"]) {
    await rightClick(page, title);
    const box = (await page.getByRole("menu").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(272);
    expect(box.y + box.height).toBeLessThanOrEqual(552);
    await page.getByRole("heading", { name: "orders-api" }).click();
    await expect(page.getByRole("menu")).toBeHidden();
  }
});

/** A dialog ignores clicks that come sooner than a person can have read it. */
async function confirm(page: Page, name: string) {
  await expect(button(page, name)).toBeVisible();
  await page.waitForTimeout(600);
  await button(page, name).click();
}

test("a double click does not confirm what the dialog says only after the first click", async ({ page }) => {
  // The tag is in view: scrolling to it would close its menu.
  await page.setViewportSize({ width: 380, height: 840 });
  await page.goto("/");
  const label = page.getByTitle(/^Tag.*: v2\.3\.0$/);
  await label.click({ button: "right" });
  await menuItem(page, "Delete…").click();
  await page.getByRole("radio", { name: /^Both/ }).check();
  await page.waitForTimeout(600);
  await button(page, "Delete tag").dblclick({ delay: 40 });
  await expect(page.getByRole("alert")).toContainText("not the same as here");
  // Neither does another one in the same place right after that.
  await button(page, "Delete tag").click();
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(label).toBeVisible();
  await confirm(page, "Delete tag");
  await expect(label).toBeHidden();
});

test("holding Enter on Delete… stops at the confirmation", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Delete…").click();
  await button(page, "Delete…").focus();
  // Playwright marks every further `down` as a repeat.
  for (let index = 0; index < 5; index++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  const dialog = page.getByRole("dialog", { name: "1 commit is only on this branch" });
  await expect(dialog).toBeVisible();
  await expect(row(page, "Mask tokens in request logs")).toBeVisible();
});

test("commits that only the remote branch has are listed before it goes", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: develop");
  await menuItem(page, "Delete…").click();
  await confirm(page, "Delete…");
  await expect(page.getByText("Deleted develop")).toBeVisible();
  await rightClick(page, "Remote branch: origin/develop");
  await menuItem(page, "Delete from origin…").click();
  await confirm(page, "Delete from origin");
  await expect(page.getByRole("dialog")).toContainText("Only on origin/develop");
  await confirm(page, "Delete from origin");
  await expect(page.getByTitle("Remote branch: origin/develop")).toBeHidden();
});

test("deleting a branch shows the commits that only it has", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Delete…").click();
  await confirm(page, "Delete…");
  const dialog = page.getByRole("dialog", { name: "1 commit is only on this branch" });
  await expect(dialog).toContainText("Mask tokens in request logs");
  await expect(button(page, "Cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(row(page, "Mask tokens in request logs")).toBeVisible();

  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Delete…").click();
  await confirm(page, "Delete…");
  await confirm(page, "Delete branch and commit");
  await expect(page.getByText("Deleted hotfix/mask-tokens")).toBeVisible();
  await expect(row(page, "Mask tokens in request logs")).toBeHidden();
});

test("a remote branch that changed in the meantime is reviewed again before it is deleted", async ({ page }) => {
  await page.goto("/?scenario=lease-stale");
  await rightClick(page, "Remote branch: origin/feature/webhook-retry");
  await menuItem(page, "Delete from origin…").click();
  await confirm(page, "Delete from origin");
  await expect(page.getByRole("dialog", { name: "origin changed while you were reviewing" })).toBeVisible();
  await confirm(page, "Review again");
  await expect(page.getByRole("dialog", { name: "Delete this branch from origin?" })).toBeVisible();
  await confirm(page, "Delete from origin");
  await expect(page.getByText("Deleted feature/webhook-retry from origin")).toBeVisible();
  await expect(page.getByTitle("Remote branch: origin/feature/webhook-retry")).toBeHidden();
});

test("the details make a tag, and delete it from the menu of its label", async ({ page }) => {
  await page.goto("/");
  await row(page, "Page orders by cursor").click();
  await button(page, "Tag…").click();
  await page.getByLabel("Name").fill("v3");
  await page.getByLabel("Message (optional)").fill("Third");
  await button(page, "Create").click();
  const details = page.getByRole("region", { name: "Commit details" });
  await expect(details).toContainText("v3");
  await button(page, "More actions for v3").click();
  await menuItem(page, "Delete…").click();
  await confirm(page, "Delete tag");
  await expect(details).not.toContainText("v3");
});

test("a branch is renamed, and then deleted from the remote and here", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: develop");
  await menuItem(page, "Rename…").click();
  await expect(page.getByRole("dialog", { name: "Rename develop" })).toContainText("origin/develop keeps its name");
  await page.getByLabel("New name").fill("trunk");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Renamed develop to trunk")).toBeVisible();
  await expect(page.getByTitle("Remote branch: origin/develop")).toBeVisible();

  await rightClick(page, "Local branch: trunk");
  await menuItem(page, "Rename…").click();
  await page.getByLabel("New name").fill("develop");
  await button(page, "Rename").click();
  await rightClick(page, "Local branch: develop");
  await menuItem(page, "Delete…").click();
  await page.getByRole("radio", { name: /^Both/ }).check();
  await confirm(page, "Delete…");
  await confirm(page, "Delete from origin and here");
  await expect(page.getByText("Deleted develop here and from origin")).toBeVisible();
  await expect(page.getByTitle("Local branch: develop")).toBeHidden();
  await expect(page.getByTitle("Remote branch: origin/develop")).toBeHidden();
});

test("a branch that is not checked out is pushed from its menu, and the current one from the top", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await page.getByRole("menuitem", { name: "Push to origin" }).click();
  await expect(page.getByText("Pushed hotfix/mask-tokens to origin")).toBeVisible();
  await expect(row(page, "Mask tokens in request logs")).not.toContainText("↑1");
  await button(page, "Push").click();
  await expect(page.getByText("Pushed feature/webhook-retry to origin")).toBeVisible();
  await expect(page.getByText("Up to date with origin")).toBeVisible();
});

test("a force push needs a review, and another one after someone else has pushed", async ({ page }) => {
  await page.goto("/?scenario=push-lease-stale");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await page.getByRole("menuitem", { name: "Push to origin" }).click();
  const review = page.getByRole("dialog", { name: "Replace the remote branch with yours?" });
  // The second click of a double click must not confirm what the first one brings up.
  await expect(button(page, "Review force push…")).toBeVisible();
  await page.waitForTimeout(600);
  await button(page, "Review force push…").dblclick({ delay: 40 });
  await expect(review).toContainText("2 commits to remove from origin");
  await button(page, "Replace 2 commits").click();
  await page.waitForTimeout(300);
  await expect(review).toBeVisible();
  await confirm(page, "Replace 2 commits");
  await expect(page.getByRole("dialog", { name: "origin changed while you were reviewing" })).toBeVisible();
  await confirm(page, "Review again");
  await expect(review).toBeVisible();
  await confirm(page, "Replace 2 commits");
  await expect(page.getByText("Pushed hotfix/mask-tokens to origin")).toBeVisible();
});

test("a new tag is made and pushed to the chosen remote", async ({ page }) => {
  await page.goto("/?scenario=two-remotes");
  await row(page, "Page orders by cursor").click();
  await button(page, "Tag…").click();
  await page.getByLabel("Name").fill("v3");
  await page.getByLabel("Remote to push to").selectOption("fork");
  await button(page, "Create and push").click();
  await expect(page.getByText("Pushed v3 to fork")).toBeVisible();
});

test("a push that the server refuses shows its message and offers no force push", async ({ page }) => {
  await page.goto("/?scenario=push-protected");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await page.getByRole("menuitem", { name: "Push to origin" }).click();
  const dialog = page.getByRole("dialog", { name: "origin did not accept the push to hotfix/mask-tokens" });
  await expect(dialog.getByText(/GH006: Protected branch update failed/)).toBeVisible();
  await expect(dialog.getByRole("button")).toHaveText(["Close"]);
});

test("a switch goes to a branch, to a remote branch and to a new branch", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Switch to this branch").click();
  await expect(page.getByText("Switched to hotfix/mask-tokens")).toBeVisible();
  await expect(row(page, "Mask tokens in request logs").getByTitle(/^Checked out here/)).toBeVisible();
  await rightClick(page, "Remote branch: origin/main");
  await page.getByRole("menuitem", { name: /^Switch to this branch/ }).click();
  await expect(page.getByText("Switched to main")).toBeVisible();
  await row(page, "Page orders by cursor").click();
  await button(page, "Branch…").click();
  await page.getByLabel("Name").fill("feature/pages");
  await button(page, "Create and switch").click();
  await expect(page.getByText("Created and switched to feature/pages")).toBeVisible();
  await expect(button(page, "Update")).toHaveAttribute("title", "It has no upstream branch");
});

test("a double click on Check out tag… does not confirm the warning", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "Tag, remote not read yet: v2.3.1");
  await menuItem(page, "Check out tag…").dblclick({ delay: 40 });
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog", { name: "Check out v2.3.1 without a branch?" })).toBeVisible();
  await confirm(page, "Check out");
  await expect(page.getByText("Detached at e64f7d8")).toBeVisible();
  await expect(button(page, "Create branch…")).toBeVisible();
});

test("files in the way of a switch are listed, and the branch stays", async ({ page }) => {
  await page.goto("/?scenario=dirty");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Switch to this branch").click();
  const dialog = page.getByRole("dialog", { name: "Your changes conflict with hotfix/mask-tokens" });
  await expect(dialog.getByRole("listitem")).toHaveText(["internal/webhook/sender.go", "internal/log/redact.go"]);
  await expect(dialog.getByRole("button", { name: "Stash changes…" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTitle("Checked out here: feature/webhook-retry")).toBeVisible();
});

test("a branch is updated from its menu, and one with its own commits is explained", async ({ page }) => {
  await page.goto("/?scenario=behind");
  await rightClick(page, "Local branch: develop");
  await page.getByRole("menuitem", { name: /^Update from origin/ }).click();
  await expect(page.getByText("Updated develop from origin")).toBeVisible();
  await expect(row(page, "Merge branch").getByTitle("Local branch: develop")).toBeVisible();
  await page.goto("/?scenario=update-diverged");
  await button(page, "Update").click();
  const dialog = page.getByRole("dialog", { name: "feature/webhook-retry has its own commits" });
  await expect(dialog.getByRole("button")).toHaveText(["Cancel", "Rebase…", "Merge…"]);
});

test("the label of a worktree opens its workspace, and the panel follows", async ({ page }) => {
  await page.goto("/");
  await page.getByTitle("In another worktree: fix/order-total").click();
  await expect(page.getByText("/code/orders-api-totals")).toBeVisible();
  await button(page, "Open workspace").click();
  await expect(page.getByTitle("Checked out here: fix/order-total")).toBeVisible();
  await expect(page.getByTitle("In another worktree: feature/webhook-retry")).toBeVisible();
  await expect(page.getByRole("dialog")).toBeHidden();
});

test("a branch of another worktree asks to go there, and tells the path when Orca does not know it", async ({
  page,
}) => {
  await page.goto("/?scenario=worktree-unlisted");
  await rightClick(page, "In another worktree: fix/order-total");
  await page.getByRole("menuitem", { name: /^Switch to this branch/ }).click();
  await expect(page.getByRole("dialog", { name: "fix/order-total is open in another worktree" })).toBeVisible();
  await confirm(page, "Open workspace");
  const dialog = page.getByRole("dialog", { name: "Orca has no workspace for this worktree" });
  await expect(dialog.getByText("/code/orders-api-totals")).toBeVisible();
});

const settingsOf = async (page: Page, scenario = "") => {
  await page.goto(`/?scenario=${scenario}`);
  await page.getByRole("button", { name: "Repository settings" }).click();
  await expect(page.getByRole("heading", { name: "Upstream branches" })).toBeVisible();
};

test("the settings cover the graph, which keeps its place", async ({ page }) => {
  await page.goto("/?scenario=large");
  const graph = page.getByRole("main", { name: "Commit graph" });
  await expect(rows(page).first()).toBeVisible();
  await graph.evaluate((element) => (element.scrollTop = 2_000));
  await page.getByRole("button", { name: "Repository settings" }).click();
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeFocused();
  // Nothing behind the screen can be reached.
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.closest(".screen") === null)).toBe(true);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  expect(await graph.evaluate((element) => element.scrollTop)).toBe(2_000);
  await expect(page.getByRole("button", { name: "Repository settings" })).toBeFocused();
});

test("a setting is typed, saved with Enter and removed again", async ({ page }) => {
  await settingsOf(page);
  const name = page.getByLabel("Name", { exact: true });
  await name.fill("Mina at work");
  await expect(page.getByText("Not saved yet")).toBeVisible();
  await name.press("Enter");
  await expect(page.getByText("Not saved yet")).toBeHidden();
  const user = page.getByRole("region", { name: "User" });
  await expect(user.getByText("Set in this repository")).toHaveCount(2);
  await user.getByRole("button", { name: "Use the inherited value" }).first().click();
  await expect(name).toHaveValue("");
  await expect(name).toHaveAttribute("placeholder", "Mina Park");
  await page.getByRole("switch", { name: "Sign commits" }).click();
  await expect(page.getByRole("switch", { name: "Sign commits" })).not.toBeChecked();
});

test("a remote is added, renamed and removed, and the graph follows", async ({ page }) => {
  await settingsOf(page);
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await dialog.getByLabel("Name").fill("fork");
  await dialog.getByLabel("URL").fill("https://mina:s3cret@git.example/fork.git");
  await dialog.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("https://***@git.example/fork.git")).toBeVisible();
  expect(await page.content()).not.toContain("s3cret");
  await page.getByRole("button", { name: "Edit origin" }).click();
  await dialog.getByLabel("Name").fill("upstream");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByLabel("Upstream of develop", { exact: true })).toHaveValue("upstream/develop");
  await page.getByRole("button", { name: "Remove upstream" }).click();
  await expect(dialog).toContainText("4 local branches lose their upstream.");
  // A dialog ignores the end of a double click on what opened it.
  await page.waitForTimeout(550);
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(rows(page).filter({ hasText: "Release 2.3.1" })).not.toContainText("upstream/main");
});

test("the hints about a missing remote and upstream lead to their sections", async ({ page }) => {
  await page.goto("/?scenario=no-remote");
  await page.getByRole("button", { name: "Push", exact: true }).click();
  // As above.
  await page.waitForTimeout(550);
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.getByRole("heading", { name: "Remotes" })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Remotes" })).toBeInViewport();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Set upstream" }).click();
  await expect(page.getByRole("heading", { name: "Upstream branches" })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Upstream branches" })).toBeInViewport();
});

test("an upstream is picked from the remote branches", async ({ page }) => {
  await settingsOf(page);
  const select = page.getByLabel("Upstream of fix/order-total");
  await expect(select.locator("option")).toHaveCount(1);
  await select.focus();
  await select.selectOption("origin/develop");
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue("origin/develop");
});

test("settings that cannot change here are locked and say why", async ({ page }) => {
  await settingsOf(page, "settings-read-only");
  await expect(page.getByLabel("Email")).toHaveJSProperty("readOnly", true);
  await expect(page.getByText(/^Set in \/home.*read-only here$/).first()).toBeVisible();
  await expect(page.getByText("Set for this worktree alone, read-only here")).toBeVisible();
  await expect(page.getByLabel("Format")).toBeDisabled();
  await page.getByRole("switch", { name: "Sign commits" }).click({ force: true });
  await expect(page.getByRole("switch", { name: "Sign commits" })).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Edit shared" })).toHaveCount(0);
});

test("the settings fit in a narrow sidebar, also with long names", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 560 });
  await settingsOf(page, "settings-long");
  await expect(page.getByLabel("Upstream of lost")).toHaveText(/\(gone\)$/);
  await expect(page.getByLabel("Upstream of local")).toHaveText(/develop \(local\)$/);
  const body = page.locator(".settings-body");
  expect(await body.evaluate(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)).toBe(0);
});

const tab = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Views" }).getByRole("button", { name, exact: true });

test("the graph keeps its place and its details behind the lists, out of reach", async ({ page }) => {
  await page.goto("/?scenario=large");
  const graph = page.locator(".graph");
  await expect(rows(page).first()).toBeVisible();
  await graph.evaluate((element) => element.scrollTo(0, 3000));
  await rows(page).filter({ hasText: "Older change 60" }).getByRole("button").click();
  await expect(page.getByRole("region", { name: "Commit details" })).toBeVisible();
  const before = await graph.evaluate(({ scrollTop }) => scrollTop);
  expect(before).toBeGreaterThan(1000);

  await tab(page, "Branches").click();
  await expect(page.getByRole("main", { name: "Commit graph" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Commit details" })).toHaveCount(0);
  await tab(page, "Stashes").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Filter branches")).toBeFocused();
  await tab(page, "Tags").click();
  await tab(page, "Graph").click();
  expect(await graph.evaluate(({ scrollTop }) => scrollTop)).toBe(before);
  await expect(page.getByRole("region", { name: "Commit details" })).toBeVisible();
});

test("a tag leads to its commit in the graph from its row and from its menu", async ({ page }) => {
  await page.goto("/?scenario=refs");
  const graph = page.getByRole("main", { name: "Commit graph" });
  await tab(page, "Tags").click();
  await page.getByRole("button", { name: "Show v2.2.0 in the graph" }).click();
  await expect(rows(page).filter({ hasText: "Release 2.2.0" })).toBeInViewport({ ratio: 1 });
  await expect(graph).toBeFocused();

  await tab(page, "Branches").click();
  await page.getByRole("button", { name: "More actions for develop", exact: true }).click();
  await page.getByRole("menuitem", { name: "Show in graph" }).click();
  await expect(rows(page).filter({ hasText: "into develop" })).toBeInViewport({ ratio: 1 });
  await expect(graph).toBeFocused();
});

test("hundreds of branches scroll and filter with few rows in the page", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/?scenario=settings-long");
  await tab(page, "Branches").click();
  const list = page.getByRole("main", { name: "Branches" });
  const items = list.getByRole("listitem");
  await expect(list.getByRole("button", { name: "Local 308" })).toBeVisible();
  expect(await items.count()).toBeLessThan(50);
  await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect(page.getByRole("button", { name: "Show origin/main in the graph" })).toBeInViewport();
  expect(await items.count()).toBeLessThan(50);
  expect(await list.evaluate(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)).toBe(0);
  // The heights that the script counts with are those of the styles.
  const bottom = await list.evaluate(({ scrollHeight }) => scrollHeight);
  expect(bottom).toBe(28 + 308 * 44 + 8 + 28 + 3 * 44 + 8);

  await page.getByLabel("Filter branches").fill("-299");
  await expect(items).toHaveCount(1);
  await expect(items).toBeInViewport();
});

test("a branch is pushed from its row, which is an icon in a narrow sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/?scenario=refs");
  await tab(page, "Branches").click();
  const push = page.getByRole("button", { name: "Push fix/order-total" });
  expect(await push.boundingBox()).toMatchObject({ width: 28, height: 28 });
  await push.click();
  await expect(page.getByText(/^Pushed fix\/order-total to origin/)).toBeVisible();
  await expect(push).toHaveCount(0);
});

test("the filter of a list is typed in Korean, and Escape clears it only after the composition", async ({ page }) => {
  await page.goto("/?scenario=refs");
  await tab(page, "Tags").click();
  const filter = page.getByLabel("Filter tags");
  await filter.focus();
  const keyboard = await page.context().newCDPSession(page);
  await keyboard.send("Input.imeSetComposition", { text: "수", selectionStart: 1, selectionEnd: 1 });
  await expect(filter).toHaveValue("수");
  await page.keyboard.press("Escape");
  await expect(filter).toHaveValue("수");
  await page.keyboard.insertText("수정");
  await expect(filter).toHaveValue("수정");
  await expect(page.getByText("No tags match this filter.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(filter).toBeFocused();
});

test("a scrolled list starts at its top when it is filtered, and stays filled when a section closes", async ({
  page,
}) => {
  await page.goto("/?scenario=settings-long");
  await tab(page, "Branches").click();
  const list = page.getByRole("main", { name: "Branches" });
  const top = () => list.evaluate(({ scrollTop }) => scrollTop);
  await list.evaluate((element) => element.scrollTo(0, 6000));
  await expect.poll(top).toBe(6000);
  // Still more rows than fit, so the browser alone would not scroll.
  await page.getByLabel("Filter branches").fill("name");
  await expect.poll(top).toBe(0);
  await expect(list.getByRole("listitem").first()).toBeInViewport();

  await page.getByLabel("Filter branches").press("Escape");
  await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await page.getByRole("button", { name: "origin 3" }).click();
  await expect(list.getByRole("listitem").last()).toHaveAttribute("aria-posinset", "308");
  await expect(list.getByRole("listitem").last()).toBeInViewport({ ratio: 1 });
});

test("a menu or dialog of a list gives the focus back to what opened it", async ({ page }) => {
  await page.goto("/?scenario=refs");
  await tab(page, "Branches").click();
  const more = page.getByRole("button", { name: "More actions for main", exact: true });
  await more.click();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(more).toBeFocused();

  const show = page.getByRole("button", { name: "Show main in the graph" });
  await show.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Show in graph" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(show).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main", { name: "Commit graph" })).toBeFocused();
});

test("the list takes the focus when an action removes what had it", async ({ page }) => {
  await page.goto("/?scenario=refs");
  await tab(page, "Branches").click();
  const list = page.getByRole("main", { name: "Branches" });
  await page.getByRole("button", { name: "Push fix/order-total" }).press("Enter");
  await expect(page.getByRole("button", { name: "Push fix/order-total" })).toHaveCount(0);
  await expect(list).toBeFocused();

  await page.getByRole("button", { name: "More actions for main", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "Rename…" }).press("Enter");
  await page.getByRole("dialog").getByRole("textbox").fill("trunk");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Show trunk in the graph" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(list).toBeFocused();
});

test("another worktree that is opened from a list shows its list, still filtered", async ({ page }) => {
  await page.goto("/?scenario=refs");
  await tab(page, "Branches").click();
  await page.getByLabel("Filter branches").fill("order");
  await page.getByRole("button", { name: "More actions for fix/order-total" }).click();
  await page.getByRole("menuitem", { name: "Switch to this branch" }).click();
  await confirm(page, "Open workspace");
  await expect(page.locator(".branch-text")).toContainText("fix/order-total");
  await expect(tab(page, "Branches")).toHaveAttribute("aria-current", "page");
  await expect(page.getByLabel("Filter branches")).toHaveValue("order");
  // It is the current branch now.
  await expect(page.getByRole("main", { name: "Branches" }).getByRole("listitem")).toHaveText(
    /^fix\/order-totalNot on/,
  );
});

test("a merge in progress shows the strip and the conflict screen", async ({ page }) => {
  await page.goto("/?scenario=merging");
  await expect(page.getByRole("status")).toContainText("Merging develop");
  await expect(page.getByRole("button", { name: "Update" })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByRole("heading", { name: "Merging develop into feature/webhook-retry" })).toBeVisible();
  await expect(page.getByRole("button", { name: /webhooks\.md.*Deleted on develop$/ })).toBeVisible();
  await expect(page.getByText(/ours|theirs/i)).toHaveCount(0);
  await page.getByRole("button", { name: "Abort…" }).click();
  await expect(page.getByRole("dialog", { name: "Abort the merge?" })).toContainText(
    "If this merge started with uncommitted changes, some of them may not come back.",
  );
});

test("the stashes tab lists a stash and asks before deleting it", async ({ page }) => {
  await page.goto("/?scenario=stashes");
  await tab(page, "Stashes").click();
  await expect(page.getByRole("main", { name: "Stashes" })).toBeVisible();
  await expect(page.getByText(/shares these stashes/)).toBeVisible();
  await page.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Create branch from stash…" }).click();
  await expect(page.getByRole("dialog")).toContainText("A stash that applies cleanly is then deleted.");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await expect(page.getByRole("dialog", { name: "Delete this stash?" })).toBeVisible();
});

test("cherry-pick is offered from a commit menu", async ({ page }) => {
  await page.goto("/");
  await rows(page).filter({ hasText: "Add delivery attempt table" }).getByRole("button").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Cherry-pick…" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Cherry-pick…" }).click();
  await expect(page.getByRole("dialog")).toContainText("Cherry-pick onto");
});

test("a merge from a branch menu finishes, and uncommitted changes can be stashed", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "In another worktree: fix/order-total");
  await page.getByRole("menuitem", { name: "Merge into current branch…" }).click();
  await expect(page.getByRole("dialog", { name: "Merge fix/order-total into feature/webhook-retry?" })).toBeVisible();
  await confirm(page, "Merge");
  await expect(page.getByText("Merged fix/order-total")).toBeVisible();

  await button(page, "Stash…").click();
  await expect(page.getByRole("dialog", { name: "Stash 3 changes" })).toBeVisible();
  await page.getByRole("checkbox", { name: /^Include 2 untracked files/ }).check();
  await expect(page.getByRole("dialog", { name: "Stash 5 changes" })).toBeVisible();
  await confirm(page, "Stash");
  await expect(page.getByText("Stashed the changes")).toBeVisible();
});

test("the last conflict can be marked resolved and the merge continued", async ({ page }) => {
  await page.goto("/?scenario=merging");
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByRole("heading", { name: "Merge in progress" })).toBeVisible();
  const next = page.getByRole("button", { name: "Continue merge" });
  await expect(next).toHaveAttribute("aria-disabled", "true");
  for (const file of ["internal/webhook/sender.go", "docs/webhooks.md", "assets/flow.png"]) {
    await page.getByRole("button", { name: `Mark ${file} resolved` }).click();
  }
  await expect(page.getByRole("heading", { name: "Resolved 5" })).toBeVisible();
  await next.click();
  await expect(page.getByText("Merged develop")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);
});

test("rebase is offered from a branch menu", async ({ page }) => {
  await page.goto("/");
  await rightClick(page, "In another worktree: fix/order-total");
  await page.getByRole("menuitem", { name: "Rebase current branch onto this…" }).click();
  await expect(page.getByRole("dialog", { name: "Rebase feature/webhook-retry onto fix/order-total?" })).toBeVisible();
  await confirm(page, "Rebase");
  await expect(page.getByText("Rebased 4 commits onto fix/order-total")).toBeVisible();
});

test("cherry-pick and revert finish from a commit menu", async ({ page }) => {
  await page.goto("/");
  await rows(page).filter({ hasText: "Add delivery attempt table" }).getByRole("button").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Cherry-pick…" }).click();
  await expect(page.getByRole("dialog", { name: "Cherry-pick onto feature/webhook-retry?" })).toBeVisible();
  await confirm(page, "Cherry-pick");
  await expect(page.getByText("Cherry-picked 41d0b7a")).toBeVisible();

  await rows(page).filter({ hasText: "Add delivery attempt table" }).getByRole("button").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert…" }).click();
  await expect(page.getByRole("dialog", { name: "Revert 41d0b7a?" })).toBeVisible();
  await confirm(page, "Revert");
  await expect(page.getByText("Reverted 41d0b7a")).toBeVisible();
});

test("a merge in progress can be aborted, and a stash can be applied", async ({ page }) => {
  await page.goto("/?scenario=merging");
  await page.getByRole("button", { name: "Resolve" }).click();
  await page.getByRole("button", { name: "Abort…" }).click();
  await expect(page.getByRole("dialog", { name: "Abort the merge?" })).toBeVisible();
  await confirm(page, "Abort merge");
  await expect(page.getByText("Aborted the merge")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);

  await page.goto("/?scenario=stashes");
  await tab(page, "Stashes").click();
  await page.getByRole("button", { name: /^WIP on / }).click();
  await page.getByRole("main", { name: "Stashes" }).getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Applied the stash")).toBeVisible();
});

test("files in the way of a switch offer a stash, and a diverged update offers a merge", async ({ page }) => {
  await page.goto("/?scenario=dirty");
  await rightClick(page, "Local branch: hotfix/mask-tokens");
  await menuItem(page, "Switch to this branch").click();
  await expect(page.getByRole("dialog", { name: "Your changes conflict with hotfix/mask-tokens" })).toBeVisible();
  // The offered dialog takes the place of the open one.
  await confirm(page, "Stash changes…");
  await expect(page.getByRole("dialog", { name: "Stash 3 changes" })).toBeVisible();

  await page.goto("/?scenario=update-diverged");
  await button(page, "Update").click();
  await expect(page.getByRole("dialog", { name: "feature/webhook-retry has its own commits" })).toBeVisible();
  await confirm(page, "Merge…");
  await expect(
    page.getByRole("dialog", { name: "Merge origin/feature/webhook-retry into feature/webhook-retry?" }),
  ).toBeVisible();
});

test("a stash offered after an update is saved with its message", async ({ page }) => {
  await page.goto("/?scenario=dirty");
  await button(page, "Update").click();
  await expect(page.getByRole("dialog", { name: "Your changes conflict with origin" })).toBeVisible();
  await confirm(page, "Stash changes…");
  const dialog = page.getByRole("dialog", { name: "Stash 3 changes" });
  await dialog.getByLabel("Message (optional)").fill("before the update");
  await confirm(page, "Stash");
  await expect(page.getByText("Stashed the changes")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await tab(page, "Stashes").click();
  await expect(page.getByRole("main", { name: "Stashes" })).toContainText("before the update");
});

test("files in the way of a new branch offer a stash, which does not create the branch", async ({ page }) => {
  await page.goto("/?scenario=dirty");
  await row(page, "Page orders by cursor").click();
  await button(page, "Branch…").click();
  await page.getByLabel("Name").fill("feature/pages");
  await button(page, "Create and switch").click();
  await expect(page.getByRole("dialog").getByRole("listitem")).toHaveText([
    "internal/webhook/sender.go",
    "internal/log/redact.go",
  ]);
  await confirm(page, "Stash changes…");
  await expect(page.getByRole("dialog", { name: "Stash 3 changes" })).toBeVisible();
  await confirm(page, "Stash");
  await expect(page.getByText("Stashed the changes")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTitle("Checked out here: feature/webhook-retry")).toBeVisible();
  await expect(page.getByTitle(/feature\/pages/)).toHaveCount(0);
});

test("a diverged update offers a rebase only for the current branch", async ({ page }) => {
  await page.goto("/?scenario=update-diverged");
  await rightClick(page, "Local branch: develop");
  await page.getByRole("menuitem", { name: /^Update from origin/ }).click();
  const other = page.getByRole("dialog", { name: "develop has its own commits" });
  await expect(other.getByRole("button")).toHaveText(["Close"]);
  await button(page, "Close").click();

  await button(page, "Update").click();
  await confirm(page, "Rebase…");
  await expect(
    page.getByRole("dialog", { name: "Rebase feature/webhook-retry onto origin/feature/webhook-retry?" }),
  ).toBeVisible();
  await confirm(page, "Rebase");
  await expect(page.getByText(/^Rebased \d+ commits onto origin\/feature\/webhook-retry$/)).toBeVisible();
});

test("a rebase that stopped names the commit, and says what skipping it loses", async ({ page }) => {
  await page.goto("/?scenario=rebasing");
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByRole("heading", { name: "Rebasing feature/webhook-retry onto develop" })).toBeVisible();
  await expect(page.getByText("Commit 2 of 3", { exact: true })).toBeVisible();
  await expect(page.getByText("Add delivery attempt table", { exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: "Skip…" }).click();
  const dialog = page.getByRole("dialog", { name: "Skip this commit?" });
  await expect(dialog).toContainText("41d0b7a");
  await expect(dialog).toContainText("Edits to tracked files that you made since it stopped are lost");
  await confirm(page, "Skip commit");
  await expect(page.getByText("Skipped the commit")).toBeVisible();
});

test("an empty cherry-pick offers to skip or abort", async ({ page }) => {
  await page.goto("/?scenario=empty-pick");
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByRole("heading", { name: "These changes are already on your branch" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Continue/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Skip commit…" }).click();
  await confirm(page, "Skip commit");
  await expect(page.getByText("Skipped the commit")).toBeVisible();
});

test("a cherry-pick of a merge commit asks which side to take", async ({ page }) => {
  await page.goto("/");
  // On the subject: a right click on a label of the row opens the menu of that branch.
  await page.getByText("Merge branch ‘fix/order-total’ into develop").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Cherry-pick…" }).click();
  await expect(page.getByRole("dialog", { name: "Cherry-pick which side of this merge?" })).toBeVisible();
  await expect(page.getByRole("radio", { name: /^What fix\/order-total added/ })).toBeChecked();
  await confirm(page, "Cherry-pick");
  await expect(page.getByText("Cherry-picked c8e52f1")).toBeVisible();
});

test("conflicts of a stash have only their files, and fit a narrow sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/?scenario=stash-conflicts");
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(page.getByRole("heading", { name: "2 files have unresolved conflicts" })).toBeVisible();
  await expect(page.getByText(/it is still in Stashes/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Abort…" })).toHaveCount(0);
  const mark = page.getByRole("button", { name: "Mark docs/webhooks.md resolved" });
  expect(await mark.boundingBox()).toMatchObject({ width: 28 });
  await expect(mark.getByText("Mark resolved")).toBeHidden();
  const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflows).toBe(false);
  await mark.click();
  await page.getByRole("button", { name: "Mark internal/webhook/sender.go resolved" }).click();
  await expect(page.getByText("All conflicts are resolved")).toBeVisible();
});

test("a stash becomes a branch from its menu, and another one is applied and deleted", async ({ page }) => {
  await page.goto("/?scenario=stashes");
  await tab(page, "Stashes").click();
  await page.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Create branch from stash…" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("spike/from-stash");
  await page.getByRole("button", { name: "Create and switch" }).click();
  await expect(page.getByText("Created and switched to spike/from-stash")).toBeVisible();
  await expect(page.getByRole("heading", { name: "No stashes" })).toBeVisible();

  // The branch has the changes of the stash now, so they can be stashed again.
  await page.getByRole("button", { name: "Stash…", exact: true }).click();
  await page.getByRole("checkbox", { name: /^Include 2 untracked files/ }).check();
  await confirm(page, "Stash");
  await expect(page.getByText("Stashed the changes")).toBeVisible();
  await page.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: /^Apply and delete/ }).click();
  await expect(page.getByText("Applied, stash deleted")).toBeVisible();
  await expect(page.getByRole("heading", { name: "No stashes" })).toBeVisible();
});

test("files are picked, staged and committed, and the graph follows", async ({ page }) => {
  await page.goto("/");
  await page.getByTitle("See the changed files").press("Enter");
  const changes = page.getByRole("main", { name: "Uncommitted changes" });
  await expect(page.getByRole("button", { name: "Back to the graph" })).toBeFocused();
  await changes.getByRole("checkbox", { name: "Select jitter.go" }).click();
  await changes.getByRole("button", { name: "Stage 1" }).click();
  await expect(changes.getByRole("region", { name: "Staged", exact: true }).getByRole("listitem")).toHaveCount(3);
  await changes.getByRole("textbox", { name: "Commit message" }).fill("Add jitter to webhook retries");
  await changes.getByRole("button", { name: "Commit 3 files" }).click();

  const toast = page.getByText("Committed 3 files");
  await expect(toast).toBeVisible();
  // The message leaves the commit area free.
  const [message, area] = [await toast.boundingBox(), await page.locator(".changes-footer").boundingBox()];
  expect(message!.y + message!.height).toBeLessThan(area!.y);
  await expect(changes.getByText("3 to push, up to date with origin")).toBeVisible();

  await page.getByRole("button", { name: "Back to the graph" }).click();
  await expect(rows(page).first()).toHaveText("Uncommitted changes (2)Stash…");
  await expect(rows(page).nth(1)).toContainText("Add jitter to webhook retries");
  await expect(page.getByTitle("See the changed files")).toBeFocused();
});

test("discarding all unstaged edits can delete the new files too", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/");
  await expect(rows(page).first()).toHaveText(/^Uncommitted.* \(5\)Stash…$/);
  await page.getByTitle("See the changed files").click();
  await page.getByRole("button", { name: "More actions for all files" }).click();
  await page.getByRole("menuitem", { name: "Discard all unstaged…" }).click();
  await page.getByRole("checkbox", { name: /^Also delete 2 untracked files/ }).check();
  await page.waitForTimeout(600);
  await page.getByRole("button", { name: "Discard 3 files" }).click();
  await expect(page.getByText("Discarded 3 files")).toBeVisible();
  const changes = page.getByRole("main", { name: "Uncommitted changes" });
  await expect(changes.getByText("2 changed files")).toBeVisible();
  await expect(changes.getByRole("region", { name: "Unstaged" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
});

test("the graph keeps its place behind the changed files, and the message is there again", async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 300 });
  await page.goto("/");
  // By its class, because it has no role while it is out of reach.
  const graph = page.locator(".graph");
  const row = page.getByTitle("See the changed files");
  await row.focus();
  // Less than a row, so that the button is still in sight.
  await graph.evaluate((element) => (element.scrollTop = 12));
  await page.keyboard.press("Space");
  const message = page.getByRole("textbox", { name: "Commit message" });
  await message.fill("Half a sentence");
  expect(await graph.evaluate((element) => element.scrollTop)).toBe(12);
  await page.getByRole("button", { name: "Back to the graph" }).press("Enter");
  await expect(row).toBeFocused();
  expect(await graph.evaluate((element) => element.scrollTop)).toBe(12);
  await row.click();
  await expect(message).toHaveValue("Half a sentence");
});

test("each kind of change fits a narrow sidebar, and a deleted name is struck through", async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 760 });
  await page.goto("/?scenario=partial");
  await page.getByTitle("See the changed files").click();
  const staged = page.getByRole("region", { name: "Staged", exact: true });
  await expect(staged.getByText("legacy.go")).toHaveCSS("text-decoration-line", "line-through");
  await expect(staged.getByText("mask.go", { exact: true })).toHaveCSS("text-decoration-line", "none");
  await expect(page.getByText("Submodule with changes inside")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  // The names give way, not the buttons.
  for (const button of await page.getByRole("button", { name: /^More actions for/ }).all()) {
    const box = (await button.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(280);
  }
});

test("during a merge the changed files only open, and Resolve comes back to them", async ({ page }) => {
  await page.goto("/?scenario=merging");
  await page.getByTitle("See the changed files").click();
  const changes = page.getByRole("main", { name: "Uncommitted changes" });
  await expect(changes.getByRole("region", { name: "Conflicts" })).toBeVisible();
  await expect(changes.getByText(/^Continue the merge to commit these files\./)).toBeVisible();
  await expect(changes.getByRole("checkbox")).toHaveCount(0);
  await expect(changes.getByRole("textbox")).toHaveCount(0);
  await changes.getByRole("button", { name: "Resolve", exact: true }).click();
  await page.getByRole("main", { name: "Conflicts" }).getByRole("button", { name: "Back" }).click();
  await expect(changes.getByRole("button", { name: "Resolve", exact: true })).toBeFocused();
});
