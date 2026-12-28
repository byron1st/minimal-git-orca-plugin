import { defineConfig, devices } from "@playwright/test";

const url = "http://localhost:5174";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL: url, trace: "off" },
  projects: [{ name: "chromium" }],
  webServer: { command: "pnpm dev", url, reuseExistingServer: true },
});
