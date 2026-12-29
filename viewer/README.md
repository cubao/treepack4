# @cubao/treepack4-viewer

A framework-independent TreePack viewer for the web, powered by [@cubao/treepack4](https://www.npmjs.com/package/@cubao/treepack4). Open a URL, a local file, an in-memory archive or a live directory. The package includes TypeScript declarations and encapsulated styles.

```sh
npm install @cubao/treepack4-viewer
```

![TreePack viewer with a Markdown report, an embedded map and the archive file tree](https://raw.githubusercontent.com/cubao/treepack4/dev/viewer/preview.png)

## Open a local archive

The viewer installs the WASM core automatically. In an empty directory, run the install command above, save the following as `index.html` and run `npx vite`. Open the local address printed by Vite, then drag a TreePack file into the viewer or choose **Open**. Local file contents stay in your browser.

```html
<!doctype html>
<meta charset="utf-8" />
<title>TreePack Viewer</title>
<treepack-viewer style="height: 95vh"></treepack-viewer>
<script type="module">
  import "@cubao/treepack4-viewer/element";
</script>
```

See the [web guide](https://github.com/cubao/treepack4/blob/dev/docs/web.md) for Vue integration, live directories and Geobuf setup.

## Embed a remote archive

```html
<div id="viewer" style="height: 80vh"></div>
```

```js
import { mountViewer } from "@cubao/treepack4-viewer";

const view = mountViewer(document.getElementById("viewer"), {
  source: "./report.treepack",
  path: "README.md",
  expanded: ["data"],
  onSelect: path => console.log(path),
});
await view.ready;
// await view.open(file);
// await view.open(liveURL, { live: true });
// await view.select("data/stations.geobuf");
// await view.compare(secondFile);
// await view.closeComparison();
// view.destroy(); // on unmount
```

Or register an element in a client-side entry point.

```js
import "@cubao/treepack4-viewer/element";
```

```html
<treepack-viewer src="./report.treepack" path="README.md" style="height:80vh"></treepack-viewer>
```

`src`, `path`, `live`, `theme` and `compare-with` are attributes. For a local file or reader, set `element.source`. Use `element.options` for callbacks and `element.viewer` after the `treepack-mount` event. The element releases its own readers on disconnect. Callers retain ownership of readers passed as sources. Importing the main module has no DOM or registration side effects. `defineViewer("my-archive")` registers a custom name. Give the host an explicit height or a parent with a definite height.

In Vue, call `mountViewer` on a template ref in `onMounted` and `view.destroy()` in `onBeforeUnmount`. In React, do the same inside an effect and its cleanup. Neither framework is required.

`view.open()` and `view.compare()` keep the current archive available until the new root listings succeed. If opening fails, use **Return to archive** to resume reading. A missing initial path rejects the promise after the new archive opens, so you can still select another file in it.

## What opens

- Directory listings load as you expand them. The tree renders a window of rows. Find by name or path with Space or Ctrl/Cmd+K. First search traverses the index, including live subdirectories.
- Markdown uses Marked and DOMPurify, with local images, audio/video, headings, table sorting and filtering, plus KaTeX MathML. HTML is a static, sandboxed preview with scripts and network access disabled. Archive content never provides authentication headers.
- Source opens a read-only, lazy-loaded modern-monaco editor. It supports find, folding, wrapping, a minimap, common syntax highlighting and line selections. A JSON pointer such as `/features/0/properties` can be passed as `highlight`. Large text and individual lines are capped for display. Downloads preserve the original decoded file.
- Images, audio, video, CSV/TSV, GeoJSON, MessagePack, numeric NPY/NPZ, UTF-8 and hex have dedicated previews. For Geobuf, install the optional **@cubao/notshapely** peer alongside the viewer, or pass a `decodeGeobuf(bytes)` function returning a GeoJSON object. The optional module loads on demand. The map draws the supplied geometry locally, without basemap requests.
- Press D to compare against another archive, T for the Markdown outline, R for notes and ? for help. Comparison checks decoded bytes of selected files, offers split or unified text, and marks byte differences in 128-byte pages. Notes and attachments stay in the current tab. Export a ZIP before closing or reloading. Import merges distinct note IDs. The archive is unchanged.

## Integration options

- Set `source` to a core `Source` or `Tree`. Use `live: true` for a live URL. Leave `source` out to start at the file picker. `compareWith` and `right` configure the second archive. `theme` accepts `light`, `dark` or `system`. `sidebar`, `toc`, `review`, `expanded`, `path`, `anchor`, `highlight` and `preview` control initial state.
- `useHash: true` opts into page navigation, for example `#treepack=./report.treepack&path=reports%2Fsummary.md&toc=1` or `#left=./a.tp4&right=./b.tp4&view=split`. The viewer writes source URLs into this fragment. Avoid this option with signed URLs and host routers. Passcodes and custom headers are never serialized. Local files must be selected again after a reload. `globalShortcuts` enables page-wide keyboard handling. Both options default to false.
- For encrypted archives provide `passcode` directly or use the unlock dialog. `request(url, role)` runs for each data request, with role `view`, `left` or `right`. Only return credentials for explicitly trusted origins and paths. Redirects are disabled with this callback. `readerOptions` accepts size limits, resolvers and a custom fetch. `onError` receives open and preview errors.
- Large live files and direct, uncompressed, unencrypted archive members open in **Bytes** above `autoLoadLimit` (32 MiB by default). Enter a page number to jump to any 4 KiB page. **Load full file** opens the regular preview. **Download file** always saves the complete file. Partial reads cannot verify a whole-file checksum. Set `autoLoadLimit: Infinity` to load whole files up to the reader's `maxFileSize`. Beyond that limit only byte pages are available for these files. Comparisons still require complete files.
- Bundle the ESM entry with a modern tool supporting module workers and WASM assets. The built-in editor worker is used when the host has no Monaco environment. An existing host worker factory should handle `editorWorkerService`. HTTPS or localhost supports the clipboard and browser crypto APIs.

The [repository](https://github.com/cubao/treepack4) includes the completely local demo, development instructions and browser tests.
