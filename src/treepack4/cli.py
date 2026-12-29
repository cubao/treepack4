"""Command line interface. Never pass a document password on the command line."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
from contextlib import nullcontext

from .folder import pack
from .live import LiveReader
from .reader import Reader
from .server import serve
from .writer import checkout, edit, recover, squash


class _Operation(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        ops = getattr(namespace, self.dest, None)
        if ops is None:
            ops = []
            setattr(namespace, self.dest, ops)
        ops.append((option_string[2:], values))


def _parser():
    p = argparse.ArgumentParser(prog="treepack4", description="Read TreePack v1–v4. Write only v4.")
    commands = p.add_subparsers(dest="command", required=True)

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
    build.add_argument("directory")
    build.add_argument("output")
    build.add_argument("--work", action="store_true", help="allow later local append operations")
    build.add_argument(
        "--encrypt", action="store_true", help="encrypt using TREEPACK4_PASSCODE or a prompt"
    )
    build.add_argument("--kdf", choices=["argon2id", "pbkdf2"], default="argon2id")
    build.add_argument("--level", type=int, default=3)
    build.add_argument("--store", action="store_true", help="store all file payloads uncompressed")
    build.add_argument("--meta", type=json.loads, help="document metadata as a JSON object")
    for name, desc in [
        ("info", "Show the selected version, metadata and commit."),
        ("ls", "List a directory."),
        ("cat", "Write the decoded file bytes to stdout."),
        ("verify", "Check reachable ranges, metadata and file contents."),
        ("checkout", "Create a new editable v4 working copy."),
        ("squash", "Export to a fresh immutable v4 archive."),
        ("recover", "Recover the last verifiable v4 commit to a new archive."),
        ("patch", "Apply one ordered batch of changes to a local working file."),
    ]:
        sub = command(name, desc)
        sub.add_argument("source")
        if name in ("ls", "cat"):
            sub.add_argument(
                "--live", action="store_true", help="source is a live session endpoint"
            )
            if name == "cat":
                sub.add_argument("path")
            else:
                sub.add_argument("path", nargs="?", default="")
        if name in ("checkout", "squash", "recover"):
            sub.add_argument("output")
        if name == "squash":
            sub.add_argument(
                "--level", type=int, help="explicitly decode and recompress the file payloads"
            )
        if name == "patch":
            sub.add_argument("--base", help="require this exact base commit")
            sub.add_argument("--recursive", action="store_true")
            for op, n, metavar in [
                ("put", 2, ("PATH", "FILE")),
                ("move", 2, ("OLD", "NEW")),
                ("remove", 1, "PATH"),
                ("mkdir", 1, "DIR"),
                ("meta", 1, "JSON"),
            ]:
                sub.add_argument(
                    "--" + op, dest="operations", nargs=n, action=_Operation, metavar=metavar
                )
    server = command("serve", "Serve a directory as a virtual archive or lazy live sessions.")
    server.add_argument("directory")
    server.add_argument("--mode", choices=["range", "live"], default="range")
    server.add_argument("--host", default="127.0.0.1")
    server.add_argument("--port", type=int, default=0)
    server.add_argument("--origin", help="explicit Access-Control-Allow-Origin")
    return p


def _run(args):
    cmd = args.command
    if cmd == "serve":
        with serve(
            args.directory, mode=args.mode, host=args.host, port=args.port, origin=args.origin
        ) as server:
            print(server.url, flush=True)
            server.serve_forever()
        return
    secret = os.getenv("TREEPACK4_PASSCODE") if not getattr(args, "live", False) else None
    if args.ask_passcode or (cmd == "pack" and args.encrypt and secret is None):
        secret = getpass.getpass("Passcode: ")
    if cmd == "pack":
        if args.ask_passcode and not args.encrypt:
            raise ValueError("use --encrypt when supplying a passcode for pack")
        print(
            pack(
                args.directory,
                args.output,
                passcode=secret if args.encrypt else None,
                kdf=args.kdf,
                work=args.work,
                level=args.level,
                meta=args.meta,
                compress=False if args.store else None,
            )
        )
    elif cmd == "patch":
        if not args.operations:
            raise ValueError("specify at least one patch operation")
        with edit(args.source, passcode=secret, expected_commit=args.base) as w:
            for op, values in args.operations:
                if op == "put":
                    w.put_file(*values)
                elif op == "move":
                    w.move(*values)
                elif op == "remove":
                    w.remove(*values, recursive=args.recursive)
                elif op == "mkdir":
                    w.mkdir(*values)
                elif op == "meta":
                    w.set_meta(json.loads(values[0]))
        print(w.commit)
    elif cmd == "squash":
        print(squash(args.source, args.output, passcode=secret, level=args.level))
    elif cmd == "checkout":
        print(checkout(args.source, args.output, passcode=secret))
    elif cmd == "recover":
        print(json.dumps(recover(args.source, args.output, passcode=secret)))
    else:
        context = (
            nullcontext(LiveReader(args.source))
            if getattr(args, "live", False)
            else Reader(args.source, passcode=secret)
        )
        with context as reader:
            if cmd == "info":
                print(
                    json.dumps(
                        {
                            "version": reader.version,
                            "encrypted": reader.is_encrypted,
                            "kdf": reader.kdf,
                            "work": reader.is_work,
                            "generation": reader.generation,
                            "commit": reader.commit,
                            "meta": reader.meta,
                        },
                        ensure_ascii=False,
                        default=lambda data: {"binary_hex": data.hex()},
                    )
                )
            elif cmd == "ls":
                for name, kind in reader.list_dir(args.path):
                    print(f"{kind}\t{name}")
            elif cmd == "cat":
                data = reader.read_file(args.path)
                if data is None:
                    raise FileNotFoundError(args.path)
                sys.stdout.buffer.write(data)
            elif cmd == "verify":
                print(f"Verified {reader.verify()} local files")


def main(argv=None):
    parser = _parser()
    args = parser.parse_args(argv)
    try:
        _run(args)
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, TypeError, IndexError, OverflowError) as exc:
        print(f"treepack4: {exc}", file=sys.stderr)
        return 1
    return 0
