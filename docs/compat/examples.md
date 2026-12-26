# 从一次点击核对归档字节

以下是参考实现和现有 viewer 的实测结果。可以从[五份小归档](vectors.md)直接取得输入。所有网络记录只计算归档或外部对象的响应体，排除页面、JS、WASM、响应头及预检。请求次数会受缓存和并发影响，字节位置只适用于给出的文件。

## A. 打开、展开、选择、再打开

取 `browse.treepack`。它长 266 字节，包含 `README.md`、`src/a.txt` 和 `src/b.txt`。用能返回单范围 206 的源提供此文件。以全新的查看页打开 `#treepack=./browse.treepack`，等每一步完成后再进行下一步。

| 步骤 | 预期状态 | 新增 HTTP Range | 响应体字节数 |
| --- | --- | --- | ---: |
| 确定版本 | 读到 `(0,2,0)` 和 M = 143 | `bytes=0-31` | 32 |
| 取得元数据和根目录 | `meta.case` 为 `browse`，根下有文件 `README.md` 与目录 `src` | `bytes=24-166` | 143 |
| 自动打开默认文件 | Markdown 显示 `home` | `bytes=167-171` | 5 |
| 点击 `src` | 目录显示 `a.txt` 和 `b.txt` | `bytes=183-265` | 83 |
| 点击 `src/a.txt` | 编辑器显示 `alpha`，文件字节以 LF 结尾 | `bytes=172-177` | 6 |
| 切回 `README.md`，再点 `src/a.txt` | 两次内容均与前一次一致 | 无 | 0 |

### 怎样从文件反查请求

文件头中偏移 20 的 `8f 00 00 00` 表示 143，所以数据区起点为 `24 + 143 = 167`。根索引中 `src` 的相对区间为 `[16, 99)`，换成文件绝对区间是 `[183, 266)`。解压这一段得到以下子目录。

```json
{
  "a.txt": {"type": "file_blob", "range": [5, 11], "compressed": false, "original_size": 6},
  "b.txt": {"type": "file_blob", "range": [11, 16], "compressed": false, "original_size": 5}
}
```

`a.txt` 的起点是 `167 + 5 = 172`，与子索引自身的起点 183 无关。区间 `[172, 178)` 对应 HTTP 闭区间 `172-177`。实际内容为 `61 6c 70 68 61 0a`。`b.txt` 在 `[178, 183)`，上述操作没有请求它。

### 为什么传输量可能超过归档大小

| 条件 | 归档 GET 数 | 响应体合计 | 原因 |
| --- | ---: | ---: | --- |
| 从默认页开始，正常 206 | 5 | 269 B | 探测与 Meta 重叠 8 B，未取 `b.txt` 的 5 B |
| 新页面带 `&path=src/a.txt`，正常 206 | 4 | 264 B | 省去默认文件的 5 B，子索引仍需读取 |
| 从默认页开始，每个 Range 均返回 200 整包 | 5 | 1,330 B | 每次都收到 266 B，重复访问已读的区间仍可命中缓存 |

Python 回调的对照顺序是访问 `meta`、`list_dir("src")`、两次 `read_file("src/a.txt")`。它没有 viewer 的默认预览，依次收到 `(offset, size)` 为 `(0, 32)`、`(24, 143)`、`(183, 83)`、`(172, 6)` 的四次调用。

## B. 改变文件头或目录结构

