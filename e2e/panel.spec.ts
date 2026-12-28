import { expect, test } from "@playwright/test";

test("the panel opens on the dev host without requests outside localhost", async ({ page }) => {
  const external: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).hostname !== "localhost") external.push(request.url());
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "MinimalGit" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveText("The plugin worker is connected.");
  expect(external).toEqual([]);
});
