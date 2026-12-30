"""Command line interface. Never pass a document password on the command line."""

from __future__ import annotations

import argparse
import errno
import getpass
import json
import math
import os
import stat
import sys
import warnings
from contextlib import nullcontext, suppress

from ._codec import PasscodeError
from .folder import pack
from .live import LiveReader
from .reader import Reader
from .server import serve
from .writer import checkout, edit, recover, squash

_COMMAND_ERRORS = (OSError, ValueError, TypeError, IndexError, OverflowError)
_DIRECTORIES = ("dir", "dir_index_ref")


def _stdout_is_pipe():
    try:
        return stat.S_ISFIFO(os.fstat(sys.stdout.fileno()).st_mode)
    except (AttributeError, OSError, ValueError):
        return False


def _output(value=None, *, end="\n", flush=False):
    try:
        if isinstance(value, bytes):
            sys.stdout.buffer.write(value)
        elif value is not None:
            print(value, end=end)
        if flush:
            sys.stdout.flush()
    except OSError as exc:
        # Windows can report EINVAL when a pipe reader exits. Only translate
        # failures from the actual pipe write or flush, never input errors.
        if sys.platform == "win32" and exc.errno == errno.EINVAL and _stdout_is_pipe():
            raise BrokenPipeError(errno.EPIPE, "Broken pipe") from exc
        raise


class _Parser(argparse.ArgumentParser):
    def print_help(self, file=None):
        # argparse can silently discard write errors on unbuffered stdout.
        if file is None or file is sys.stdout:
            _output(self.format_help(), end="")
        else:
            super().print_help(file)