- **明文 v3。** `plain3.treepack` 与 A 的 Meta 和数据区完全相同，文件头多 8 字节。默认打开请求 `0-31`、`32-174`、`175-179`。读取 `src/a.txt` 时的绝对区间为 `[180, 186)`。
- **加密 v3。** `pbkdf.treepack` 和 `argon.treepack` 的文件头都是 32 B，参数区 40 B，Meta 174 B，数据区从 246 开始。`src` 的相对区间为 `[100, 211)`，`a.txt` 的相对区间为 `[33, 67)`。Python `blob_info` 报告该文件占 34 B，`read_raw_blob` 和 `read_file` 都返回 6 B，因为这里未压缩。
- **先不输入口令，再正确解锁。** 两包都先请求 `0-31` 和 `32-71`。提交口令会重新请求这两段。PBKDF2 路径随后分别取 `72-245`、`246-278`、`346-456`、`279-312`，对应根、默认文件、子索引和目标文件。Argon2id 路径随后一次取整包 457 B，展开和读取目标不再发出归档请求。
- **无根文件。** 另建一包，沿用 A 的 `src`，去掉 `README.md`，加 `misc/x`、`misc/y`，内容各为同名的一个 ASCII 字节，用户元数据为空映射，阈值仍为 2。直接打开 `src/a.txt` 时观测到 `0-31`、`24-120`、`134-294`、`123-128`。其中 `134-294` 同时覆盖 `misc` 与 `src` 的索引。单独用 Python 查询 `src` 时，只需对应的 `212-294`。

## C. 链接、跨包和包外文件

独立构造主包和子包。主包除下表中的条目外，含普通文件 `src/a.txt`（`alpha` 加 LF）和零字节文件 `zero`。子包中只有 `nested.txt`（`inside` 加 LF）。使用本地替身提供子包及外部对象，不向实际存储服务请求数据。

| 主包路径 | 类型与参数 | 核对结果 |
| --- | --- | --- |
| `version` | 裸字符串 `四` | Python 读到 `e5 9b 9b`，纯 TypeScript 返回 `null` |
| `alias` | `symlink`，目标 `src/a.txt` | 默认读取目标路径文本。请求跟随时 Python 和纯 TypeScript 均读到 `alpha` 加 LF |
| `d/link` | `symlink`，目标 `../src/a.txt` | 跟随相对路径后仍读到同一文件 |
| `loop` | `symlink`，目标 `loop` | 默认可读目标文本。Python 跟随返回 `None` |
| `subdir` | `symlink`，目标 `src` | Python 和纯 TypeScript 跟随读取 `subdir/a.txt` 失败 |
| `vendor` | `treepack_ref`，`ref` 为 32 个 `a`，`backend=pymdi` | Python 解析器返回子读取器后能读 `vendor/nested.txt`。viewer 深链接只观察到对子包 `0-31` 的请求 |
| `outside.txt` | `external_ref`，`ref` 为 32 个 `e`，`backend=artifactory`，`original_size=6` | Python 文件列表含此项但普通读取无内容。viewer 从模拟对象读到 `other` 加 LF |

另做一次 Git 打包对照。在临时工作树创建 `file` 和符号链接 `alias → file`，把二者纳入 Git 索引。在 macOS 上，`directory2treepack` 保留 `alias` 链接。`files2treepack` 指定 `alias` 和工作树根作为 `base_dir` 时，仅得到 `file`。`git_directory2treepack` 也只留下一个 `file`。比较路径集合和类型才能发现这个差异。

## D. 写入器边界和变换

| 输入 | 实测结果 |
| --- | --- |
| 默认阈值下，`d/m` 含 99 个叶子，再改为 100 个 | 99 时两层内联。100 时 `d` 变成 `dir_index_ref`，`file_count=100`，`m` 在子索引中仍内联 |
| 一个目录各有一个本地文件、内联值、链接、包外文件和子归档引用，阈值为 5 | `file_count=5`，`files` 仅含本地文件、链接和包外文件 |
| 一个压缩池、相同内容标识、100 个 ASCII `X`。先强制压缩，再指定原样存储 | 第二次仍得到 `compressed=true` 和 17 B 的块。缓存命中影响了显式设置 |
| 普通文件 `p` 内容为单字节 `x`，下一包改为指向 `x` 的符号链接 `p` | `diff_stat` 报修改，`tree_diff` 报 `keep`，按旧文件类型保留 |
| 给 A 尾部追加 `EOT!` 并按实际长度提供 HTTP 响应 | 原来的 `README.md` 仍可读，整包导出报长度不符。只截去 A 末尾 3 字节也出现这组结果 |

这些记录是复查差异的起点。测试新实现时，先说明要比较的是文件字节、条目类型、可解析性、网络成本还是旧客户端的错误行为。
