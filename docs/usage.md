# 使用 treepack4

用 `python -m pip install .` 从项目目录安装。Python 包、命令行工具都叫 `treepack4`。`python -m treepack4` 和 `treepack4` 等价。包版本和归档格式版本独立。

## 从一个旧包开始

```python
from treepack4 import Reader

with Reader("browse.treepack") as r:
    print(r.version, r.meta)
    print(r.list_dir())
    print(r.list_dir("src"))
    assert r.read_file("src/a.txt") == b"alpha\n"
    print(r.resolve_tree())
```

可以使用[五个独立样例](compat/vectors.md)中的 `browse.treepack`。读端按文件头识别版本。v1 至 v3 的元数据在前部，v4 的根和尾记录在末尾。打开旧包不会改写它，旧版读取器也不能读取 v4。

`Reader` 接受文件路径、完整 `bytes`、HTTP(S) URL 和 `read_at(offset, length) -> bytes` 回调。v4 回调还需要给出 `size=归档总长度`。回调坐标相对文件开头，参数二是字节数。`read_range(path, start, end)` 和 `load_bytes(start, end)` 的第三或第二个位置参数是排他终点。

| 需求 | 调用 |
| --- | --- |
| 只看一层 | `list_dir(path)` 返回 `Entry(name, type)`。目录类型为 `dir` 或 `dir_index_ref` |
| 取属性、列整树 | `stat(path)` 返回条目副本，`walk()` 给出根下所有路径与类型，`resolve_tree()` 生成完整嵌套映射，保留文件描述和引用 |
| 读文件 | `read_file(path)` 得到解码字节，缺失返回 `None`，空文件返回 `b""`。另有 `read_file_text` 和 `read_file_json` |
| 查文件区间 | `blob_info(path)` 描述存储区间。v1 至 v3 需加 `r.blob_offset` 才得到绝对偏移，v4 的 `blob_offset` 为 0 |
| 对比编码结果 | `read_stored(path)` 取得存储字节，`read_raw_blob(path)` 去掉加密封装，保留压缩帧 |
| 验证整包 | `verify()` 校验可达页与本包文件，返回本地文件块条目数。`verify(decode=False)` 只核对存储范围及已有摘要，不验证文件解封和解压 |

### 怎样选择读取方式

查已知的文件时直接用 `stat("src/a.txt")` 或 `read_file("src/a.txt")`。索引按目录分层，先查 `src`，再查 `a.txt`。小目录可以内联，较大的目录按名字范围分页。`list_dir("src")` 枚举这一层。只要路径时用 `r.files`，它会拼出完整路径，跳过内联值和子归档挂载点。需要属性时再用 `resolve_tree()`。

首次访问元数据时选定提交。若要在编辑前固定工作文件的快照，先读取 `base = r.commit`，再用 `edit(path, expected_commit=base)` 追加。原读取器仍能看到旧内容。查看新提交需重新创建读取器。

读取器缓存解码后的目录页。`files`、`walk()` 和 `resolve_tree()` 展开整树时会合并读取相邻目录页。顺序读取本地小文件时还会预读相邻字节。`clear_cache()` 清除目录页、预读和最近一次小文件的缓存，保留选定的根。在读取调用返回后清理缓存。若在加载目录页或 `verify()` 校验文件的区间回调中调用 `clear_cache()`，读取器会抛出 `RuntimeError`，保护正在遍历的索引。

`page_size` 控制写出时单页目录索引的目标大小，按压缩前的字节计，默认 **8 KiB**。页面大小没有固定对齐要求，单个大条目可能超过预算。频繁修改小文件可以试 `page_size=4096`，远程访问时可适当增大以减少请求次数。`create`、`pack`、`edit`、`squash` 和 `checkout` 接受 512 B 至 16 MiB 的预算。这个参数不改变文件块的大小或编码方式。

每个文件独立压缩和加密。未压缩的明文块可直接局部读取，局部响应无法证明整个文件的 SHA-256。压缩或加密文件须先完整解码。默认单文件解码上限 512 MiB，信任数据来源后可在 `Reader` 设置 `max_file_size`。读取或整理原样块时可按片处理大文件。单个索引的存储长度和解压长度上限各 128 MiB，路径至多 256 层。

### 路径与三类链接

路径用 `/` 分隔。普通文件读取不发出外部请求。`symlink` 默认返回目标文本，显式指定 `follow_symlink=True` 才跟随末端链接，最多 40 跳。v4 中以 `/` 开头的目标从包内根解释，旧包保留[历史路径语义](compat/behavior.md)。`external_ref` 表示单个包外对象，`treepack_ref` 表示另一个包的挂载点。二者保持原标签。

```python
from treepack4 import Reader

with Reader("child.treepack") as child, Reader(
    "main.treepack",
    ref_resolver=lambda ref, backend: child if (ref, backend) == ("lib", "local") else None,
    external_resolver=lambda ref, backend: b"sample" if (ref, backend) == ("note", "mem") else None,
) as parent:
    paths = parent.files_with_refs()
    data = parent.read_file_with_refs("vendor/a.txt")
    tree = parent.resolve_tree(resolve_refs=True)
```

