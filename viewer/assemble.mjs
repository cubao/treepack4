import { mkdir, readFile, writeFile } from "node:fs/promises";

// Keep styles inside the component's shadow tree. Importing the package in
// a server-rendered application should not require a CSS loader or a DOM.
await mkdir("dist", { recursive: true });
const styles = await readFile("src/style.css", "utf8");
await writeFile("dist/styles.js", "export default " + JSON.stringify(styles) + ";\n");
