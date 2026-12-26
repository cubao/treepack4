# Viewer 0.5.37 的数据流和实现取舍

供调研者复核。下列路径相对 `../topbind-mini/frontend/viewer/`。两种读取器来自 `../treepack/` 的 npm 项目。版本和构建条件见[复核记录](verification.md)，用户能观察到的行为另见[查看器行为](../compat/viewer.md)。

## 一个入口，三种场景

| 场景 | 入口及状态 | 数据访问 |
| --- | --- | --- |
| 单包查看 | `src/mountView.ts`、`src/App.vue`、`src/components/TreePackViewer.vue` | 从 URL、文件树、搜索结果和文内链接选择路径，右侧展示属性或内容 |
| 嵌入查看 | `embed.html`、`src/embed.ts`、`src/EmbedApp.vue` | 复用主查看组件，默认折叠侧栏，省去完整评审面板和默认示例源 |
| 双包对比 | `src/mountDiff.ts`、`src/components/DiffViewer.vue` | 两侧独立打开和解锁，按目录合并名字，按需比较内容 |

查看页的 `useUrlSync.ts` 从 URL 片段恢复数据地址、包内路径、展开目录和预览状态。32 位十六进制标识通过后端的 `/treepack/<id>` 路径解析，其余地址相对当前页面解析。路径在界面里是分量数组，在 reader 中是以 `/` 连接的字符串。路径与标题锚点可形成浏览历史，表格筛选、排序、滚动等状态可替换当前条目。浏览器前进、后退时需区分恢复状态和用户发起的新选择。

## 从 `src/a.txt` 的点击反查到 HTTP

[实测 A](../compat/examples.md) 的文件内容来自最后一次 `bytes=172-177`。下面从交互层向下复核这条路径。

| 层次 | 参与组件 | 本例发生的事 |
| --- | --- | --- |
| 目录 | `src/components/FileTreeNode.vue`、`src/components/LeftPanel.vue` | 点击 `src` 触发展开，点击 `a.txt` 传递路径和类型。换 reader 后重载根，直接定位深层路径时补展祖先 |
| 目录状态 | `src/composables/useTreePackData.ts`、`src/types/common.ts` | 只把 `dir`、`dir_index_ref` 当作可展开节点。按目录路径保存排好序的子项，已加载节点再次切换时复用子树 |
| 选择与预览 | `src/components/TreePackViewer.vue` | 合并短时间内的连续选择。先问块属性，再按入口与类型决定是否读内容。请求序号阻止较早完成的旧选择覆盖当前内容 |
| 字节与文本 | `src/composables/useTreePack.ts` | 保留字节，处理非零缓冲区偏移，尝试严格 UTF-8 解码。`a.txt` 的结果交给文本视图 |
| 归档读取 | `src/composables/useTreePackReader.ts` | 纯 TypeScript 适配器使用带引用解析的读操作。根给出 `src` 的子索引位置，子索引给出 `a.txt` 相对区间 `[5,11)` |
| 传输 | `src/utils/cachingRangeSource.ts`、`src/utils/dataRequest.ts` | 对数据区起点 167 加相对偏移，取绝对区间 `[172,178)`。重复读取直接命中缓存 |

**进度数字的口径。** 查看页以数据区起点作为初始已读量，总量为起点加数据区长度。新路径第一次读成功时增加块存储长度，取不到块信息时使用内容长度。子索引、重叠请求、重试和 200 整包回退并不逐一计入。WASM 适配器对两个区间查询返回 0。分析性能要看实际请求日志。

## 打开和解锁

`useTreePackReader.ts` 提供共同的异步接口。它先探测头部，必要时取得 EncInfo。明文和 PBKDF2 共用按区间访问的纯 TypeScript 路径，头部探测与后续解析共享一次打开中的字节缓存。PBKDF2 路径会主动读取 Meta 验证口令。没有口令时先返回需解锁状态。

Argon2id 路径走完整 GET 和 WASM 内存读取器，以文件枚举触发解析。部分原生异常会被映射为口令错误，其他形态可能显示为通用错误。每次重新打开都会建立新的读取上下文。这解释了[样例 B](../compat/examples.md)中重复的头和参数请求，以及本地构建下的错误提示差异。

`useTreePack.ts` 在查看页初始化期间就计算默认路径。根目录命中候选名时可以提前结束，否则可能尝试递归 `files()`。该计算发生在检查最终选中路径之前，显式深链接也会承担这部分代价。模糊搜索在首次打开时还会获取递归文件列表。对比页的两个入口跳过默认路径选择。

## 请求合并与失败处理

以下为 `src/utils/cachingRangeSource.ts` 在这次提交中的策略。窗口、分组数和容量均可独立于文件格式改变。

