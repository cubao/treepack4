import errno
import json
import os
import subprocess
import sys
from importlib.metadata import version
from types import SimpleNamespace

import pytest

import treepack4 as tp
from treepack4 import cli as commands


@pytest.fixture
def cli(tmp_path):
    def invoke(*args, passcode=None, exit_code=0):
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
        assert result.returncode == exit_code, result.stderr
        if exit_code:
            assert not result.stdout
        assert b"Traceback" not in result.stderr
        if passcode:
            assert passcode.encode() not in result.stdout + result.stderr
        return result.stderr if exit_code else result.stdout

    return invoke


def test_help_and_version(cli):
    assert cli("--version").decode().strip() == f"treepack4 {version('treepack4')}"
    assert b"treepack4 pack" in cli("--help")
    assert b"Applied in order" in cli("patch", "--help")


def test_redirected_output_with_ascii_encoding(cli, tmp_path, monkeypatch):
    name = "示例\U00010400"
    with tp.create(tmp_path / "tree", meta={"label": name, "raw": b"\xff"}) as w:
        w.put(name, b"data")
        w.put("plain", b"\x00\xff")
    monkeypatch.setenv("PYTHONIOENCODING", "ascii")
    assert b"treepack4 pack" in cli("--help")
    assert json.loads(cli("info", "tree"))["meta"] == {"label": name, "raw": {"binary_hex": "ff"}}
    assert [item["name"] for item in json.loads(cli("ls", "tree", "--json"))] == ["plain", name]
    lines = cli("ls", "tree").splitlines()
    assert lines[0] == b"file_blob\tplain"
    assert json.loads(lines[1].split(b"\t")[1]) == name
    assert cli("cat", "tree", "plain") == b"\x00\xff"
    assert cli("verify", "tree").strip() == b"Verified 2 local files"


@pytest.mark.parametrize("unbuffered", [False, True])
def test_closed_output_pipe_does_not_retry_at_shutdown(tmp_path, unbuffered, monkeypatch):
    if unbuffered:
        monkeypatch.setenv("PYTHONUNBUFFERED", "1")
    else:
        monkeypatch.delenv("PYTHONUNBUFFERED", raising=False)
    with tp.create(tmp_path / "tree") as w:
        w.put("tiny", b"data")
        w.put("large", b"A" * (1 << 20))
    for args in (
        ("--help",),
        ("ls", "--help"),
        ("--version",),
        ("cat", "tree", "tiny"),
        ("cat", "tree", "large"),
        ("ls", "tree", "--json"),
    ):
        read, write = os.pipe()
        os.close(read)
        with os.fdopen(write, "wb") as sink:
            result = subprocess.run(
                [sys.executable, "-m", "treepack4", *args],
                cwd=tmp_path,
                stdout=sink,
                stderr=subprocess.PIPE,
                timeout=30,
            )
        assert (result.returncode, result.stderr) == (1, b""), args


def test_windows_invalid_argument_is_only_quiet_for_pipe_output(monkeypatch, capsys, tmp_path):
    def invalid(*args):
        raise OSError(errno.EINVAL, "invalid argument")

    read, write = os.pipe()
    os.close(read)
    with os.fdopen(write, "wb") as pipe, (tmp_path / "output").open("wb") as file:
        output = SimpleNamespace(fileno=pipe.fileno, flush=invalid)
        windows = SimpleNamespace(platform="win32", stdout=output, stderr=sys.stderr)
        monkeypatch.setattr(commands, "sys", windows)
        monkeypatch.setattr(commands, "_run", lambda args: None)
        assert commands.main(["ls", "archive"]) == 1
        assert not capsys.readouterr().err

        output.fileno = file.fileno
        assert commands.main(["ls", "archive"]) == 1
        assert "invalid argument" in capsys.readouterr().err

        # A pipe on stdout must not hide errors from the input archive.
        output.fileno = pipe.fileno
        output.flush = lambda: None
        monkeypatch.setattr(commands, "_run", invalid)
        assert commands.main(["ls", "archive"]) == 1
        assert "invalid argument" in capsys.readouterr().err


def test_empty_missing_and_wrong_kind(cli, tmp_path):
    with tp.create(tmp_path / "tree") as w:
        w.mkdir("empty")
        w.put("zero", b"")
        w.external("offsite", "r", "test", 2)
    assert cli("ls", "tree", "empty") == b""
    assert cli("cat", "tree", "zero") == b""
    for command in ("ls", "cat"):
        msg = cli(command, "tree", "nope", exit_code=1)
        assert b"not found" in msg and b"nope" in msg
    assert b"not a directory" in cli("ls", "tree", "zero", exit_code=1)
    assert b"treepack4 ls" in cli("cat", "tree", "empty", exit_code=1)
    assert b"resolver" in cli("cat", "tree", "offsite", exit_code=1)


def test_listing_json_preserves_names(cli, tmp_path):
    with tp.create(tmp_path / "tree") as w:
        w.mkdir("empty")
        w.put("行\n名\t.txt", b"data")
    assert json.loads(cli("ls", "tree", "--json")) == [
        {"name": "empty", "type": "dir"},
        {"name": "行\n名\t.txt", "type": "file_blob"},
    ]
    assert json.loads(cli("ls", "tree", "empty", "--json")) == []
    assert b"not found" in cli("ls", "tree", "unknown", "--json", exit_code=1)