class _Version(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        from importlib.metadata import version

        _output(f"{parser.prog} {version('treepack4')}")
        parser.exit()


def _metadata(value):
    def fields(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise argparse.ArgumentTypeError("duplicate key in JSON object")
        return obj

    def number(text):
        result = float(text)
        if not math.isfinite(result):
            raise argparse.ArgumentTypeError("expected a finite JSON number")
        return result

    try:
        result = json.loads(
            value, object_pairs_hook=fields, parse_float=number, parse_constant=number
        )
    except json.JSONDecodeError as exc:
        raise argparse.ArgumentTypeError(
            f"invalid JSON at line {exc.lineno}, column {exc.colno}"
        ) from exc
    except RecursionError as exc:
        raise argparse.ArgumentTypeError("JSON nesting limit exceeded") from exc
    except ValueError as exc:
        raise argparse.ArgumentTypeError("invalid JSON number") from exc
    if not isinstance(result, dict):
        raise argparse.ArgumentTypeError("expected a JSON object")
    return result


def _byte_range(value):
    parts = value.split(":")
    if len(parts) == 2 and all(part.isascii() and part.isdecimal() for part in parts):
        start, end = map(int, parts)
        if start <= end:
            return start, end
    raise argparse.ArgumentTypeError("expected START:END with 0 <= START <= END")


class _Operation(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        ops = getattr(namespace, self.dest, None)
        if ops is None:
            ops = []
            setattr(namespace, self.dest, ops)
        ops.append((option_string[2:], values))


def _parser():
    p = _Parser(
        prog="treepack4",
        description="Read TreePack v1 through v4. Write only v4.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""Examples
  treepack4 pack ./project project.treepack
  treepack4 ls project.treepack
  treepack4 cat project.treepack README.md
  treepack4 verify project.treepack

Run treepack4 COMMAND --help for command options.""",
    )
    p.add_argument("--version", action=_Version, nargs=0, help="show the installed package version")
    commands = p.add_subparsers(dest="command", title="commands", metavar="COMMAND", required=True)

    def command(name, description):
        sub = commands.add_parser(name, help=description, description=description)
        if name != "serve":
            sub.add_argument(
                "--ask-passcode",
                action="store_true",
                help="read a passcode interactively instead of TREEPACK4_PASSCODE",
            )
        return sub

    build = command("pack", "Create an immutable archive or a temporary working file.")
    build.add_argument("directory", help="directory to pack, including hidden files")
    build.add_argument("output", help="new archive path, must not exist")
    build.add_argument("--work", action="store_true", help="allow later local append operations")
    build.add_argument(
        "--encrypt", action="store_true", help="encrypt using TREEPACK4_PASSCODE or a prompt"
    )
    build.add_argument(
        "--kdf",
        choices=["argon2id", "pbkdf2"],
        default="argon2id",
        help="key derivation for --encrypt (default: argon2id)",
    )
    build.add_argument("--level", type=int, default=3, help="zstd compression level (default: 3)")
    build.add_argument("--store", action="store_true", help="store all file payloads uncompressed")
    build.add_argument(
        "--meta", type=_metadata, metavar="JSON", help="document metadata as a JSON object"
    )

    def source(name, description, *, local=False):
        sub = command(name, description)
        sub.add_argument("source", help="local file" if local else "archive path or HTTP(S) URL")
        return sub

    source("info", "Show the selected version, metadata and commit.")
    listing = source("ls", "List a directory.")
    cat = source("cat", "Write the decoded file bytes to stdout.")
    for sub in (listing, cat):
        sub.add_argument("--live", action="store_true", help="source is a live session endpoint")
    listing.add_argument(
        "path", nargs="?", default="", help="directory inside the archive (default: root)"
    )
    listing.add_argument(
        "--json", action="store_true", help="emit an array of {name, type} entries"
    )
    cat.add_argument("path", help="file path inside the archive")
    cat.add_argument(
        "--range",
        type=_byte_range,
        metavar="START:END",
        help="decoded byte offsets, zero-based with an exclusive end. Partial raw reads skip the whole-file checksum",
    )
    source("verify", "Check reachable ranges, metadata and file contents.")

    checkout = source("checkout", "Create a new editable v4 working copy.")
    squash = source("squash", "Export to a fresh immutable v4 archive.")
    recover = source(
        "recover", "Recover the last verifiable v4 commit to a new archive.", local=True
    )
    for sub in (checkout, squash, recover):
        sub.add_argument("output", help="new output path, must not exist")
    squash.add_argument(
        "--level", type=int, help="explicitly decode and recompress the file payloads"
    )

    patch = source(
        "patch", "Apply one ordered batch of changes to a local working file.", local=True
    )
    patch.add_argument("--base", help="require this exact base commit")
    patch.add_argument(
        "--recursive", action="store_true", help="allow removing nonempty directories"
    )
    ops = patch.add_argument_group(
        "operations", "Applied in order. Each operation can be repeated."
    )
    for op, n, metavar, help_text in [
        ("put", 2, ("PATH", "FILE"), "add or replace PATH with a local FILE"),
        ("move", 2, ("OLD", "NEW"), "move an entry to an unused path"),
        ("remove", 1, "PATH", "remove a file or directory"),
        ("mkdir", 1, "DIR", "create a directory and its parents"),
        ("meta", 1, "JSON", "replace document metadata with a JSON object"),
    ]:
        ops.add_argument(
            "--" + op,
            dest="operations",
            nargs=n,
            action=_Operation,
            metavar=metavar,
            help=help_text,
            type=_metadata if op == "meta" else str,
        )

    server = command("serve", "Serve a directory as a virtual archive or lazy live sessions.")
    server.add_argument("directory", help="directory to serve, including hidden files")
    server.add_argument(
        "--mode",
        choices=["range", "live"],
        default="range",
        help="serve a virtual archive (range) or browse one level at a time (live)",
    )
    server.add_argument("--host", default="127.0.0.1", help="bind address (default: 127.0.0.1)")
    server.add_argument(
        "--port", type=int, default=0, help="port number (default: automatically assigned)"
    )
    server.add_argument("--origin", help="explicit Access-Control-Allow-Origin")
    return p


def _passcode(args):
    if getattr(args, "live", False):
        if args.ask_passcode:
            raise ValueError("--ask-passcode cannot be used with --live")
        return None
    if args.command == "pack" and not args.encrypt:
        if args.ask_passcode:
            raise ValueError("use --encrypt when supplying a passcode for pack")
        return None
    secret = os.getenv("TREEPACK4_PASSCODE")
    if not args.ask_passcode and (args.command != "pack" or secret is not None):
        return secret
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            return getpass.getpass("Passcode: ")
    except (EOFError, getpass.GetPassWarning) as exc:
        raise ValueError("cannot prompt for a passcode here. Set TREEPACK4_PASSCODE") from exc


def _patch(args, secret):
    with edit(args.source, passcode=secret, expected_commit=args.base) as w:
        for position, (op, values) in enumerate(args.operations, 1):
            try:
                if op == "put":
                    w.put_file(*values)
                elif op == "move":
                    w.move(*values)
                elif op == "remove":
                    w.remove(*values, recursive=args.recursive)
                elif op == "mkdir":
                    w.mkdir(*values)
                elif op == "meta":
                    w.set_meta(values[0])
            except _COMMAND_ERRORS as exc:
                target = "" if op == "meta" else f" {values[0]!r}"
                reason = (
                    "no such path"
                    if op == "remove" and isinstance(exc, FileNotFoundError)
                    else str(exc)
                )
                raise ValueError(
                    f"patch operation {position} (--{op}{target}) failed: {reason}"
                ) from exc
    return w.commit


def _kind(reader, path):
    entry = reader.stat(path)
    if entry is None:
        raise FileNotFoundError(f"{path!r} was not found in the archive")
    return entry["type"]


def _cat(reader, path, span):
    data = reader.read_file(path) if span is None else reader.read_range(path, *span)
    if data is not None:
        return data
    kind = _kind(reader, path)
    if kind in _DIRECTORIES:
        raise IsADirectoryError(f"{path!r} is a directory. Use treepack4 ls")
    if span is not None and kind in ("value", "symlink"):
        # Archive read_range only handles blobs. Match cat's UTF-8 output
        # for inline values and link targets, without following links.
        data = reader.read_file(path)
        start, end = span
        if end > len(data):
            raise ValueError("range outside file")
        return data[start:end]
    raise ValueError(f"{path!r} ({kind}) requires a resolver")


def _list_json(entries):
    # Preserve a single JSON array without materializing another dict and
    # the encoded output for every name in a wide directory at once.
    batch_size = 1024
    _output("[", end="")
    for start in range(0, len(entries), batch_size):
        if start:
            _output(", ", end="")
        batch = entries[start : start + batch_size]
        encoded = json.dumps([{"name": name, "type": kind} for name, kind in batch])
        _output(encoded[1:-1], end="")
    _output("]")


def _inspect(args, reader):
    if args.command == "info":
        info = {
            "version": reader.version,
            "encrypted": reader.is_encrypted,
            "kdf": reader.kdf,
            "work": reader.is_work,
            "generation": reader.generation,
            "commit": reader.commit,
            "meta": reader.meta,
        }

        def binary(data):
            return {"binary_hex": data.hex()}

        try:
            _output(json.dumps(info, ensure_ascii=False, default=binary))
        except UnicodeEncodeError:
            _output(json.dumps(info, default=binary))
    elif args.command == "ls":
        entries = reader.list_dir(args.path)
        if not entries and args.path and _kind(reader, args.path) not in _DIRECTORIES:
            raise NotADirectoryError(f"{args.path!r} is not a directory")
        if args.json:
            _list_json(entries)
        else:
            for name, kind in entries:
                try:
                    _output(f"{kind}\t{name}")
                except UnicodeEncodeError:
                    _output(f"{kind}\t{json.dumps(name)}")
    elif args.command == "cat":
        _output(_cat(reader, args.path, args.range))
    elif args.command == "verify":
        count = reader.verify()
        _output(f"Verified {count} local file{'s' if count != 1 else ''}")


def _run(args):
    cmd = args.command
    if cmd == "serve":
        with serve(
            args.directory, mode=args.mode, host=args.host, port=args.port, origin=args.origin
        ) as server:
            _output(server.url, flush=True)
            server.serve_forever()
        return
    if cmd == "patch" and not args.operations:
        raise ValueError("specify at least one patch operation")
    secret = _passcode(args)
    if cmd == "pack":
        _output(
            pack(
                args.directory,
                args.output,
                passcode=secret,
                kdf=args.kdf,
                work=args.work,
                level=args.level,
                meta=args.meta,
                compress=False if args.store else None,
            )
        )
    elif cmd == "patch":
        _output(_patch(args, secret))
    elif cmd == "squash":
        _output(squash(args.source, args.output, passcode=secret, level=args.level))
    elif cmd == "checkout":
        _output(checkout(args.source, args.output, passcode=secret))
    elif cmd == "recover":
        _output(json.dumps(recover(args.source, args.output, passcode=secret)))
    else:
        context = (
            nullcontext(LiveReader(args.source))
            if getattr(args, "live", False)
            else Reader(args.source, passcode=secret)
        )
        with context as reader:
            _inspect(args, reader)


def main(argv=None):
    try:
        try:
            _run(_parser().parse_args(argv))
        finally:
            # Small outputs (including argparse help) may still be buffered.
            _output(flush=True)
    except BrokenPipeError:
        # A downstream command such as head is done. Do not retry the write
        # at interpreter shutdown or close a caller's redirected stream.
        if argv is None:
            with suppress(OSError):
                sys.stdout.close()
        return 1
    except KeyboardInterrupt:
        return 130
    except PasscodeError as exc:
        print(f"treepack4: {exc}. Use --ask-passcode or set TREEPACK4_PASSCODE", file=sys.stderr)
        return 1
    except _COMMAND_ERRORS as exc:
        print(f"treepack4: {exc}", file=sys.stderr)
        return 1
    return 0
