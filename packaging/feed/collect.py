#!/usr/bin/env python3
"""Build a one-project catalog from the latest public stable sortOfRemoteNG release."""
import argparse
import html
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

REPO = "supermarsx/sortOfRemoteNG"
HOME = f"https://github.com/{REPO}"
PAGES = "https://supermarsx.github.io/sortOfRemoteNG/package-feed"
ID = "Mariana.sortOfRemoteNG"
ARCHES = (("x64", "x86_64"), ("arm64", "aarch64"))
TAG = re.compile(r"[0-9]{2}\.[1-9][0-9]*")
SHA = re.compile(r"sha256:([a-f0-9]{64})")
# MSI manufacturer and stable UpgradeCode, also pinned in the Tauri WiX configuration.
WINDOWS_PUBLISHER = "sortofremote"
WINDOWS_UPGRADE_CODE = "{85AB83C0-18B0-5DA3-B253-08141A06EAEC}"


def get_release():
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "sortOfRemoteNG-package-feed"}
    if token := os.getenv("GH_TOKEN"):
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/latest", headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def normalize(release):
    # The published release identity is YY.N; the installed MSI and package
    # version are YY.N.0. Never infer which asset to use by its extension alone.
    if not isinstance(release, dict):
        raise ValueError("Malformed GitHub Release response")
    tag = release.get("tag_name")
    if (release.get("draft") is not False or release.get("prerelease") is not False
            or not release.get("published_at") or not isinstance(tag, str) or not TAG.fullmatch(tag)):
        raise ValueError(f"Not a published stable rolling release: {tag!r}")
    version = f"{tag}.0"
    assets = release.get("assets")
    if not isinstance(assets, list):
        raise ValueError("GitHub Release asset list is unavailable")
    installers = []
    for arch, suffix in ARCHES:
        filename = f"sortOfRemoteNG_{version}_windows-{suffix}.msi"
        candidates = [a for a in assets if isinstance(a, dict) and a.get("name") == filename]
        if len(candidates) != 1:
            raise ValueError(f"Need exactly one native {arch} MSI: {filename}")
        asset = candidates[0]
        digest = asset.get("digest")
        match = SHA.fullmatch(digest) if isinstance(digest, str) else None
        url = f"{HOME}/releases/download/{tag}/{filename}"
        size = asset.get("size")
        if (not match or asset.get("browser_download_url") != url or asset.get("state") != "uploaded"
                or type(size) is not int or size <= 0):
            raise ValueError(f"Missing SHA-256 or invalid release asset for {arch}: {filename}")
        installers.append({"architecture": arch, "url": url, "sha256": match[1], "type": "msi", "scope": "machine"})
    return {
        "packages": [{
            "id": ID, "name": "sortOfRemoteNG", "publisher": "Mariana",
            "windowsPublisher": WINDOWS_PUBLISHER, "windowsUpgradeCode": WINDOWS_UPGRADE_CODE,
            "description": "Multi-protocol remote connection manager.",
            "version": version, "homepage": HOME,
            "license": "MIT", "licenseUrl": f"{HOME}/blob/main/license.md",
            "releaseUrl": f"{HOME}/releases/tag/{tag}", "installers": installers,
        }],
        "unavailable": [],
    }


def landing(catalog):
    package = catalog["packages"][0]
    version, release = html.escape(package["version"]), html.escape(package["releaseUrl"], quote=True)
    index = f"{PAGES}/chocolatey/index.json"
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>sortOfRemoteNG Windows package feed</title>
<style>body{{font:1rem/1.6 system-ui,sans-serif;max-width:48rem;margin:auto;padding:2rem;color:#172135;background:#f8fafc}}
a{{color:#1149a5}}pre{{overflow:auto;padding:1rem;background:#edf2f7;border-radius:.4rem}}</style></head>
<body><p><a href="{PAGES}/../releases/">Download and update</a></p>
<h1>sortOfRemoteNG Windows package feed</h1>
<p>Current package: <a href="{release}">sortOfRemoteNG {version}</a> (x64 and ARM64, per-machine MSI). This project-owned feed pins both installers to the published SHA-256 digests.</p>
<h2>Chocolatey 2.0+</h2>
<p>In an elevated PowerShell. Add this source once; use the same source for upgrades:</p>
<pre>choco source add --name=sortofremoteng --source={index}
choco install mariana.sortofremoteng --source={index}
choco upgrade mariana.sortofremoteng --source={index}</pre>
<p>This is not a Chocolatey Community Repository listing.</p>
<h2>WinGet</h2>
<p>The <a href="{HOME}/tree/main/packaging/feed">project REST gateway</a> can be hosted separately by maintainers. The static catalog URL is not directly addable to WinGet. No public Microsoft listing is implied.</p>
<p><a href="catalog.json">Machine-readable package catalog</a></p>
</body></html>"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--fixture", type=Path, help="Use a local GitHub releases/latest response")
    args = parser.parse_args()
    try:
        release = json.loads(args.fixture.read_text(encoding="utf-8")) if args.fixture else get_release()
        catalog = normalize(release)
        args.out.mkdir(parents=True, exist_ok=True)
        (args.out / "catalog.json").write_text(json.dumps(catalog, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        (args.out / "index.html").write_text(landing(catalog), encoding="utf-8")
    except (ValueError, OSError) as exc:
        sys.exit(f"Feed not refreshed: {exc}")


if __name__ == "__main__":
    main()
