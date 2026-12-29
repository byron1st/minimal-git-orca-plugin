import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const root = import.meta.dirname;

/** Orca serves the panel from a custom scheme, so the tags Vite writes must not ask for CORS. */
const plainAssetTags: Plugin = {
  name: "plain-asset-tags",
  apply: "build",
  transformIndexHtml: { order: "post", handler: (html) => html.replaceAll(" crossorigin", "") },
};

/** One entry of the JSON that `build.license` emits. Vite leaves out what a package does not declare. */
type BundledPackage = { name: string; version: string; identifier?: string; text?: string };

const licenseData = "licenses.json";

/**
 * Turns Vite's license data into THIRD_PARTY_NOTICES.md. Vite alone can only write inside `outDir`, and it lists a
 * package without a license text as if nothing were missing.
 */
const noticesFile: Plugin = {
  name: "notices-file",
  apply: "build",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      const data = bundle[licenseData];
      if (data?.type !== "asset") this.error("Vite emitted no license data; check `build.license`");
      delete bundle[licenseData];

      const packages = JSON.parse(String(data.source)) as BundledPackage[];
      const sections = packages.map(({ name, version, identifier, text }) => {
        if (!identifier || !text) this.error(`${name} ${version} is bundled without a license name or text`);
        return `## ${name} ${version} (${identifier})\n\n${text}\n`;
      });
      const intro = "# Third-party notices\n\nThe panel in `dist/` contains code from these packages.\n";
      writeFileSync(resolve(root, "THIRD_PARTY_NOTICES.md"), [intro, ...sections].join("\n"));
    },
  },
};

/** The panel build and dev server, and the Vitest projects. The worker is built by vite.worker.config.ts. */
export default defineConfig({
  root: resolve(root, "src/panel"),
  base: "./",
  publicDir: false,
  plugins: [react(), plainAssetTags, noticesFile],
  // Not DiagramPad's 5173: Playwright reuses a running server and must not pick up another plugin's.
  server: { host: "localhost", port: 5174, strictPort: true },
  build: {
    outDir: resolve(root, "dist/panel"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    modulePreload: { polyfill: false },
    license: { fileName: licenseData },
    rolldownOptions: { output: { comments: { legal: true } } },
  },
  resolve: {
    alias: process.env.VITEST ? { "orca/testing": resolve(root, "test/orcaTesting.ts") } : {},
  },
  test: {
    root,
    restoreMocks: true,
    unstubEnvs: true,
    coverage: { include: ["src/**/*.{ts,tsx}"] },
    projects: [
      {
        extends: true,
        test: {
          name: "panel",
          environment: "jsdom",
          include: ["src/panel/**/*.test.{ts,tsx}", "test/**/*.test.tsx"],
          setupFiles: ["test/panelSetup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/panel/**"],
          // The worker tests run hundreds of real Git commands.
          testTimeout: 20_000,
        },
      },
    ],
  },
});
