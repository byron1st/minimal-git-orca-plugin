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
  await expect(rows(page).first()).toHaveText("Uncommitted changes (3)");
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
