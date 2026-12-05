import hashlib
import io
import json
import os
from pathlib import Path
import platform
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile


REVISION = "efbbe7f1892211b5e9512576843a3c247b6a6d7c"
PACKAGE_BASE = "https://chrome-infra-packages.appspot.com/dl/build/siso/"
PACKAGES = {
    "darwin": (
        "mac-amd64", 31384975, 65793392,
        "dba869cafc15546c7826706e30073ce39f6423d692a1b268354f16f1d6bada7b",
        "470367b491702bb805e33cec867febafce8feb2018e34c14631372682952015b",
    ),
    "linux": (
        "linux-amd64", 29969072, 63728201,
        "4bfb90f900d15f0bbb0843b9e922489aa92fad3047e403352d8a011ab07d2d69",
        "c74fe8203cfef3222592aea4292809d13ec645d39e9763b416c542d304837c4f",
    ),
}
WRAPPER = """
import signal, subprocess, sys
signal.signal(signal.SIGINT, lambda *_: None)
signal.signal(signal.SIGTERM, lambda *_: None)
raise SystemExit(subprocess.call(sys.argv[1:]))
"""
BUILD = """
rule carry
  command = /bin/sh -c "printf carried > fast.ok"
rule hold
  command = /bin/sh -c "printf ready > slow.started; if test ! -f resume; then sleep 25; fi; printf fresh > slow.ok"
build fast.ok: carry
build slow.ok: hold fast.ok
default slow.ok
"""


def install_siso(executable):
    package, zip_bytes, siso_bytes, zip_sha, siso_sha = PACKAGES[sys.platform]
    url = f"{PACKAGE_BASE}{package}/+/git_revision:{REVISION}"
    with urllib.request.urlopen(url, timeout=20) as response:
        raw = response.read(zip_bytes + 1)
    assert len(raw) == zip_bytes and hashlib.sha256(raw).hexdigest() == zip_sha
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        entry = archive.getinfo("siso")
        assert entry.file_size == siso_bytes
        data = archive.read(entry)
    assert hashlib.sha256(data).hexdigest() == siso_sha
    executable.write_bytes(data)
    executable.chmod(0o700)
    return siso_sha


def interrupt(command, root, env, out):
    with subprocess.Popen(
        command, cwd=root, env=env, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, start_new_session=True,
    ) as owned:
        try:
            until = time.monotonic() + 8
            while owned.poll() is None and not (out / "slow.started").exists():
                assert time.monotonic() < until, "Delayed Siso step did not start"
                time.sleep(0.025)
            assert (out / "slow.started").exists(), "Siso exited before the delayed step"
            assert (out / "fast.ok").read_text() == "carried"
            assert owned.poll() is None and os.getpgid(owned.pid) == owned.pid
            start = time.monotonic()
            os.killpg(owned.pid, signal.SIGINT)
            stdout, stderr = owned.communicate(timeout=2)
            elapsed_ms = round((time.monotonic() - start) * 1000)
            assert owned.returncode != 0 and not (out / "slow.ok").exists(), (
                owned.returncode, stdout[-1500:], stderr[-1500:],
            )
            try:
                os.killpg(owned.pid, 0)
            except ProcessLookupError:
                return owned.returncode, elapsed_ms
            raise AssertionError("Creation-owned Siso group still present")
        finally:
            if owned.poll() is None and os.getpgid(owned.pid) == owned.pid:
                os.killpg(owned.pid, signal.SIGKILL)


def main():
    assert platform.machine() == "x86_64" and sys.platform in PACKAGES
    with tempfile.TemporaryDirectory(prefix="cef-siso-interrupt-") as directory:
        root = Path(directory).resolve()
        executable = root / "siso"
        siso_sha = install_siso(executable)
        out = root / "out"
        out.mkdir()
        (out / "build.ninja").write_text(BUILD, encoding="utf-8")
        env = {"PATH": "/usr/bin:/bin", "TMPDIR": str(root), "HOME": str(root)}
        command = [sys.executable, "-I", "-B", "-c", WRAPPER]
        if sys.platform == "darwin":
            command.append("/usr/bin/caffeinate")
        command.extend((executable, "ninja", "--offline", "--local_jobs=1", "-C", out))
        interrupt_exit, elapsed_ms = interrupt(command, root, env, out)
        before = (out / "fast.ok").stat().st_mtime_ns
        (out / "resume").touch()
        resumed = subprocess.run(
            command, cwd=root, env=env, capture_output=True, timeout=8,
        )
        assert resumed.returncode == 0, (resumed.stdout[-1500:], resumed.stderr[-1500:])
        assert (out / "slow.ok").read_text() == "fresh"
        assert (out / "fast.ok").stat().st_mtime_ns == before
        print(json.dumps({
            "platform": sys.platform,
            "runnerImage": os.environ.get("ImageVersion"),
            "sisoSha256": siso_sha,
            "interruptExit": interrupt_exit,
            "interruptElapsedMs": elapsed_ms,
            "pipesClosed": True,
            "groupGone": True,
            "completedActionReused": True,
        }))


if __name__ == "__main__":
    main()
