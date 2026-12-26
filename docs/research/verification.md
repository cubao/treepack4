# 复核记录

本页说明[调研基线](../README.md)的来源和覆盖范围。所有编译、测试和合成数据生成均在临时目录进行。下面的命令供调研者复查。独立实现的常规测试可以直接使用[五份归档](../compat/vectors.md)，不需要安装参考项目。

## 版本和取样

- 参考 Python 包 0.1.8 和原生 CLI 均从 `treepack@4aea6e0` 编译。环境为 macOS arm64、CPython 3.12.10。校验了导入路径及包版本，避免读到环境中其他版本的可编辑安装。
- `topbind-mini@64118ff` 的 `frontend/viewer/package-lock.json` 指定 `@topbind/treepack@0.0.8` 和 `@topbind/treepack-core@0.1.0`。前者从 `treepack@e0f213ce7700377e7f7ba033bdda04860d07f485` 构建，后者从 `4aea6e0` 用 Emscripten 6.0.13-git 重建。`git rev-parse e0f213c:npm/src 4aea6e0:npm/src` 返回两个相同的 Git 树对象 `7265c6473a2d4d0037e9f00d1bc4fbf21adaae95`。
- 浏览器使用 viewer 0.5.37 的生产构建，Node.js 26.13.0、Vue 3.5.17、Playwright 1.64.1 和 Chromium 153.0.8010.12。两个归档依赖使用上述本地构建，其余前端依赖按锁文件的版本和完整性摘要安装。未比较已发布的私有 npm 二进制包。
- 跨包用语在两仓库的跟踪文件中按 `external_treepack` 检索，未发现对应的格式类型。`treepack_ref` 出现在旧版 Python 工具、当前格式说明及读写端。`external_ref` 用于包外文件。

## 自带测试

下列各行是不同入口的结果。后续几组测试有交集，不宜把所有数字加起来当作独立用例总数。

| 运行位置 | 操作 | 结果 |
| --- | --- | --- |
| treepack | 下方六个 Python 测试模块 | 119 项通过 |
| treepack | 原生 CLI 两个测试模块，排除 Vim，使用下列四包完整比对 | 10 项通过，1 项未选 |
| treepack | `node tests/test_wasm_core.mjs` | 脚本报告全部成功，87 条通过记录 |
| treepack 的 `npm` | `test/compat.test.mjs`、`test/encryption.test.mjs` | v1、v2 冒烟检查，v3 PBKDF2 正确及缺失或错误口令检查通过 |
| viewer | `npm run build:app`、`npm run test:app` | 类型检查和生产构建成功，8 项通过 |
| viewer | `tsx --test e2e/*/*.test.ts`，tsx 4.23.13 | 16 项通过，包含上一行的 8 项。上传使用测试替身 |

### Python 与原生 CLI 复核命令

在两个相邻目录中取得上表指定版本的干净副本。从 treepack 副本根目录执行。假设已在独立 Python 环境中安装该副本的 wheel 和 pytest，并已提供 CMake、C++17 工具链。`TREEPACK_TEST_DATA` 目录只放下表四份旧包。

```bash
NO_PROXY='*' python -m pytest -q tests/test_refs.py tests/test_symlink.py \
  tests/test_encryption.py tests/test_http_export.py tests/test_diff.py tests/test_offload.py

cmake -S . -B build/cli-native -DTREEPACK_BUILD_PYTHON=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build/cli-native --parallel 4
samples=$(mktemp -d)
cp ../topbind-mini/frontend/viewer/e2e/*/*.treepack "$samples/"
TREEPACK_TEST_DATA="$samples" TREEPACK_TEST_EXHAUSTIVE=1 \
  python -m pytest -q tests/test_native_cli.py tests/test_native_cli_extended.py -k 'not vim'
```

### 前端复核入口

