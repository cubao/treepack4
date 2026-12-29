# 构建、测试与发布

项目以 `treepack4` 作为 Python 发行名、导入名与命令名。包版本见 [pyproject.toml](../pyproject.toml)，v4 归档三元组使用 `0.4.0`。运行时不加载参考项目、测试数据或本地开发工具。

## 本地构建

装有 GNU Make 和 uv 时，可直接在仓库根目录运行以下目标。默认创建 Python 3.12 的 `.venv`。用 `make build PYTHON_VERSION=3.13 VENV=.venv313` 可单独选择环境。

| 命令 | 作用 |
| --- | --- |
| `make lint_install` | 安装 pre-commit 和当前仓库的 Git 提交钩子 |
| `make lint` | 检查所有受版本控制的文件 |
| `make build` | 编译并可编辑安装 Python 包和测试依赖 |
| `make test` | 构建后运行 pytest |
| `make package` | 在 `dist/` 生成源码包及当前解释器的 wheel |
| `make pyodide` | 用 cibuildwheel 交叉构建 wasm32 wheel，并在 Node.js 里安装和测试 |
| `make install` | 从当前源码常规安装到选定环境 |

目标名称参考 treepack 的 `Makefile`（提交 `4aea6e09a2930bf248e2c0e9f57db5a88da38613`），采用独立的本地构建环境。

