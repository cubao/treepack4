"""Measure local, uncached index reads, equal-length replacements and squash.

The input is read only. Work on temporary v4 copies and print only aggregate
metrics, never names, member contents or source paths.
"""

from __future__ import annotations

import argparse
import json
import math
import tempfile
from pathlib import Path
from time import perf_counter

from treepack4 import Reader, checkout, edit, squash


def stats(data):
    values = sorted(data)
    return [round(values[math.ceil(len(values) * q) - 1], 3) for q in (0.50, 0.95)]


def benchmark(source, folder, limit, page_size):
    path = folder / "work"
    started = perf_counter()
    checkout(source, path, page_size=page_size)
    checkout_time = perf_counter() - started
    initial = path.stat().st_size
    with Reader(path) as r:
        files = sorted(p for p, t in r.walk() if t == "file_blob")
    n = min(limit, len(files))
    if n <= 0:
        raise ValueError("this experiment needs at least one local file")
    targets = [files[(2 * i + 1) * len(files) // (2 * n)] for i in range(n)]
    requests = []
    transferred = []
    latency = []
    deltas = []
    metadata = []
    timings = []
    with path.open("rb") as stream:
        for name in targets:
            reads = []

            def fetch(offset, length, reads=reads):
                reads.append(length)
                stream.seek(offset)
                return stream.read(length)

            begin = perf_counter()
            with Reader(fetch, size=initial) as r:
                entry = r.stat(name)
                latency.append(1000 * (perf_counter() - begin))
                requests.append(len(reads))
                transferred.append(sum(reads))
                assert entry["type"] == "file_blob"
    for name in targets:
        before = path.stat().st_size
        with Reader(path) as r:
            info = r.stat(name)
            payload = r.read_stored(name)
            extra = {
                k: v
                for k, v in info.items()
                if k not in ("type", "compressed", "range", "original_size", "stored_sha256")
            }
        begin = perf_counter()
        with edit(path, page_size=page_size) as patch:
            patch.put_stored(
                name,
                payload,
                compressed=info["compressed"],
                original_size=info["original_size"],
                attributes=extra,
            )
        timings.append(1000 * (perf_counter() - begin))
        delta = path.stat().st_size - before
        deltas.append(delta)
        metadata.append(delta - len(payload) - 128)
    final = folder / "export"
    begin = perf_counter()
    squash(path, final, page_size=page_size)
    squash_time = perf_counter() - begin
    with Reader(path) as a, Reader(final) as b:
        assert (
            a.generation == n + 1 and b.generation == 1 and a.files == b.files and a.meta == b.meta
        )
        for name in targets:
            assert a.read_stored(name) == b.read_stored(name)
    return {
        "files": len(files),
        "replacements": n,
        "page_budget": page_size,
        "checkout_s": round(checkout_time, 3),
        "initial": initial,
        "edited": path.stat().st_size,
        "squashed": final.stat().st_size,
        "squash_s": round(squash_time, 3),
        "stat_calls_p50_p95": stats(requests),
        "stat_bytes_p50_p95": stats(transferred),
        "stat_ms_p50_p95": stats(latency),
        "append_bytes_p50_p95": stats(deltas),
        "index_bytes_p50_p95": stats(metadata),
        "commit_ms_p50_p95": stats(timings),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--samples", type=int, default=32)
    parser.add_argument("--page-size", type=int, default=16384)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="tp4-measure-") as directory:
        print(
            json.dumps(
                benchmark(args.archive, Path(directory), args.samples, args.page_size), indent=2
            )
        )
