# 构建、测试与发布

项目以 `treepack4` 作为 Python 发行名、导入名与命令名。首个本地包版本为 `0.1.0`，归档三元组使用 `0.4.0`。运行时不加载参考项目、测试数据或本地开发工具。

## 本地构建

装有 GNU Make 和 uv 时，可直接在仓库根目录运行以下目标。默认创建 Python 3.12 的 `.venv`。用 `make build PYTHON_VERSION=3.13 VENV=.venv313` 可单独选择环境。

| 命令 | 作用 |
| --- | --- |
| `make lint_install` | 安装 pre-commit 和当前仓库的 Git 提交钩子 |
| `make lint` | 检查所有受版本控制的文件 |
| `make build` | 编译并可编辑安装 Python 包和测试依赖 |
| `make test` | 构建后运行 pytest |
| `make package` | 在 `dist/` 生成源码包及当前解释器的 wheel |
| `make install` | 从当前源码常规安装到选定环境 |

目标名称参考 treepack 的 `Makefile`（提交 `4aea6e09a2930bf248e2c0e9f57db5a88da38613`），采用独立的本地构建环境。

也可以直接使用 pip。使用 CPython 3.10 以上、C++17 编译器与 CMake 3.18 以上。pip 在隔离构建环境里安装 scikit-build-core、nanobind 和提供 nlohmann/json 头文件的 Python 包。运行依赖为 zstandard 和 cryptography。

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
python -m twine check --strict dist/*
```

默认先生成源码包，再解开源码包构建当前解释器的 wheel。请在新虚拟环境中安装对应平台和 CPython 版本的 wheel，执行 `python -m pip check`、`python -m pytest -q` 和 `treepack4 --help`。离线使用说明随 wheel 安装在 `treepack4/docs/usage.md`。源码包包含 C++ 源文件、合成向量和测试，不包含外部数据集或调研源码。

[Tests](../.github/workflows/test.yml) 在推送和合并请求中运行格式检查、三系统安装测试、Linux 上的 Chromium 验证和独立源码包测试。[Wheels](../.github/workflows/wheels.yml) 使用 cibuildwheel 构建 CPython 3.10 到 3.14 的常规 wheel，分别在 Linux、macOS 和 Windows 上安装测试。标签推送只生成发行物。

### 真正发布到 PyPI

1. 确定公开仓库、包名、项目授权条款和对应版本。在 PyPI 为该仓库的 `wheels.yml` 工作流及 `pypi` 环境配置 [Trusted Publisher](https://docs.pypi.org/trusted-publishers/)。仓库内的三个第三方许可文件仅覆盖对应依赖。
2. 更新 [pyproject.toml](../pyproject.toml) 版本和[包介绍](package.md)，在选中的提交建立匹配的版本标签，例如 `v0.1.0`。检查测试结果和所有平台的产物。
3. 从这个标签手动运行 Wheels，选择 `publish=true`。流程核对标签与包版本，等待源码包和 wheel 都通过，发布任务才向 PyPI 申请临时身份。只有该任务声明 `id-token: write`。普通分支、拉取请求和未选择发布的构建不会上传。

本地构建不触发发布。源码包和 wheel 留在忽略目录 `dist/`，无需将二进制文件加入 Git。
