# 在浏览器和 Node.js 里使用 TreePack

[`@cubao/treepack4`](../npm/README.md) 提供 C++17 核心的 WebAssembly 构建和 TypeScript API。[`@cubao/treepack4-viewer`](../viewer/README.md) 依赖前者，负责文件树、预览、下载、比较和批注。只需读写数据时可以只装核心包。

## 从源码试用

需要 GNU Make、uv、CMake、Ninja、Emscripten、Node.js 和 npm。仓库使用 npm workspaces，两个包可以一起开发，无需先在 registry 创建包。构建参数与版本见[开发说明](development.md)。

```sh
make viewer-dev
```

在终端显示的本地地址打开演示页。示例用 `create()` 在内存中生成 v4 归档，包含一份虚构的海岸测量报告和配套数据。打开按钮接受本地文件、HTTP 地址或已有查看链接。也可直接把文件拖进页面。本地文件在浏览器内处理。

`make viewer` 生成可静态部署的 `build/demo/`。部署时保留目录结构和 `licenses/` 中的依赖声明，用 HTTP 服务提供网页、模块 worker 和 WASM 文件。

```sh
.venv/bin/python -m http.server 8080 --bind 127.0.0.1 --directory build/demo
```

### 本地联调 Geobuf

查看器按需加载可选的 `@cubao/notshapely`，将 `.geobuf` 转为 GeoJSON，显示几何轮廓、点位和属性。单击 **Bytes** 可看原始字节。无底图请求。几何预览采用简单的局部坐标投影，适合检查数据，不做测距或坐标系转换。

在 `@cubao/notshapely` 尚未发布时，可显式传入它的本地 npm 压缩包。以下命令在 treepack4 根目录执行。若已有该包，可直接从最后一行开始。

```sh
make -C ../notshapely npm
mkdir -p build/local-deps
npm pack ../notshapely/npm --ignore-scripts --pack-destination build/local-deps
make viewer-dev NOTSHAPELY_TARBALL=build/local-deps/cubao-notshapely-0.6.3.tgz
```

版本号用 `npm pack` 输出的文件名。安装使用 `--no-save`，不会把本机路径写进发布包。运行 `npm ci` 会清理额外安装的包，需要时重新传入该参数。打开示例里的 `data/stations.geobuf`，应看到四个站点及 `FeatureCollection`，第一站坐标为 `[-123.214, 49.34]`。

宿主也可以提供 `decodeGeobuf(bytes)` 回调，返回 GeoJSON 对象或其 Promise。没有解码器时，该文件仍能看字节、属性和下载。

### 把真实目录交给查看器

先在项目根目录运行 `make build` 安装 Python 命令行工具，再在另一个终端执行下列任一命令。把 `--origin` 换成浏览器实际访问的网页来源，协议、主机和端口都要一致。

```sh
.venv/bin/treepack4 serve ./project --mode range --origin http://127.0.0.1:8080
.venv/bin/treepack4 serve ./project --mode live --origin http://127.0.0.1:8080
```

复制命令输出的完整 URL，点 **Open**。Range 模式直接打开，live 模式勾选 **Live directory**。后者按层访问，重新查看已观察的文件时会验证其身份与时间。发生变化会提示会话失效，点 **Retry** 可取得新会话。查看器会尝试恢复搜索词、已展开的目录和对比双方。首次打开全局搜索会遍历子目录。使用宿主直接传入的 `Tree` 时，需要宿主提供新的读取器。两种服务的边界见[协议](spec/serve.md)。

链接可能包含访问凭据。独立演示页会把 URL 放入浏览器片段，分享前要检查链接。嵌入其他网站时默认关闭地址同步，敏感数据源应保留这个默认值。

## 安装 npm 包

从仓库运行 `make npm-pack` 后，可以在其他项目安装本地构建的两个包。文件名随各包版本变化。

```sh
npm install /path/to/dist/npm/cubao-treepack4-0.1.1.tgz \
            /path/to/dist/npm/cubao-treepack4-viewer-0.1.1.tgz
```

从公开 registry 安装时，核心包和查看器可分别用 `npm install @cubao/treepack4` 和 `npm install @cubao/treepack4-viewer`。若要查看 Geobuf，还需在使用方项目安装可选依赖。普通构建不依赖相邻源码目录。

