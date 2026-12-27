"""Cross-language v4 checks, using only synthetic, temporary archives."""

import subprocess
import tempfile
from pathlib import Path

from treepack4 import Reader, create, edit, squash

DATA = "海岸\n".encode() * 2048


def main():
    with tempfile.TemporaryDirectory(prefix="treepack4-interop-") as folder:
        root = Path(folder)
        for kind in ("none", "argon2id", "pbkdf2"):
            passcode = None if kind == "none" else "联调-demo"
            with create(
                root / "python",
                work=True,
                page_size=512,
                meta={"project": "海岸", "id": 2**63 + 17, "binary": b"\x00\xff"},
                passcode=passcode,
                kdf=kind if passcode else "argon2id",
            ) as w:
                w.mkdir("empty")
                w.put("中文/data.txt", DATA, compress=True, attributes={"mode": 420})
                w.value("version", "ok")
                w.symlink("alias", "中文/data.txt")
                for i in range(350):
                    w.put(f"many/file-{i:03}", str(i).encode())
            with edit(root / "python", passcode=passcode) as w:
                w.remove("many/file-001")
                w.move("many/file-002", "saved")

            subprocess.run(["node", "web-tests/interop.mjs", folder, kind], check=True)
            with (
                Reader(root / "python", passcode=passcode) as before,
                Reader(root / "edited", passcode=passcode) as after,
                Reader(root / "squashed", passcode=passcode) as out,
            ):
                assert after.generation == 3 and after.is_work
                assert not out.is_work and out.generation == 1
                assert out.meta == before.meta
                assert out.read_file("saved") is None
                assert out.read_file("new") == b"2"
                assert out.read_file("中文/data.txt") == DATA
                assert out.read_stored("中文/data.txt") == before.read_stored("中文/data.txt")
                assert out.stat("中文/data.txt")["mode"] == 420
                assert out.read_file("added") == b"node"
                assert after.files == out.files
                assert after.verify() == out.verify() == 351
            squash(root / "node", root / "roundtrip", passcode=passcode)
            with Reader(root / "roundtrip", passcode=passcode) as r:
                assert r.version == 4 and not r.is_work
                assert r.kdf == (kind if passcode else None)
                assert r.read_file("alias", follow_symlink=True) == DATA
                assert r.stat("中文/data.txt")["mode"] == 420
                assert r.meta["id"] == 2**63 + 17
                assert r.verify() == 1
            for item in root.iterdir():
                item.unlink()
            print(f"v4 {kind}: Python → WASM → Python and WASM → Python passed")


if __name__ == "__main__":
    main()
