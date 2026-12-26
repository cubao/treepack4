import json
import os
import subprocess
import sys

import pytest

import treepack4 as tp


@pytest.fixture
def cli(tmp_path):
    def invoke(*args, success=True, passcode=None):
        env = os.environ.copy()
        env.pop("TREEPACK4_PASSCODE", None)
        if passcode is not None:
            env["TREEPACK4_PASSCODE"] = passcode
        result = subprocess.run(
            [sys.executable, "-m", "treepack4", *args],
            env=env,
            cwd=tmp_path,
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
        )
        assert result.returncode == (0 if success else 1), result.stderr
        assert b"Traceback" not in result.stderr
        if passcode:
            assert passcode.encode() not in result.stdout + result.stderr
        return result.stdout if success else result.stderr

    return invoke


def test_patch_order_and_commit_guard(tmp_path, cli):
    root = tmp_path / "project"
    root.mkdir()
    (root / "first").write_bytes(b"\xffhello\x00")
    initial = cli("pack", "project", "one", "--store").strip().decode()
    assert initial == json.loads(cli("info", "one"))["commit"]
    assert b"immutable" in cli("patch", "one", "--remove", "first", success=False)
    start = cli("checkout", "one", "draft").strip().decode()
    end = (
        cli(
            "patch",
            "draft",
            "--base",
            start,
            "--mkdir",
            "a",
            "--put",
            "a/b",
            "project/first",
            "--move",
            "a",
            "c",
            "--remove",
            "first",
            "--meta",
            '{"v":2}',
        )
        .strip()
        .decode()
    )
    assert end != start
    assert b"stale" in cli("patch", "draft", "--base", start, "--remove", "c", success=False)
    assert cli("ls", "draft", "c").strip() == b"file_blob\tb"
    assert cli("cat", "draft", "c/b") == b"\xffhello\x00"
    assert cli("cat", "draft", "first", success=False)
    frozen = cli("squash", "draft", "two").strip().decode()
    meta = json.loads(cli("info", "two"))
    assert meta["meta"] == {"v": 2} and meta["commit"] == frozen and not meta["work"]
    assert cli("verify", "two").startswith(b"Verified 1")
    with (tmp_path / "draft").open("ab") as stream:
        stream.write(b"unfinished")
    recovered = json.loads(cli("recover", "draft", "clean"))
    assert recovered == {"generation": 2, "commit": end, "ignored_bytes": 10}
    assert cli("cat", "clean", "c/b") == cli("cat", "one", "first")


def test_encrypted_cli(tmp_path, cli):
    root = tmp_path / "src"
    root.mkdir()
    (root / "file").write_bytes(b"data")
    code = "test-only-passcode"
    cli("pack", "src", "p", "--encrypt", "--work", passcode=code)
    assert b"passcode" in cli("info", "p", success=False)
    assert b"passcode" in cli("info", "p", success=False, passcode="incorrect-secret")
    assert json.loads(cli("info", "p", passcode=code))["kdf"] == "argon2id"
    cli("patch", "p", "--move", "file", "new", passcode=code)
    cli("squash", "p", "f", passcode=code)
    with tp.Reader(tmp_path / "f", passcode=code) as reader:
        assert reader.is_encrypted and reader.read_file("new") == b"data"
