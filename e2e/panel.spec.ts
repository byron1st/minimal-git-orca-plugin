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
