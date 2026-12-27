import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

export default defineConfig({
  build: { license: { fileName: "licenses/packages.md" } },
  plugins: [
    {
      name: "treepack-wasm-notices",
      apply: "build",
      generateBundle() {
        // The browser bundler only sees JS imports, not the C++ dependencies.
        for (const name of ["nlohmann_json.txt", "zstd.txt"]) {
          this.emitFile({
            type: "asset",
            fileName: "licenses/" + name,
            source: readFileSync(new URL("../../npm/dist/licenses/" + name, import.meta.url)),
          });
        }
      },
    },
  ],
});
