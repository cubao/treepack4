# treepack4

把目录树存成一个支持随机读取的文件。远程客户端可以先取目录，再按路径加载所需文件。**读取 TreePack v1、v2、v3 和 v4，只写出 v4。** 同一份 C++17 核心通过 nanobind 提供 Python 包和命令行工具，也编译为 WebAssembly 供浏览器和 Node.js 调用。

v4 的元数据在文件尾部。正式归档不可变，可以对整个文件按内容寻址。需要持续调试时使用独立的本地工作文件，每次编辑只在末尾追加。完成后用 `squash` 导出当前树，清除历史提交和已删除内容。

**目录按层存储，文件独立压缩和加密。** 例如 `src/a.txt` 和 `src/b.txt` 共用 `src` 节点。小目录可以内联，大目录按名字分成索引页。查单个文件只需沿对应路径取页。`Reader.files` 在需要时才拼出完整路径，`resolve_tree()` 返回带属性的嵌套字典。

## 安装与使用

需要 CPython 3.9 或更高版本。安装 PyPI 发行版时，pip 会优先选用匹配的二进制 wheel。从源码构建需要支持 C++17 的编译器，在项目根目录执行 `python -m pip install .`。

```sh
python -m pip install treepack4
treepack4 pack ./project original.treepack
treepack4 ls original.treepack
treepack4 verify original.treepack
```

在 Pyodide 中可用 `await micropip.install("treepack4")` 安装。wasm32 wheel 内含压缩和加密依赖，支持读取字节串、区间回调和虚拟文件系统里的归档。工作文件限同一个解释器使用。可用版本及限制见[构建说明](docs/development.md#生成发行包)。

### 编辑工作副本

```python
from treepack4 import Reader, checkout, edit, squash

base = checkout("original.treepack", "work.tp4")
with edit("work.tp4", expected_commit=base) as patch:
    patch.put("notes/draft.txt", b"temporary")
    patch.put("notes/result.txt", b"done\n")

with edit("work.tp4") as patch:
    patch.remove("notes/draft.txt")

squash("work.tp4", "release.treepack")
with Reader("release.treepack") as r:
    assert r.read_file("notes/result.txt") == b"done\n"
    assert r.read_file("notes/draft.txt") is None
    print(r.list_dir("notes"))
```

`checkout` 也可以直接从旧版包生成 v4 工作文件。所有新建和导出操作都要求目标路径不存在。工作文件可能仍含旧内容，**对外分享整理后的归档**。默认整理会重建索引并原样搬运可达文件块，包括已有压缩帧和 v4 密文。显式指定 `squash(..., level=9)` 才会逐文件重压。

用当前源码安装的命令行工具，可以把目录清单交给脚本处理，也可以只取文件开头的四个字节。第二条命令输出 `done`，不包含末尾的换行符。

```sh
treepack4 ls release.treepack notes --json
treepack4 cat release.treepack notes/result.txt --range 0:4
```

加密写出使用 `treepack4 pack --encrypt` 或 `create(..., passcode=...)`。一份文档共用一个口令和加密上下文。导出加密 v3 时会重新封装文件块，并复用已有压缩帧。

### 直接浏览未打包的目录

| 命令 | 如何访问输出的 URL | 何时遍历 |
| --- | --- | --- |
| `treepack4 serve ./project --mode range` | `Reader(url)`，可下载为正常 v4 文件 | 启动时遍历文件属性，按请求读取文件内容 |
| `treepack4 serve ./project --mode live` | `LiveReader(url)`，按层列目录、查属性、读单个文件 | 只遍历请求的层级，复访时检查已观察文件的身份、大小和时间戳 |

默认只监听回环地址。URL 包含访问凭据，目录中的隐藏文件也会被提供。live 会话发现变化时抛出 `SourceChanged`，需要重新打开。严格的时间点快照仍需文件系统支持。

### 在浏览器里查看

[`@cubao/treepack4`](npm/README.md) 提供读写 API。[独立的 `@cubao/treepack4-viewer`](viewer/README.md) 依赖它，可以作为 Web Component 或用函数挂到一个容器。查看器支持本地拖放、HTTP Range、逐层 live、加密解锁、文档和源码预览、两包对比与评审批注。

```js
import { mountViewer } from "@cubao/treepack4-viewer";

const viewer = mountViewer(document.getElementById("viewer"), {
  source: "./report.treepack",
  path: "README.md",
});
await viewer.ready;
```

为容器设置高度，例如 `80vh`。从源码试用可运行 `make viewer-dev`。首次构建准备、可选的 Geobuf 解码器和本地 npm 安装见[浏览器使用指南](docs/web.md)。

按 **Ctrl/Cmd+K** 搜索完整路径，方向键选择，回车打开。首次搜索会遍历目录。单包查看时，超过 32 MiB 的包内未压缩明文文件和 live 文件默认[按页查看字节](docs/web.md#分页查看大文件)，可跳到任意页，每页最多读取 4 KiB 文件内容。

## 文档和验证

- [使用指南](docs/usage.md)介绍 Python API、CLI、加密、冲突检查、引用解析和异常恢复。
- [v4 文件规范](docs/spec/v4.md)、[两次提交的字节样例](docs/spec/vector.md)和[目录服务协议](docs/spec/serve.md)给出其他语言实现所需的布局和请求约定。
- [验证记录](docs/verification.md)列出旧版黑盒对照、浏览器验证和 93,041 个文件的增量开销。另有[无需外部数据的复测步骤](docs/verification.md#合成输入回归)。
- [构建、测试与发布](docs/development.md)说明本地测试、CI、源码包、wheel、PyPI 与 npm 发布流程。
- [文档索引](docs/README.md)区分兼容性行为、评审设计和调研资料。项目遵循[独立实现约定](AGENTS.md)，构建和常规测试不依赖相邻仓库或私有数据。
