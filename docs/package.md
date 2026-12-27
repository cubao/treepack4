# treepack4

TreePack stores a directory tree in a single random-access file. This package
reads v1, v2, v3 and v4 and writes v4 only. Its C++17 index engine is exposed
through nanobind. Python 3.9 or newer is required.

```shell
python -m pip install treepack4
```

Binary wheels cover CPython 3.9–3.14 on Linux x86-64 (including
manylinux2014), macOS arm64 and Windows x64. Pyodide wheels cover
Python 3.13–3.15 on wasm32, including the preview runtime for 3.15.

```python
import micropip

await micropip.install("treepack4")
```

The Pyodide wheels include compression and encryption. Pass bytes, a
range callback or a virtual filesystem path to `Reader`. Keep a work file in
one interpreter. Run the HTTP service on a native Python host.

Directories store one name per child. A lookup follows the components of
the requested path and loads directory pages on demand. Use `list_dir` for
one level, `files` for paths and `resolve_tree()` for a nested dictionary.
The default 8 KiB page target applies to directory metadata. Each file
has its own contiguous block, compression decision and encryption envelope.

## Local edits and immutable archives

```python
from treepack4 import Reader, create, edit, squash

with create("draft.tp4", work=True) as writer:
    writer.put("src/a.txt", b"alpha\n")
    writer.put("notes.txt", b"old draft")

with edit("draft.tp4") as patch:
    patch.remove("notes.txt")
    patch.put("src/a.txt", b"revised\n")

squash("draft.tp4", "release.treepack")
with Reader("release.treepack") as archive:
    assert archive.read_file("src/a.txt") == b"revised\n"
```

Only an explicitly created work file accepts appends. It can still contain
previous versions of deleted files. Share the separate, immutable export.
By default the export copies reachable file blocks, including compressed
frames and encryption envelopes. Pass an explicit compression level to
recompress files.

Use one passcode per encrypted document. Supply it to `create`, `Reader`,
`edit` and `squash` as the `passcode` keyword. The CLI can prompt or use
`TREEPACK4_PASSCODE`. Use `pack --encrypt` for encrypted creation.

## Command line

```shell
treepack4 pack ./project snapshot.treepack
treepack4 ls snapshot.treepack
treepack4 verify snapshot.treepack
treepack4 serve ./project --mode range
```

The default HTTP service builds a virtual uncompressed archive by scanning
file attributes and reading contents on demand. Use `--mode live` and
`LiveReader` for per-directory discovery and file change detection. Both
services bind to loopback by default. A mutable directory is not an atomic
filesystem snapshot.

Run `python -m treepack4 --help` to see all commands.
