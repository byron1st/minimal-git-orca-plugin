import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const root = import.meta.dirname;

/** Orca serves the plugin from a custom scheme; `crossorigin` on tags only adds CORS failures. */
function stripCrossorigin(): Plugin {
  return {
    name: "strip-crossorigin",
    enforce: "post",
    transformIndexHtml: (html) => html.replace(/\s+crossorigin(=("[^"]*"|'[^']*'))?/g, ""),
  };
}

type Notice = { name: string; version: string; license: string; text: string };

/** Writes THIRD_PARTY_NOTICES.md for every node_modules package that ends up in the bundle. */
function thirdPartyNotices(file: string): Plugin {
  return {
    name: "third-party-notices",
    apply: "build",
    generateBundle(_options, bundle) {
      const notices = new Map<string, Notice>();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const raw of chunk.moduleIds) {
          const id = raw.split("?")[0].replace(/^\0/, "");
          const dir = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(id)?.[1];
          if (!dir || notices.has(dir) || !existsSync(join(dir, "package.json"))) continue;
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
          const licenseFile = readdirSync(dir).find((name) => /^(licen[sc]e|copying|notice)(\.|$)/i.test(name));
          if (typeof pkg.license !== "string" || !licenseFile) {
            this.error(`${String(pkg.name)} ships no license field or file; check it by hand before bundling it`);
          }
          notices.set(dir, {
            name: String(pkg.name),
            version: String(pkg.version),
            license: pkg.license,
            text: readFileSync(join(dir, licenseFile), "utf8").trim(),
          });
        }
      }
      const list = [...notices.values()].sort((a, b) => a.name.localeCompare(b.name));
      const out = [
        "# Third-party notices",
        "",
        `MinimalGit bundles ${list.length} third-party packages in \`dist/\`. Generated at build time from the bundle contents.`,
        "",
        "## Copied source code",
        "",
        "`scripts/check-plugin-size.mjs` and parts of `vite.config.ts` are copied from dungnt95/mermaid-studio-orca (see docs/VENDORED.md).",
        "",
        "```text",
        readFileSync(resolve(root, "docs/licenses/mermaid-studio-orca.txt"), "utf8").trim(),
        "```",
        "",
        "## Packages",
        "",
        "| Package | Version | License |",
        "| --- | --- | --- |",
        ...list.map((p) => `| ${p.name} | ${p.version} | ${p.license} |`),
        "",
        "## License texts",
        "",
        ...list.flatMap((p) => [`### ${p.name}@${p.version} (${p.license})`, "", "```text", p.text, "```", ""]),
      ].join("\n");
      writeFileSync(file, out);
    },
  };
}

/** The panel build and dev server, and the Vitest projects. The worker is built by vite.worker.config.ts. */
export default defineConfig({
  root: resolve(root, "src/panel"),
  base: "./",
  publicDir: false,
  plugins: [react(), stripCrossorigin(), thirdPartyNotices(resolve(root, "THIRD_PARTY_NOTICES.md"))],
  // Not DiagramPad's 5173: Playwright reuses a running server and must not pick up another plugin's.
  server: { host: "localhost", port: 5174, strictPort: true },
  build: {
    outDir: resolve(root, "dist/panel"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { comments: { legal: true } } },
  },
  resolve: {
    alias: process.env.VITEST ? { "orca/testing": resolve(root, "test/orcaTesting.ts") } : {},
  },
  test: {
    root,
    restoreMocks: true,
    coverage: { include: ["src/**/*.{ts,tsx}"] },
    projects: [
      {
        extends: true,
        test: {
          name: "panel",
          environment: "jsdom",
          include: ["src/panel/**/*.test.{ts,tsx}"],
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
        },
      },
    ],
  },
});
