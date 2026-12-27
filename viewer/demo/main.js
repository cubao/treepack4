import "@cubao/treepack4-viewer/element";

const state = new URLSearchParams(location.hash.slice(1));
const app = document.getElementById("app");
async function main() {
  const settings = { useHash: true, globalShortcuts: true };
  if (!state.has("treepack") && !state.has("left") && !state.has("empty")) {
    const { sample } = await import("./sample.js");
    settings.source = await sample();
    settings.name = "north-coast.treepack";
    settings.expanded = ["data", "maps"];
  }
  const viewer = document.createElement("treepack-viewer");
  viewer.options = settings;
  app.append(viewer);
}
main().catch((error) => {
  app.textContent = "Could not start the viewer. " + error.message;
});
