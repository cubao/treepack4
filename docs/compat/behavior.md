# 读写、路径和引用的行为

本页以参考 Python 包 0.1.8 为主要对照，列出跨端差异。以下接口名称用于描述输入和结果。treepack4 的语言、API 名称和支持范围仍待定。归档结构见[文件格式](format.md)，测试输入见[样例](examples.md)。

## 打开与定位

**接口约定**　`TreePackReader` 可接收本地路径、完整的 `bytes`、HTTP(S) URL 或区间读取回调。回调接收绝对偏移和字节数，返回 `bytes`，总长未知时可取 `-1`。区分以下三种坐标。

| 接口 | 坐标及结果 |
| --- | --- |
| `load_bytes(start, end)` | 整个归档的绝对区间 `[start, end)`，包含实际存储的封装 |
| `blob_offset`、`blob_length` | 数据区相对文件开头的绝对起点和数据区总长 |
| `blob_info(path)` | 文件块相对数据区的 `blob_offset`、存储长度 `blob_size`、`original_size`、`compressed` 和可选 `content_hash` |

**实测**　仅构造回调读取器时没有读取。首次访问 `meta` 或版本信息会加载头和根记录。`meta` 是用户数据，`index` 和 `root_index` 给出顶层索引，分离目录保留为引用。读取一个子目录后复用其索引。同一 Python 实例连续以相同参数读取同一文件，第二次没有新的回调。

### HTTP 的三个入口

| 操作 | 实测结果 |
| --- | --- |
| Python 按需读 | 直接 GET 并发送 Range，不要求先 HEAD。返回 206 时读取，返回整包 200 时抛 `OSError` |
| Python 直接导出远程包 | 发送一次不带 Range 的 GET，要求 200，再从临时副本导出。完整下载后核对归档大小是否等于 `blob_offset + blob_length` |
| viewer 按需读 | 可用 206，也能从 200 整包响应截取目标区间。不同区间可能反复下载整包，见[浏览操作记录](examples.md) |

给 [266 字节样例](examples.md) 末尾追加 4 个字节，或者仅删去子索引最后 3 个字节。保留原头部并让服务器按实际大小报告长度。两者的 `read_file("README.md")` 均返回 `home` 加换行，HTTP 整包导出均报长度不符。局部读取不证明整个归档完整。现有客户端没有通过文件尾定位新版本的约定。

## 同一路径在不同接口中的含义

**实测**　表中 `list_dir` 指在父目录中看到的类型。`files` 递归列出包内文件路径，不递归挂载外部包。`read_file` 使用默认参数。`None` 表示没有可直接返回的内容，它与零长度的 `b""` 不同。

| 索引项 | `list_dir` | 出现在 `files` | `read_file` | `blob_info` |
| --- | --- | --- | --- | --- |
| 内联目录 | `dir` | 仅后代 | `None` | `None` |
| 分离目录 | `dir_index_ref` | 仅后代 | `None` | `None` |
| 本包文件 | `file_blob` | 是 | 还原后的字节，含空文件 | 有 |
| 符号链接 | `symlink` | 是 | 目标路径的 UTF-8 字节 | `None` |
| 包外文件 | `external_ref` | 是 | `None` | `None` |
| 跨包挂载点 | `treepack_ref` | 否 | `None` | `None` |
| 裸字符串 | `value` | 否 | 字符串的 UTF-8 字节 | `None` |
| 路径不存在 | 无条目 | 否 | `None` | `None` |

`read_raw_blob` 仅适用于 `file_blob`。加密包先解封，压缩文件仍保留压缩帧。`read_file_text` 在文件字节上做文本解码，`read_file_json` 再解析 JSON。`file(path)` 返回带文件名、内容和可用摘要的节点，普通读取缺失时还会尝试跨包读取。

`list_dir("")` 列出根的直接子项，缺失路径返回空列表。对已知文件调用 `list_dir` 可能看到 `type`、`range` 等字段被列为 `value`。判断目录时应查看父目录给出的类型。`inline_values` 单独列举内联字符串，`refs` 返回本包内两种引用，两者都遍历分离目录。

**跨端实测**　裸字符串 `"四"` 在 Python 和 WASM 下可读为 UTF-8 字节，纯 TypeScript 0.0.8 的 `readFile` 返回 `null`。三者均能将其列为 `value`。查看器还会按入口限制哪些类型触发内容读取，见[查看器行为](viewer.md)。

## 路径与符号链接

**实测**　普通读取以 `/` 分隔，忽略空分量。`/src//a.txt/` 与 `src/a.txt` 等价，`./src/a.txt` 在没有名为 `.` 的子项时查找失败。直接查路径与解析链接目标采用不同规则。