在 `treepack` 副本中构建 `npm` 下的纯 TypeScript 包，执行 `bash build_wasm.sh` 后在 `npm-core` 构建 WASM 包。两个包的构建命令均为 `npm run build`。保持 `topbind-mini/pages/` 与 `frontend/viewer/` 的相对目录结构，viewer 构建会用到两者。将上述两个包接入 viewer 依赖，再执行表中构建和测试命令。构建产物中的 `base.treepack` 和 `current.treepack` 可供双包检查。

## 独立交叉检查

四个原有样本位于 `../topbind-mini/frontend/viewer/e2e/`。读取它们的头、目录、内容和声明长度，没有将原文件或内容搬入 treepack4。

| 路径 | 版本 | 文件数 | 数据区起点 | 数据区长度 | 总长 |
| --- | --- | ---: | ---: | ---: | ---: |
| `markdown-toc/toc.treepack` | v1 | 3 | 125 | 2,293 | 2,418 |
| `mermaid-pele/pele.treepack` | v1 | 1 | 98 | 1,055 | 1,153 |
| `sticky-and-images/sticky.treepack` | v1 | 36 | 386 | 5,365 | 5,751 |
| `table-modal/table-modal.treepack` | v1 | 4 | 144 | 2,654 | 2,798 |

Python、纯 TypeScript 和 WASM 分别枚举路径并读取每个文件，44 个文件的路径和内容摘要一致。原生 CLI 也与 Python 逐文件比较了输出字节。反方向上，Python 能读取 WASM 写出的两个 viewer 对比样例，均为 v2，各含 5 个文件。

**合成样例。** 重新从 Markdown 提取五个归档，检查大小、SHA-256、用户元数据、路径和还原内容。Python 与 WASM 均读通五个，纯 TypeScript 读通除 Argon2id 外的四个，直接读取 Argon2id 会明确报不支持该 KDF。另用 Python 回调记录偏移和长度，用本机 HTTP 服务分别返回正常区间、忽略 Range、额外尾部和缺失尾部，结果见[行为对照](../compat/behavior.md)。

**浏览器。** 在全新浏览器页面挂载生产构建，由 Playwright 在本地应答页面资源和测试数据。没有向真实后端发请求。23 个场景分两组观察，关键步骤可按[样例 A 至 C](../compat/examples.md)重放。

| 场景组 | 操作与核对项 |
| --- | --- |
| 14 个 | 默认打开与重复选择、200 整包、显式路径、有两个分离目录的深链接、Markdown 图片和文内跳转、引用树点击与两类深链接、明文 v3、PBKDF2 重试、Argon2id 错误和成功路径、403、二进制对比 |
| 9 个 | 唯一嵌套文件、默认文件优先级、唯一根文件与子目录并存、模糊搜索、内联值深链接、旧路径和后退、唯一内联值、无法按 UTF-8 解码的内容、HTML 内相对脚本和运行期取数 |

**范围读取。** 另向 viewer 的字节读取层提供可控的 800 字节响应体。并发请求 `[0,3)` 和 `[9,12)`，核对区间头及返回字节。

| 应答条件 | 观察 |
| --- | --- |
| 200 全量，或各段逆序的完整 multipart 206 | 一次 `bytes=0-2,9-11`，重复读取命中缓存 |
| multipart 缺第一段 | 仅补 `0-2` |
| 多范围只返回首段的 206 | 能看到 `Content-Range` 时只补第二段，不能确定位置时分别补两段 |
| 首次多范围返回 416 或传输异常 | 改为逐段请求。返回 410 时整批失败，不重试 |
| 三段重叠或相邻，或 129 段分离 | 前者合并为一个范围，后者分为 128 段和 1 段两批 |
| 缓存预算 4 B，先取两个各 3 B 的分离段 | 两段当次均可用，下一轮高偏移段命中，低偏移段需重取 |

## 证据边界

本次验证的是参考工具和现有查看器，treepack4 尚无读写实现。浏览器使用模拟响应，不能推断公网延迟、生产 CORS 行为、私有服务鉴权或发布包的错误文案。真实用户归档、大端平台、超大偏移、复杂循环挂载和多层混合口令仍需专项样本。文件尾增量更新、符号链接统一方案及 `.rrd` 的设计比较留待下一阶段讨论。
