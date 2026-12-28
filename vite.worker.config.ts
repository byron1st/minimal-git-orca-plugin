import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const root = import.meta.dirname;

/** THIRD_PARTY_NOTICES.md is generated from the panel bundle only, so the worker must not bundle packages. */
function noPackages(): Plugin {
  return {
    name: "no-packages",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        const id = chunk.type === "chunk" && chunk.moduleIds.find((moduleId) => moduleId.includes("/node_modules/"));
        if (id) this.error(`The worker must not bundle npm packages: ${id}`);
      }
    },
  };
}

/** Bundles the plugin worker into the single Node module the manifest's `main` names. */
export default defineConfig({
  root,
  publicDir: false,
  plugins: [noPackages()],
  ssr: { noExternal: true },
  build: {
    ssr: resolve(root, "src/worker/main.ts"),
    outDir: resolve(root, "dist/worker"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    rolldownOptions: { output: { entryFileNames: "main.mjs" } },
  },
});