`ref_resolver` 返回子读取器，生命周期由调用方管理。`external_resolver` 返回 `bytes` 或 `None`。`files` 和 `refs` 只枚举当前归档。要求展开整树时，缺失解析器、循环或过深的跨包挂载会抛 `ResolutionError`。按路径查不到目标时返回 `None`。`squash` 保留外部标识，不下载目标。

`max_file_size` 约束文件读取返回的字节数，包括内联值和未跟随的链接目标编码为 UTF-8 后的长度。跨包读取取沿途读取器设置的最小值，直接读取子包仍用它自己的上限。外部解析器的返回值也会检查，解析器自身应限制下载量。

## 本地工作文件与整理

```python
from treepack4 import Reader, create, edit, squash

with create("work.tp4", work=True, meta={"project": "demo"}) as first:
    first.put("src/a.txt", b"alpha\n", attributes={"language": "text"})
    first.put("notes", b"private draft")
    first.mkdir("empty")

with edit("work.tp4", expected_commit=first.commit) as patch:
    patch.remove("notes")
    patch.move("src/a.txt", "src/first.txt")
    patch.put("src/b.txt", b"beta\n")
    patch.set_meta({"project": "demo", "ready": True})

squash("work.tp4", "final.treepack")
with Reader("final.treepack") as final:
    assert not final.is_work and final.generation == 1
    assert final.read_file("src/first.txt") == b"alpha\n"
    assert final.read_file("notes") is None
    assert final.verify() == 2
```

`create` 和 `pack` 默认生成不可修改的归档。需要本地调试时使用 `work=True`，或对已有包使用 `checkout(source, new_path)`。创建、整理、恢复均要求输出路径不存在。工作文件应为本地普通文件，不能是符号链接或有其他硬链接。

- `put` 接受字节，`put_file` 接受磁盘路径。自动压缩从 64 字节开始尝试，帧更小时才选用。按磁盘文件导入时，未加密且大于 64 MiB 的文件默认分段原样写入。`compress=False` 总是原样存储，`compress=True` 强制压缩。加密及强制压缩路径需要为单个文件分配内存。
- `mkdir` 保留空目录。`move` 复用原文件块，目标不得存在。`remove` 删除非空目录时须带 `recursive=True`。`set_meta` 整体替换用户映射。`value`、`symlink`、`mount`、`external` 分别写内联字符串、链接、子包引用和包外文件引用。
- 每次 `edit` 按调用顺序暂存一批操作。正常离开上下文后发布一次追加，`writer.commit` 此时才可用。操作失败时让异常退出上下文。提交时校验工作文件身份和基准，若另一写入者已先提交，抛 `ConflictError`。重新读取后由上层决定如何合并。
- `put`、`put_file`、`put_stored` 会在源文件检查和写入成功后才登记文件块。若在事务内捕获了路径冲突、属性无效或写入失败等异常，这次失败写入的字节会从暂存文件截掉。若无法截回，事务会关闭，不能继续发布。
- 工作文件只追加，旧内容和删除项仍可能在历史区间。一次新建事务内反复覆盖后也可能留下不可达块。**分享和按内容寻址前用 `squash` 导出到新路径。** 默认合并读取连续的有效区间，原样复制文件块，重新组织元数据。显式 `level=9` 等参数才会逐文件解码重压。
- 新导出会重新生成随机文件标识。`commit` 用于选定基准，存储系统的内容地址应根据最终整个文件计算。同一棵树的两次导出可能有不同的字节和内容地址。

### 加密

```python
from getpass import getpass
from treepack4 import Reader, create, edit, squash

secret = getpass()
with create("private.tp4", work=True, passcode=secret) as w:
    w.put("a", b"original")
with edit("private.tp4", passcode=secret) as w:
    w.put("b", b"another")
squash("private.tp4", "sealed.treepack", passcode=secret)
with Reader("sealed.treepack", passcode=secret) as r:
    assert r.is_encrypted and r.verify() == 2
```

每份文档共用一个口令和一种加密方式。默认使用 Argon2id 派生密钥，可在新建时选择 `kdf="pbkdf2"`。封装采用 ChaCha20-Poly1305。`put_stored` 接受已经封装的完整存储块，必须使用当前文档的密钥上下文。即使口令相同，不同盐派生的密钥也不同。调用方负责一致性，写端不逐块解封。可用 `verify()` 完整检查。详见[加密封装](spec/v4.md)。

导出旧包时使用 `squash(old, new, passcode=...)` 或 `checkout`。加密 v3 的关联数据与 v4 不同，需要解封和重新加密，已有 zstd 帧可保留。极少数旧块若同时缺少 `original_size` 和 zstd 帧内的长度，导出时会解压一次以确定长度。所有 v4 文件条目均有原始长度，默认整理无需这个步骤。