### 只使用核心

```js
import { create, open, edit, squash } from "@cubao/treepack4";

const w = await create({ work: true, meta: { name: "example" } });
const first = w.put("src/a.txt", "alpha\n").finish();
const r = await open(first);
try {
  console.log(await r.listDir("src"));
  console.log(await r.readText("src/a.txt"));
  const patch = await edit(first, { expectedCommit: r.commit });
  const second = patch.move("src/a.txt", "src/b.txt").put("README.md", "# Report").finish();
  const published = await squash(second);
  console.log(published.byteLength);
} finally {
  r.close();
}
```

`open(file)`、`open(url)` 和 `open({size, readAt})` 使用同一套 API。Node.js 的本机文件可用 `open(await openAsBlob(path))`，其中 `openAsBlob` 来自 `node:fs`。live 服务使用 `openLive(url)`。普通归档读取支持 v1 至 v4，写出固定为 v4。

- `listDir` 返回本层的名字和类型。`walk` 遍历条目，`files` 枚举文件，`resolveTree` 构造嵌套对象。默认保留子包引用。配置可信的 `resolveMount` 后，可在这些调用及 `stat`、`readFile` 上指定 `{resolveRefs:true}` 展开挂载。包外文件通过 `resolveExternal` 提供。宿主管理解析器返回的读取器生命周期。
- `readRange(path,start,end)` 使用左闭右开字节区间。明文且未压缩的文件可直接局部取数，部分读取无法检查整文件摘要。加密或压缩文件仍以单个文件为单位解码。`verify()` 完整校验，`verify({decode:false})` 只检查存储块。
- `create({passcode,kdf:"argon2id"})` 或 `kdf:"pbkdf2"` 启用加密。打开、追加和整理同一文档使用相同的口令。调用 `putStored` 时须自行保证加密上下文一致。只有工作文件接受追加。
- JS 写入器在内存中生成输出。编辑时保留原始字节，按需解码涉及的索引页。`finish({suffixOnly:true})` 返回追加部分。若多个写入者共享文件，调用方必须在落盘前复核原提交并串行化写入。需要进程间文件锁、同步落盘和损坏尾部恢复时可使用 [Python 写入器](usage.md)。
- 整理时按文件块的物理位置合并相邻读取，逐块验证已有的摘要，跳过不可达内容，保留原来的压缩帧和 v4 密文。加密 v3 需要重新封装。缺少原始大小的旧压缩块优先查帧头。仅当帧头也未记录大小时才为取长度进行解压。显式指定 `level` 会重压每个文件。

### 独立 Web Component

```html
<treepack-viewer src="./report.treepack" path="README.md" style="height:80vh"></treepack-viewer>
<script type="module">
  import "@cubao/treepack4-viewer/element";
</script>
```

上述示例供 Vite 等构建工具使用。也可通过 `element.source` 传入浏览器文件、二进制数据或已打开的 `Tree`。在 `treepack-mount` 后访问 `element.viewer`，文件切换时监听 `treepack-select`。修改 `path` 可复用已打开的归档。

调用 `await viewer.open(source, { path })` 时，查看器先取得新归档的根目录。打开或加载根目录失败时，原归档仍可用，点击 **Return to archive** 可重新显示先前的文件。开始对比时，两侧根目录都成功才切换。若根目录已打开但指定的初始路径不存在，查看器保留新归档并显示路径错误，`open()` 返回的 Promise 会被拒绝。调用方传入的 `Tree` 由调用方负责关闭。

### Vue 3 中使用

```vue
<template>
  <div ref="container" style="height: 80vh" />
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from "vue";
import { mountViewer, type Viewer } from "@cubao/treepack4-viewer";

const container = ref<HTMLElement>();
let viewer: Viewer | undefined;
onMounted(() => {
  viewer = mountViewer(container.value!, { source: "./report.treepack" });
});
onBeforeUnmount(() => viewer?.destroy());
</script>
```

直接调用 `mountViewer` 无需 Vue 插件。主模块可在服务端导入，实际挂载需浏览器 DOM。容器有确定的高度时，组件在 Shadow DOM 内处理自己的布局和样式。没有绑定 Vue、React 或页面路由。

### 数据源和权限

