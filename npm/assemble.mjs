import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist/licenses", { recursive: true });
for (const name of ["treepack4.mjs", "treepack4.wasm"]) {
  await copyFile("../build/wasm/" + name, "dist/" + name);
}
await copyFile("../build/wasm/zstd-license.txt", "dist/licenses/zstd.txt");
await copyFile("../docs/licenses/nlohmann_json.txt", "dist/licenses/nlohmann_json.txt");
