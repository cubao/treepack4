import { readFileSync } from "node:fs";
const doc = (path) => readFileSync(new URL("../docs/" + path, import.meta.url), "utf8");
export const legacy = Object.fromEntries(
  Array.from(
    doc("compat/vectors.md").matchAll(
      /^### (\w+)\.treepack[\s\S]*?\x60{3}text\n([\s\S]*?)\n\x60{3}/gm,
    ),
    (m) => [m[1], Buffer.from(m[2], "base64")],
  ),
);
export const golden = Buffer.from(
  doc("spec/vector.md").match(/\x60{3}text\n([\s\S]*?)\n\x60{3}/)[1],
  "base64",
);