为每次归档请求调用 `request(url, role)`，`role` 取 `view`、`left` 或 `right`。配置后拒绝重定向，读取器管理 Range 和 If-Match。身份服务返回的凭据必须限定到可信来源和路径。加密口令仅用于打开归档，默认不会写进分享链接、最近阅读或浏览器存储。

```js
import { mountViewer } from "@cubao/treepack4-viewer";

const view = mountViewer(document.getElementById("viewer"), {
  source: "./archives/report.treepack",
  request(url) {
    if (url.origin === location.origin && url.pathname.startsWith("/archives/")) {
      return { credentials: "same-origin" };
    }
  },
});
```

部署时允许静态资源和模块 worker 按相对路径加载，提供 `application/wasm` MIME 类型。跨源归档服务器需正确返回 `206`、`Content-Range`，并用 CORS 暴露所需响应头。为 `mountViewer` 传入 `{ readerOptions: { maxFullDownload: 0 } }` 可禁用忽略 Range 时的整包回退。

## 查看和比较

| 操作 | 行为 |
| --- | --- |
| Space 或 Ctrl/Cmd+K | 搜索文件路径，上下键循环选择，回车跳转，Esc 关闭。输入 `> 地址` 切换数据源，`?` 打开本标签页最近记录 |
| Ctrl/Cmd+B | 切换文件树。聚焦树后用上下键移动，Home / End 到首尾，Page Up / Page Down 翻页 |
| → / ← | 展开目录或进入首个子项，折叠目录或返回父级 |
| Enter | 打开当前文件，展开或折叠当前目录。目录加载失败显示 Retry，再按一次重试 |
| T | 在 Markdown 阅读模式切换标题目录。相对链接和媒体从同一归档解析 |
| Source | 查看只读源码，Ctrl/Cmd+F 查找，Alt+Z 切换换行，Ctrl/Cmd+M 切换小地图 |
| D | 打开另一份归档，按层合并目录。选中后核对解码字节，查看并排、统一文本、图片或 128 B 一页的字节差异 |
| R | 记录当前文件或选中文本的笔记，可导入导出带附件的 ZIP。关闭或刷新前请先导出 |
| ? | 查看快捷键帮助 |

搜索会按输入字符的顺序匹配完整路径，标出文件名和目录中的匹配位置。底部显示命中总数，最多列出前 50 项。结果太多时可以加上父目录名。首次打开搜索会列举当前归档或对比双方的路径，后续查询复用这份清单。列举中断后可保留查询并点击 **Retry**。

`useHash:true` 适用于独占地址片段的独立页面。示例为 `#treepack=./report.treepack&path=README.md&toc=1` 和 `#left=./a.treepack&right=./b.treepack&view=split`。文件和标题的跳转可前进、后退。源码位置支持 `highlight=1,1,1,6`，JSON 字段可用 `highlight=/items/0/name`。本机文件刷新后要重新选择。

Markdown 支持标题、链接、表格、公式和包内媒体。独立 HTML 采用静态沙箱，允许包内样式和图片，禁用脚本以及外部网络访问。图表代码围栏保留为源码。笔记仅在当前页面内存中维护，没有连接远端评审服务。下载保存解码后的原始文件，不使用截短的显示文本或格式化后的 JSON。

### 分页查看大文件

在单包查看器中，超过 32 MiB 的 live 文件或包内未压缩、未加密的直接文件先打开 **Bytes**。每页最多 4 KiB，输入页码后按 Enter 可以直接跳至末页。页码从 1 开始，左侧十六进制偏移从 0 开始。切到 **Properties** 再返回，会保留当前页。局部读取无法验证整个文件的摘要。

字节视图按可用宽度每行显示 16、8 或 4 个字节，右侧同时显示可打印的 ASCII 字符。旋转屏幕或调整侧栏宽度只重新排版当前页，无需重新下载。

单击 **Load full file** 才会加载完整文件并打开常规预览。单击 **Download file** 会读取并保存完整文件。嵌入时可用 `autoLoadLimit` 按字节调整自动加载阈值，设为 `Infinity` 可自动加载读取器允许的完整文件。超过读取器 `maxFileSize` 的直接文件仍可翻页，整文件操作不可用。压缩、加密、挂载的文件和双包对比沿用完整读取路径。
