import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import statistics
import sys
import time
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests/fixtures/cef/mac_owned_source_fd_test.py"
HELPER = ROOT / "scripts/lib/cef-checkpoint-archive.py"


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    assert sys.platform == "darwin" and platform.machine() == "x86_64"
    fixture = load("source_fixture", FIXTURE)
    helper = load("source_archive", HELPER)
    case = fixture.OwnedFilesystem("test_owned_snapshot_pair_matches_entire_old_helper")
    case.setUp()
    try:
        buffers = [
            bytes([index]) * count
            for index, count in enumerate([640, 1300, 3300, 8000, 30000, 256000])
        ]
        tree = case.root / "src/third_party/blink/web_tests/external/wpt"
        for group in range(160):
            parent = tree / str(group)
            parent.mkdir(parents=True)
            for index in range(90):
                size = 5 if index in (0, 50) else index % 5
                (parent / f"{index:03}.html").write_bytes(buffers[size])

        phases = {}
        phase = helper.source_phase

        def mark(name):
            phases[name] = time.perf_counter()
            phase(name)

        results = []
        baseline = None
        for workers in (1, 2, 4, 4, 2, 1):
            phases.clear()
            start = time.perf_counter()
            with patch.object(helper, "source_phase", mark), patch.object(
                helper, "_MAC_SOURCE_FD_WORKERS", workers,
            ):
                snapshot = case.snapshot(helper, budget=helper.Budget(120))
            elapsed = time.perf_counter() - start
            if baseline is None:
                baseline = snapshot
            assert snapshot == baseline
            assert not helper.SOURCE_CLOSE_FAILURE and not helper.SOURCE_JOIN_FAILURE
            results.append({
                "workers": workers,
                "hashSeconds": round(phases["post-inventory"] - phases["hash"], 3),
                "totalSeconds": round(elapsed, 3),
            })
        median = {
            workers: round(statistics.median(
                row["hashSeconds"] for row in results if row["workers"] == workers
            ), 3)
            for workers in (1, 2, 4)
        }
        print(json.dumps({
            "kind": "mac-source-fd-worker-benchmark",
            "image": os.environ.get("ImageVersion"),
            "helperSha256": hashlib.sha256(HELPER.read_bytes()).hexdigest(),
            "sourceBytes": baseline["bytes"],
            "entryCount": len(baseline["entries"]),
            "sameSnapshots": True,
            "samples": results,
            "medianHashSeconds": median,
        }))
    finally:
        case.tearDown()


if __name__ == "__main__":
    main()
