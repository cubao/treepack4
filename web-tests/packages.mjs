// Install the exact release inputs outside the monorepo. This catches missing
// .wasm files, declarations, worker modules and accidental workspace links.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";

const paths = process.argv
  .slice(2)
  .filter(Boolean)
  .map((p) => resolve(p));
const tmp = await mkdtemp(join(tmpdir(), "treepack4-consumer-"));
function run(exe, args) {
  execFileSync(exe, args, {
    cwd: tmp,
    stdio: "inherit",
    env: {
      ...process.env,
      npm_config_registry: process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org/",
    },
  });
}
try {
  await writeFile(join(tmp, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-save",
    "--no-package-lock",
    ...paths,
  ]);
  for (const [name, directory] of [
    ["treepack4", "npm"],
    ["treepack4-viewer", "viewer"],
  ]) {
    const root = join(tmp, "node_modules/@cubao", name);
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    assert.equal(pkg.name, "@cubao/" + name);
    const readme = await readFile(join(root, "README.md"), "utf8");
    assert.equal(readme, await readFile(join(directory, "README.md"), "utf8"));
    assert.equal(readme.split(/\r?\n/, 1)[0], "# " + pkg.name);
    assert.ok(readme.includes("npm install " + pkg.name));
    assert.equal(pkg.repository.directory, directory);
    assert.equal(pkg.repository.url, "git+https://github.com/cubao/treepack4.git");
    for (const file of await readdir(join(root, "dist"), { recursive: true })) {
      assert.ok(!/(\.map|\.tp4|\.treepack|\.tgz|\.log)$/.test(file));
      if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".ts")) {
        const code = await readFile(join(root, "dist", file), "utf8");
        assert.ok(!code.includes(process.cwd()) && !code.includes("file:../"));
      }
    }
  }
  const common = [
    'import {create,open} from "@cubao/treepack4"',
    'import {mountViewer,defineViewer,decodeGeobuf} from "@cubao/treepack4-viewer"',
    'import "@cubao/treepack4-viewer/element"',
    "const writer=await create({work:true})",
    'const archive=writer.put("demo.md","# Packed").finish()',
    "const reader=await open(archive)",
    'if(await reader.readText("demo.md")!=="# Packed") throw Error("packaged wasm")',
    "reader.close()",
    'if(typeof mountViewer!=="function"||typeof defineViewer!=="function")throw Error("viewer import")',
  ].join("\n");
  const geo =
    paths.length > 2
      ? [
          'const ns=await (await import("@cubao/notshapely")).default()',
          'const point=ns.Geometry.fromJSON(JSON.stringify({type:"Point",coordinates:[2,3]}))',
          "const decoded=await decodeGeobuf(point.toGeobuf())",
          'if(decoded.type!=="Point"||decoded.coordinates.join()!=="2,3")throw Error("Geobuf decoder")',
        ]
      : [
          'await decodeGeobuf(new Uint8Array([1])).then(()=>{throw Error("unexpected peer")},e=>{if(!e.message.includes("@cubao/notshapely"))throw e})',
        ];
  run(process.execPath, ["--input-type=module", "--eval", [common, ...geo].join("\n")]);
  await writeFile(
    join(tmp, "consumer.ts"),
    common +
      '\nconst el=document.createElement("treepack-viewer"); el.source=archive; el.options={decodeGeobuf}; mountViewer(document.body,{source:archive}).destroy()',
  );
  run(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"),
    "--strict",
    "--ignoreConfig",
    "--target",
    "ES2022",
    "--lib",
    "ES2023,DOM,DOM.Iterable",
    "--module",
    "NodeNext",
    "--noEmit",
    "consumer.ts",
  ]);
  await writeFile(
    join(tmp, "index.html"),
    '<div id="app"></div><script type="module" src="./consumer.ts"></script>',
  );
  run(process.execPath, [
    resolve("node_modules/vite/bin/vite.js"),
    "build",
    "--base=./",
    "--logLevel",
    "error",
  ]);
  const assets = await readdir(join(tmp, "dist/assets"));
  assert.ok(assets.some((s) => s.endsWith(".wasm") && s.startsWith("treepack4-")));
  assert.ok(assets.some((s) => s.startsWith("worker-")));
  assert.equal(
    assets.some((s) => s.endsWith(".wasm") && s.startsWith("notshapely-")),
    paths.length > 2,
  );
  console.log(
    "Installed tarballs passed Node, TypeScript and Vite with" +
      (paths.length > 2 ? "" : "out") +
      " the optional Geobuf peer.",
  );
} finally {
  await rm(tmp, { recursive: true, force: true });
}
