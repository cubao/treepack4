"""Measure a local archive without recording names or file contents.

Run each sample in a fresh interpreter to compare peak RSS. Reports process
CPU time, independent of the clock time spent waiting for disk or other jobs.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import tempfile
from pathlib import Path
from time import process_time_ns

from treepack4 import Reader, squash


def peak_rss():
    if sys.platform not in ("darwin", "linux"):
        return None
    import resource

    size = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return size if sys.platform == "darwin" else size * 1024


def measure(call):
    start = process_time_ns()
    result = call()
    return result, round((process_time_ns() - start) / 1e6, 4)


def benchmark(source: Path, samples: int):
    metrics = {"archive_bytes": source.stat().st_size}
    with Reader(source) as reader:
        names, metrics["list_ms"] = measure(lambda: reader.files)
        metrics["list_peak_rss"] = peak_rss()
        metrics["names"] = len(names)
        tree, metrics["resolve_loaded_ms"] = measure(reader.resolve_tree)
        metrics["resolve_peak_rss"] = peak_rss()
        del tree
        names.sort()
        count = min(len(names), samples)
        targets = [names[(2 * i + 1) * len(names) // (2 * count)] for i in range(count)]
        if not count:
            raise ValueError("expected at least one file")

    def read_first(path):
        with Reader(source) as reader:
            return reader.read_file(path)

    def read_all():
        with Reader(source) as reader:
            return sum(len(reader.read_file(name) or b"") for name in names)

    metrics["first_ms_median"] = statistics.median(
        measure(lambda p=p: read_first(p))[1] for p in targets
    )
    metrics["decoded_bytes"], metrics["scan_ms"] = measure(read_all)
    with source.open("rb", buffering=0) as stream:
        reads = []

        def read_at(start, length):
            reads.append(length)
            stream.seek(start)
            return stream.read(length)

        with Reader(read_at, size=metrics["archive_bytes"]) as reader:
            assert sorted(reader.files) == names
        metrics["list_calls"] = len(reads)
        metrics["list_bytes"] = sum(reads)
        traces = []
        for p in targets:
            reads.clear()
            with Reader(read_at, size=metrics["archive_bytes"]) as reader:
                assert reader.stat(p) is not None
                traces.append((len(reads), sum(reads)))
        metrics["stat_calls_median"], metrics["stat_bytes_median"] = map(
            statistics.median, zip(*traces, strict=True)
        )

    with tempfile.TemporaryDirectory(prefix="tp4-benchmark-") as directory:
        destination = Path(directory) / "out"
        _, metrics["squash_ms"] = measure(lambda: squash(source, destination))
        with Reader(destination) as reader:
            assert sorted(reader.files) == names
    return metrics


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--samples", type=int, default=32)
    args = parser.parse_args()
    print(json.dumps(benchmark(args.archive, args.samples), indent=2))