### 命令行

`treepack4 --version` 显示安装的包版本，`treepack4 info` 显示归档的格式版本。运行 `treepack4 patch --help` 可查看每个操作的参数和执行顺序。

```sh
treepack4 pack ./project original.treepack
treepack4 checkout original.treepack draft.tp4
treepack4 patch draft.tp4 --put src/a.txt ./updated.txt --mkdir tmp --remove tmp
treepack4 info draft.tp4
treepack4 squash draft.tp4 release.treepack
treepack4 ls release.treepack src
treepack4 ls release.treepack src --json
treepack4 cat release.treepack src/a.txt
treepack4 verify release.treepack
```

`pack --work` 直接创建工作文件。`pack --encrypt` 加密写出，未设 `TREEPACK4_PASSCODE` 时提示输入。其他命令可添加 `--ask-passcode` 或从该环境变量读取。口令不作为命令行参数传入。`patch --base HASH` 要求给定的基准提交，`--recursive` 允许移除非空目录。`squash --level N` 强制重压。`info` 和 `recover` 输出 JSON，`cat` 原样写二进制标准输出。

`pack --meta` 和 `patch --meta` 接受一个 JSON 对象。各层对象中的键都要唯一，浮点数必须有限。遇到重复键、`NaN` 或溢出为无穷大的数字时，命令以参数错误退出，保留原工作文件。

`cat release.treepack src/a.txt --range 0:4` 取解码后的前四个字节，终点不计入结果，越界会报错。偏移按字节计算，可能截断 UTF-8 字符。普通未压缩、未加密的文件可局部读取，局部读取不校验整文件摘要。压缩或加密的文件需要完整解码再切片。HTTP 归档也可用此参数，打开时仍会预读文件尾部的索引区域。live 服务使用 `treepack4 cat --live "$URL" src/a.txt --range 0:4`。

`ls` 默认每行输出类型、制表符和名称。若标准输出的编码无法表示某个名称，该名称会显示为带引号的 JSON 字符串。脚本可以用 `ls --json` 获取形如 `[{"name": "a.txt", "type": "file_blob"}]` 的数组，保留名称中的制表符和换行符，空目录返回 `[]`。

退出码成功为 0，读取或写入失败为 1，参数解析错误为 2。默认对空目录执行 `ls` 和对空文件执行 `cat` 都会成功且无输出。路径不存在、对文件执行 `ls` 或对目录执行 `cat` 时，命令返回 1，把原因写入标准错误。Python 的 `Reader.list_dir()` 仍对缺失路径返回空列表。

### 异常恢复

正常读取遇到损坏、缺失尾记录或多余尾部字节时会报错。用 `treepack4 recover damaged.tp4 restored.treepack` 显式向前寻找最近可验证的提交。命令会校验历史指针、根和可达内容，输出所选代号、原提交标识及跳过的字节数。恢复导出到另一个路径，保留输入。最坏情况下会扫描整个工作文件。若提交的最终同步报错，先重新检查磁盘上的提交再决定是否重试。

## 浏览尚未打包的目录

```sh
treepack4 serve ./project --mode range
treepack4 serve ./project --mode live
```

两条命令分别在独立终端运行。第一条输出的 URL 可直接交给 `Reader(url)`、`treepack4 ls URL` 或 `treepack4 squash URL saved.treepack`。第二条用 `LiveReader(url)`、`treepack4 ls URL --live` 或 `treepack4 cat URL src/a.txt --live`。命令行每次调用都会打开新会话，要跨操作检查变动需复用同一个 `LiveReader`。

```python
from treepack4 import LiveReader, SourceChanged

tree = LiveReader(live_url)
try:
    print(tree.list_dir())
    print(tree.list_dir("src"))
    print(tree.read_file("src/a.txt"))
except SourceChanged:
    print("目录已经变化，请重新打开")
```

`LiveReader` 默认每次最多读取 512 MiB 文件内容，可用 `max_file_size` 按字节调整。更大的文件可以分段调用 `read_range(path, start, end)`，上限只约束本次的字节数。每个会话、目录或描述符的 JSON 响应上限为 32 MiB。没有 `Content-Length` 的响应也受这些限制。

无需网络时用 `Folder(directory)` 直接按层访问，或用 `v = VirtualArchive(directory)` 和 `Reader(v, size=v.size)` 读取虚拟归档。`serve(directory, mode="live")` 返回已绑定的服务器对象，访问地址为 `server.url`，在上下文中调用 `server.serve_forever()` 开始处理请求。

两种服务均为本地调试工具。默认绑定回环地址，URL 含临时访问凭据。目录内的隐藏文件也会暴露。live 固定已展示路径的身份、大小和时间戳，复访时检查，不保证整棵目录处于同一个历史时刻。完整约定和限制见[服务协议](spec/serve.md)。