- 对末端链接，Python 用 `follow_symlink=True`，纯 TypeScript 用 `{followSymlink: true}` 请求跟随。相对目标从链接所在目录解释。`d/link → ../src/a.txt` 可以读到 `src/a.txt` 的内容。
- Python 在解析目标时跳过 `.`，每遇一个 `..` 回退一级，到根后继续回退仍留在根。若根和 `d` 下各有一个 `p`，`d/link → /p` 实测读到 `d/p`，`d/link → ../../../p` 读到根下的 `p`。
- Python 的 40 跳链可达，41 跳、自环、悬空目标返回 `None`。链接作为中间路径分量时不会自动展开。`subdir → src` 后读 `subdir/a.txt`，即使启用跟随也没有内容。

这些是包内查询的历史行为。将链接导出到真实文件系统、把链接用作目录挂载点，都需要另行定义边界。

## 两种外部引用

**接口约定**　`treepack_ref` 指向一个归档，剩余路径相对于子归档根解释。`external_ref` 指向一个单独的对象，`original_size` 只描述大小。解析二者都需要上层认识 `ref` 和 `backend`，但上层返回的对象不同。

| 操作 | 结果 |
| --- | --- |
| 未配置解析器 | 普通文件仍可读。跨包内容无结果，引用本身可从索引和 `refs` 取得 |
| Python 配置返回子读取器的 `ref_resolver` | `files_with_refs` 在挂载路径下展开子文件，`read_file_with_refs("vendor/nested.txt")` 可返回内容。`read_file` 仍不跨包 |
| Python 直接解析包外文件 | 上述解析器不提供文件字节，`read_file_with_refs` 仍为 `None` |
| 纯 TypeScript 配置外部文件处理器 | `readFileWithRefs` 可以从处理器取得文件字节。跨包解析器则要求返回可用的子读取器 |

Python 解析器可以接收 `(ref, backend)` 或第三个口令参数。`all_refs(recursive=True)` 按归档分组，当前包的键为 `None`，可用于检查引用图。引用图去重、递归文件枚举和符号链接的 40 跳上限属于不同操作。**待验证**　多后端同名引用、混合口令、多层循环挂载在各个入口是否有一致行为。

## 生成、变换和导出

**实测与接口约定**　默认明文写出 v2，设置口令写出 v3。写入器接受磁盘文件、内存字节、预压缩文件和特殊条目。设置用户元数据后，先完成压缩准备再生成归档。用同一组逻辑内容比较读回结果，另查那些要求保持原有表示的操作。

| 操作 | 需要分别比较的结果 |
| --- | --- |
| 自动压缩 | 默认级别 3。普通文本 63 字节原样存，64 字节压缩，64 字节的 `.PNG` 按后缀跳过。强制压缩空文件产生 9 字节帧，读回空字节且 `original_size = 0` |
| 按目录打包 | 样例中普通文件链接保留为 `symlink`，空目录和指向目录的链接未出现 |
| 按文件列表或 Git 跟踪列表打包 | 同一工作树里的 `alias → file` 被解析到 `file`，丢失 `alias` 这个名字。见[链接对照](examples.md) |
| `dump(expand=False)` | 复制原归档。可以比较整个文件的字节 |
| `dump(expand=True)` | 将能解析的子文件打入新包，保留主包元数据和主包的 `external_ref`。样例中链接变普通文件，内联值、子包的外部文件及文件自定义属性未保留 |
| `export_to_disk` | 默认在 macOS 上恢复文件和文件链接。启用 `resolve_refs=True` 后还会写出已解析的子文件，链接变成保存目标文本的普通文件。内联值及未获取的包外内容不落盘 |
| `reencrypt` | 已测文件的原始块、摘要、内容标识、链接、内联值和引用得到保留。自定义平铺字段丢失。比较时区分原始块与加密后区间 |
| `tree_diff`、`tree_patch` | 文件和引用按路径比较，补丁生成一个新归档。仅内联值和文件自定义属性不能靠这一流程完整往返。相同字节的文件改成链接时，统计和补丁清单可能给出不同结论 |

## 失败结果

**实测**　短于最小头、魔数不符、未定义版本均触发 `FormatError`。不存在的本地源和回调返回 `bytearray` 触发 `treepack.IOError`。用户元数据中放入 `bytes` 触发 `TypeError`。写端拒绝 7 个 ASCII 字符的口令，但接受 3 个三字节汉字。加密包缺少口令或口令错误时，Python 在首次解析时抛 `PasscodeError`。这些情况都要与“路径未找到”和“读到空文件”分开测试。