也可以直接使用 pip。使用 CPython 3.9 以上、C++17 编译器与 CMake 3.18 以上。pip 在隔离构建环境里安装 scikit-build-core、nanobind 和提供 nlohmann/json 头文件的 Python 包。原生平台的运行依赖为 zstandard 和 cryptography。

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -U pip
python -m pip install -e ".[test]" pre-commit build twine
pre-commit install
pre-commit run --all-files
python -m pytest -q
python -m treepack4 --help
```

Windows 可用 `.venv\Scripts\Activate.ps1`。修改 C++ 后重新运行 `python -m pip install -e ".[test]"`。无需其他仓库、授权或下载样本就能运行测试。外部语料的可选检查见[验证记录](verification.md)。

| 路径 | 职责 |
| --- | --- |
| [cpp/format.cpp](../cpp/format.cpp)、[cpp/metadata.cpp](../cpp/metadata.cpp) | 识别版本、读写头尾、验证整数范围、解析 MessagePack |
| [cpp/decode.cpp](../cpp/decode.cpp)、[cpp/encode.cpp](../cpp/encode.cpp) | 解析层次索引和旧版描述，组织 v4 目录页、分片和根记录 |
| [cpp/index.cpp](../cpp/index.cpp) | 旧版条目归一化、分片定位、延迟加载、路径编辑和目录页复用 |
| [cpp/bindings.cpp](../cpp/bindings.cpp) | nanobind 类型转换、索引加载和保存回调 |
| [reader.py](../src/treepack4/reader.py)、[writer.py](../src/treepack4/writer.py) | 数据源、快照选择、事务、落盘同步、恢复和按区间整理 |
| [_codec.py](../src/treepack4/_codec.py) | 使用现有库完成 zstd 编解码、密钥派生和认证加密 |
| [folder.py](../src/treepack4/folder.py)、[server.py](../src/treepack4/server.py) | 目录观察、虚拟字节布局和 HTTP 服务 |
| [_source.py](../src/treepack4/_source.py)、[live.py](../src/treepack4/live.py) | 本地与远程字节源、HTTP 响应校验和 live 会话客户端 |
| [公共类型声明](../src/treepack4/__init__.pyi)、[命令行](../src/treepack4/cli.py) | Python 和终端入口 |

构建与检查的组织方式参考 notshapely 在 `ecee9db8dd49bab64f5f65b7f345147eae237065` 的 [pyproject.toml](https://github.com/cubao/notshapely/blob/ecee9db8dd49bab64f5f65b7f345147eae237065/pyproject.toml)、[提交前检查](https://github.com/cubao/notshapely/blob/ecee9db8dd49bab64f5f65b7f345147eae237065/.pre-commit-config.yaml)和 [wheel 流程](https://github.com/cubao/notshapely/blob/ecee9db8dd49bab64f5f65b7f345147eae237065/.github/workflows/wheels.yml)。

## 可选浏览器检查

```sh
python -m pip install playwright
python -m playwright install chromium
python scripts/browser_smoke.py
```

可用 `PLAYWRIGHT_CHROMIUM` 指定已安装的 Chromium 可执行文件。脚本只启动本地临时目录和回环服务，跨源读取普通 v4 的多个区间，并验证已列出文件改写后 live 会话失效。

## 生成发行包

```sh
python -m build
python -m twine check --strict dist/*.tar.gz dist/*.whl
```

默认先生成源码包，再解开源码包构建当前解释器的 wheel。请在新虚拟环境中安装对应平台和 CPython 版本的 wheel，执行 `python -m pip check`、`python -m pytest -q` 和 `treepack4 --help`。离线使用说明随 wheel 安装在 `treepack4/docs/usage.md`。源码包包含 C++ 源文件、合成向量和测试，不包含外部数据集或调研源码。

[Tests](../.github/workflows/test.yml) 运行格式检查、三系统安装测试、Linux 上的 Chromium 验证和独立源码包测试。[Wheels](../.github/workflows/wheels.yml) 在 PR 上补测 manylinux2014 和 Pyodide。推送版本标签或手动运行时默认构建下表中的全部 wheel 和一个源码包。标签推送只生成发行物。

| 平台 | 架构 | CPython 版本 |
| --- | --- | --- |
| Linux，manylinux_2_28 构建镜像 | x86_64 | 3.9–3.14 |
| Linux，manylinux2014，glibc 2.17 起 | x86_64 | 3.9–3.14 |
| macOS | arm64 | 3.9–3.14 |
| Windows | x64 | 3.9–3.14 |
| Pyodide | wasm32 | 3.13、3.14、3.15（预览运行时） |

原生 wheel 逐一安装后运行完整测试。Pyodide 在 Node.js 中为每个 Python 版本安装 wheel，测试 v1–v4 样例、认证加密、追加、恢复和整理。运行 `make pyodide` 需要 Node.js 24 和网络，首次构建会下载对应的交叉编译环境。用 `CIBW_BUILD='cp313-*' make pyodide` 可只测试一个版本。

Pyodide 的 [CMake 配置](../cmake/pyodide.cmake)固定并校验 zstd 和 Botan 源码。zstd 解码器与 npm 构建共用，密钥派生和认证加密调用 Botan 的 C 接口。只有 Botan 自身使用 C++20。两份依赖许可安装到 `treepack4/licenses/`。

在已经加载 `micropip` 的 Pyodide 中执行 `await micropip.install("treepack4")`。可直接向 `Reader` 提供字节、区间回调或虚拟文件路径。虚拟文件系统没有跨进程文件锁，工作文件限同一个解释器内使用，输出时会独占创建新文件并复制暂存内容。浏览器刷新前应把结果从内存文件系统导出。需要提供 HTTP 服务时，在原生 Python 环境中运行 `treepack4 serve`。

## 从 dev 发布

在 PR 中更新版本，检查通过后用 squash 合入 `dev`。使用已登录且有权运行仓库工作流的 GitHub CLI，按需选择以下命令。两者都会请求正式发布。

| 命令 | 工作流 | 发布内容 |
| --- | --- | --- |
| `make release_to_pypi` | [Wheels](../.github/workflows/wheels.yml) | `treepack4` 源码包、原生和 Pyodide wheel |
| `make release_to_pypi MANYLINUX2014_ONLY=true` | [Wheels](../.github/workflows/wheels.yml) | 给同一版本补发 manylinux2014 wheel，跳过已存在的文件 |
| `make release_to_npm` | [WebAssembly and viewer](../.github/workflows/npm.yml) | `@cubao/treepack4`、`@cubao/treepack4-viewer` |

这两个目标通过 `gh workflow run` 传入 `publish=true`，从远端 `cubao/treepack4` 的 `dev` 分支构建，不会上传本地文件。命令返回后，在 [Actions](https://github.com/cubao/treepack4/actions) 核对提交和发布结果。只有正式发布任务能申请 OIDC 临时身份。推送分支或标签、拉取请求和默认的手动运行都不会上传。发布入口参考 notshapely 的 [Makefile](https://github.com/cubao/notshapely/blob/ecee9db8dd49bab64f5f65b7f345147eae237065/Makefile)。

### 发布到 PyPI

1. 确认 [pyproject.toml](../pyproject.toml) 中的发行名、版本、[包介绍](package.md)和项目授权条款。第三方许可文件仅覆盖对应依赖。补发前确认 `dev` 的版本、源码和 Python 版本要求与已发布版本一致。
2. 首次发布前，在 PyPI 设置[待定发布者](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/)。项目填 `treepack4`，仓库填 `cubao/treepack4`，工作流文件名填 `wheels.yml`，环境填 `pypi`。已有项目可在项目设置中配置 [Trusted Publisher](https://docs.pypi.org/trusted-publishers/)。
3. 可先执行 `gh workflow run wheels.yml --repo cubao/treepack4 --ref dev -f publish=false` 验证发行物。正式发布用 `make release_to_pypi`，源码包和各平台 wheel 均通过安装测试后才会上传。

## WebAssembly 和两个 npm 包

根目录的 npm workspace 仅用于开发，不发布。[`npm/`](../npm/README.md) 构建 `@cubao/treepack4`，[`viewer/`](../viewer/README.md) 构建 `@cubao/treepack4-viewer`。查看器通过公开的包名依赖核心，发布清单中没有相邻目录路径。使用方法和本地 Geobuf 联调见[浏览器指南](web.md)。

工具链需要可执行的 `emcmake`、`cmake`、`ninja`、`uv`、Node.js 22.13 以上和 npm。CI 使用 Emscripten 6.0.13、Node.js 24 以及 Python 3.12。首次构建需要下载已锁定的 npm 依赖、nlohmann/json 头文件和带 SHA-256 校验的 zstd 1.5.7 源码。若已有同版本 zstd 源码，可设置 `WASM_FLAGS=-DFETCHCONTENT_SOURCE_DIR_ZSTD=/absolute/path/to/zstd`。

| 命令 | 结果 |
| --- | --- |
| `make wasm` | 用 [Emscripten 配置](../wasm/CMakeLists.txt) 构建 `build/wasm/treepack4.{mjs,wasm}`，复用 C++ 的版本识别、索引、编辑、整理和元数据编码 |
| `make npm` | 从锁文件安装依赖，依次生成两个包的 ESM、类型声明和运行时资源 |
| `make npm-lint`、`npm run format` | 前者检查 JS、TypeScript、样式和 Web 配置，后者执行格式化 |
| `make npm-test` | 构建两个 npm 包和 Python 扩展，运行 Node 测试以及 Python 和 WASM 双向读写 |
| `make viewer-dev`、`make viewer` | 启动 Vite 本地服务器，或生成使用相对资源路径的 `build/demo/` |
| `make viewer-test` | Chromium 访问生产构建，连接本地 Range、live 服务。装有可选依赖时验证地图与 GeoJSON，否则验证降级提示 |
| `make npm-pack` | 在 `dist/npm/` 生成两份 tarball，安装到工作区之外，再验证 Node、类型声明和 Vite 打包 |
| `make npm-dry-run` | 对两个待发布的新版本做 `npm publish --dry-run`，不上传。已发布的版本会被 npm 拒绝 |

在已有 `.venv` 里安装 Playwright，然后可一次执行与 CI 相同的检查。已安装 Chromium 时可指定 `PLAYWRIGHT_CHROMIUM`，省去下载浏览器。

```sh
make build
uv pip install --python .venv/bin/python playwright
.venv/bin/python -m playwright install chromium
make npm-lint npm-test viewer-test npm-pack
```

WASM 入口使用两条加载路径。异步读取器按需向 C++ 索引提供已验证的页。批量枚举时同时取得同一层缺失的页引用。工作文件的原始字节已在内存中，可在同步编辑时通过回调直接取得涉及的页。校验和整理使用按物理偏移排列的文件块，合并连续区间，默认保持文件编码。Zstandard 在 WASM 内运行。加密部分使用浏览器 Web Crypto、`hash-wasm` 和 `@noble/ciphers`。

独立实现以[查看器行为清单](compat/viewer-features.md)和合成测试为依据。工程接入参考了以下两个固定版本。

- notshapely [ecee9db8](https://github.com/cubao/notshapely/tree/ecee9db8dd49bab64f5f65b7f345147eae237065) 的 `Makefile`、`CMakeLists.txt`、`.github/workflows/npm.yml`、`npm/package.json` 和 `npm/index.{mjs,d.ts}`，用于确认 WASM 资源打包、类型声明及 Geobuf 接口。
- modern-monaco [cf496f39](https://github.com/esm-dev/modern-monaco/tree/cf496f39e70615d2b4ad23fe1bebee4bb6fa6d87) 的 `README.md`、`package.json` 和 `src/core.ts`，用于确认按需加载的编辑器、样式和 worker 入口。

### 发布到 npm

[WebAssembly and viewer](../.github/workflows/npm.yml) 联合发布两个包，先发核心，再发依赖它的查看器。普通推送、拉取请求和手动分支构建都测试打包产物，保留两份 npm 压缩包与静态查看页。推送标签本身不会发布。

两个包需要各自建立 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)。用 `npm trust list @cubao/treepack4 --registry=https://registry.npmjs.org/` 核对核心包，再把包名换成 `@cubao/treepack4-viewer` 核对查看器。仓库填 `cubao/treepack4`，工作流文件名填 `npm.yml`，允许直接执行 `npm publish`。工作流使用 GitHub 环境 `npm`。npm 网站上的环境名可选，若限定环境，填同名的 `npm`。可在 GitHub 中为该环境限制部署标签和设置审批人。只有发布任务具备 `id-token: write`，无需长期 npm 令牌。

**新建信任关系后，须在两天内通过该关系首次成功发布。** 逾期需重新配置，详见 [npm 的有效期说明](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)。预演不会验证 OIDC 身份。

1. 将 `npm/package.json` 和 `viewer/package.json` 更新为同一个尚未发布的版本，检查查看器对核心包的依赖范围，更新并提交根目录的 `package-lock.json`。
2. 合入前可用 `make npm-dry-run` 预演。已有对应版本标签时，也可运行 `gh workflow run npm.yml --repo cubao/treepack4 --ref v0.1.1 -f publish=false`，将示例标签换成实际版本。
3. 合入后执行 `make release_to_npm`。CI 核对版本，重新构建、测试并预演，再用 OIDC 上传本次测试通过的两份压缩包。

本地发布可用 `npm login --registry=https://registry.npmjs.org/` 和 `npm whoami --registry=https://registry.npmjs.org/` 确认登录及权限。`make npm-publish` 会测试、打包、预演并实际上传。默认指定公开 registry，不依赖机器上的镜像设置。