def test_wide_listing_is_one_json_array(cli, tmp_path):
    names = [f'{i:04} "\t中\n' for i in range(2049)]
    with tp.create(tmp_path / "tree", page_size=1024) as w:
        for name in reversed(names):
            w.put(name, b"")
    expected = [{"name": name, "type": "file_blob"} for name in names]
    assert cli("ls", "tree", "--json").strip() == json.dumps(expected).encode()


def test_cat_byte_ranges(cli, tmp_path):
    with tp.create(tmp_path / "tree") as w:
        w.put("plain", b"\x01\x00\xff", compress=False)
        w.put("packed", b"abc" * 100, compress=True)
        w.symlink("link", "plain")
        w.value("inline", "文件")
    for path in ("plain", "packed", "link", "inline"):
        data = cli("cat", "tree", path)
        assert cli("cat", "tree", path, "--range", "1:3") == data[1:3]
    assert cli("cat", "tree", "plain", "--range", "3:3") == b""
    for path in ("plain", "inline"):
        assert b"outside" in cli("cat", "tree", path, "--range", "0:7", exit_code=1)
    for bad in ("5:3", "2:", ":1", "a:b", "1:2:3", "1:-2"):
        assert b"START:END" in cli("cat", "tree", "plain", "--range", bad, exit_code=2)


def test_invalid_patch_reports_position_without_publishing(cli, tmp_path):
    path = tmp_path / "work"
    with tp.create(path, work=True) as w:
        w.put("a", b"a")
    before = path.read_bytes()
    err = cli("patch", "work", "--mkdir", "new", "--remove", "missing", exit_code=1)
    assert b"operation 2" in err and b"--remove" in err and b"missing" in err
    for value in ("[]", "null", "{", r'{"x":[{"a":1,"\u0061":2}]}', '{"n":NaN}', '{"n":1e400}'):
        msg = cli("patch", "work", "--meta", value, exit_code=2)
        assert b"--meta" in msg and b"JSON" in msg
        assert b"JSON" in cli("pack", ".", "out", "--meta", value, exit_code=2)
    assert path.read_bytes() == before and not (tmp_path / "out").exists()


def test_metadata_parser_depth_error(monkeypatch, capsys):
    def too_deep(*args, **kwargs):
        raise RecursionError

    # The JSON decoder's recursion limit differs between Python versions.
    monkeypatch.setattr(commands.json, "loads", too_deep)
    with pytest.raises(SystemExit) as stopped:
        commands.main(["patch", "unused", "--meta", '{"x":1}'])
    assert stopped.value.code == 2
    assert "JSON" in capsys.readouterr().err


def test_patch_metadata_requires_unicode_text(cli, tmp_path):
    path = tmp_path / "work"
    with tp.create(path, work=True):
        pass
    before = path.read_bytes()
    err = cli("patch", "work", "--meta", r'{"label":"\ud800"}', exit_code=1)
    assert b"--meta" in err and b"UTF-8" in err and path.read_bytes() == before
    cli("patch", "work", "--meta", r'{"label":"\ud801\udc00"}')
    with tp.Reader(path) as r:
        assert r.meta == {"label": "\U00010400"}


def test_passcode_options_without_a_terminal(monkeypatch, capsys):
    def prompt(*args):
        raise EOFError

    monkeypatch.setattr(commands.getpass, "getpass", prompt)
    monkeypatch.delenv("TREEPACK4_PASSCODE", raising=False)
    assert commands.main(["pack", ".", "out", "--ask-passcode"]) == 1
    assert "--encrypt" in capsys.readouterr().err
    assert commands.main(["ls", "url", "--live", "--ask-passcode"]) == 1
    assert "--live" in capsys.readouterr().err
    assert commands.main(["pack", ".", "out", "--encrypt"]) == 1
    assert "TREEPACK4_PASSCODE" in capsys.readouterr().err


def test_patch_order_and_commit_guard(tmp_path, cli):
    root = tmp_path / "project"
    root.mkdir()
    (root / "first").write_bytes(b"\xffhello\x00")
    initial = cli("pack", "project", "one", "--store").strip().decode()
    assert initial == json.loads(cli("info", "one"))["commit"]
    assert b"immutable" in cli("patch", "one", "--remove", "first", exit_code=1)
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
    assert b"stale" in cli("patch", "draft", "--base", start, "--remove", "c", exit_code=1)
    assert cli("ls", "draft", "c").strip() == b"file_blob\tb"
    assert cli("cat", "draft", "c/b") == b"\xffhello\x00"
    assert cli("cat", "draft", "first", exit_code=1)
    frozen = cli("squash", "draft", "two").strip().decode()
    meta = json.loads(cli("info", "two"))
    assert meta["meta"] == {"v": 2} and meta["commit"] == frozen and not meta["work"]
    assert cli("verify", "two").strip() == b"Verified 1 local file"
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
    assert b"passcode" in cli("info", "p", exit_code=1)
    assert b"passcode" in cli("info", "p", exit_code=1, passcode="incorrect-secret")
    assert json.loads(cli("info", "p", passcode=code))["kdf"] == "argon2id"
    assert cli("cat", "p", "file", "--range", "1:3", passcode=code) == b"at"
    cli("patch", "p", "--move", "file", "new", passcode=code)
    cli("squash", "p", "f", passcode=code)
    with tp.Reader(tmp_path / "f", passcode=code) as reader:
        assert reader.is_encrypted and reader.read_file("new") == b"data"