- **形成批次。** 约 16 ms 内收到的未命中区间会合并重叠或相邻部分。每次请求至多带 128 个合并后的区间。等待上一个索引才能知道地址的读取通常无法进入同一批。
- **解释响应。** 单范围 206 可以从请求起点放置返回字节。多段 206 从各部分的 `Content-Range` 确定位置，缺少的部分再分别请求。多范围只收到一个区间时，能确定位置的部分可以复用。若只收到 200，保留本轮所需切片。
- **处理失败。** 组请求遇到 416 或普通传输异常可回退到单范围。初次请求收到其他明确的 HTTP 数据错误会拒绝该批未完成操作。最终仍缺失的区间向调用者报告失败。
- **缓存。** 多个连续缓存片段可以覆盖一次读取。默认预算 64 MiB，批次结束后才裁剪，单块超过预算也能交付本次调用。注释使用了 LRU 一词，当前代码按起点排序并从低偏移端移除，命中时不调整最近使用顺序。

`src/utils/dataRequest.ts` 负责 HTTP 状态到页面错误的转换。宿主的 `dataRequests` 按精确源选择，按请求和侧别提供策略，避免由自定义头覆盖 Range。已匹配策略的请求禁止自动重定向。没有策略的地址走默认请求。`npm/index.d.ts` 与 `e2e/pages/headers.test.ts` 可用来核对集成边界。

## 为什么跨包目录没有展开

在 `src/composables/useTreePack.ts` 中，`treepack_ref` 在默认文件筛选时属于目录一类，但 `src/types/common.ts` 没有将它列为可展开目录。`TreePackViewer.vue` 只有在类型未知、`file_blob` 或 `external_ref` 时发起内容读取。带类型的树点击与只有路径的深链接因此有不同结果，链接和内联值也受到影响。

另一个差异出现在纯 TypeScript 跨包解析接口。查看器的回调返回带打开状态的对象，其中还包了一层适配器。`../treepack/` 的 `npm/src/reader.ts` 在 `readFileWithRefs` 中检查收到的是否为同类读取器实例。用同一份子包做对照，直接返回 SDK 实例能读出文件，返回含 `kind` 和 `reader` 的对象则得到 `null`。浏览器也只读到子包头。该现象不能推广为格式禁止跨包访问。

`external_ref` 走另一条回调，返回整对象字节。两种回调都使用后端标识到 URL 的映射。WASM 适配器没有接入这两个可选回调。若后续讨论统一目录模型，需同时解决枚举、打开子归档、读取外部文件以及链接跟随的不同结果。

## 内容与周边功能

- **预览选择。** `RightPanel.vue` 与 `src/utils/fileTypes.ts` 区分媒体、结构化二进制和文本。`src/utils/textPreview.ts` 对送入编辑器的长行按 10,000 个 JS 字符串单元截短。下载复用完整字节，专用预览也可能需要完整内容。
- **Markdown。** `MarkdownPreview.vue` 处理文首元数据、Markdown 和清理后的 HTML，并由工具模块处理标题锚点、脚注、数学、表格、图表与内嵌页面。相对资源交给父组件按所选文件的目录读取。页面中的媒体会增加归档读取次数，旧页面的异步渲染结果也需要失效。
- **HTML。** `HtmlPreview.vue` 在沙箱 iframe 中打开 Blob 文档，允许脚本，未启用 `allow-same-origin`。相对样式、脚本、图片等可预先解析，运行期相对 fetch 或 XHR 通过消息由父页面返回字节。嵌套页面要依据当前 HTML 和样式表各自的位置解析路径。
- **对比。** `src/composables/useDiffTree.ts` 只向目录一侧请求子项。相同路径的普通文件先比较可信的原始长度和内容标识。对未定项，每个打开的目录最多自动比较 64 个文件，估算预算 2 MiB，按两侧各自存储与原始长度的较大值求和。超额或失败项保留待核对状态。`src/utils/diffFiles.ts` 在选择时比较实际字节，对 `value` 和 `treepack_ref` 报不支持。
- **历史与评审。** `src/utils/readingHistory.ts` 在本地按源记录最近打开的位置，最多 200 条。`src/review/` 用 IndexedDB 存会话、锚点、笔记和附件，资源键忽略包地址的查询、片段及口令。`treepack.review/v1` 是评审清单的 schema。导出可含 `review.json`、`review.md` 和附件，分享时可另写一份 treepack。清单和历史可能保留口令，不能当作无敏感信息的测试材料。

以上省略了主题、样式和部署服务细节。`../../docs/viewer.md` 的部分早期结构说明提到 `JsonNode.vue`，当前文件树使用 `FileTreeNode.vue` 和惰性目录接口。核对 UI 行为时应以相同版本的实际入口、测试和请求记录为准。
