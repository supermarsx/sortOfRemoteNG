import copy
import unittest

from collect import ARCHES, HOME, ID, WINDOWS_PUBLISHER, WINDOWS_UPGRADE_CODE, landing, normalize


def release(tag="26.50"):
    def asset(arch, suffix):
        filename = f"sortOfRemoteNG_{tag}.0_windows-{suffix}.msi"
        return {"name": filename, "size": 20, "state": "uploaded",
                "digest": "sha256:" + ("a" if arch == "x64" else "b") * 64,
                "browser_download_url": f"{HOME}/releases/download/{tag}/{filename}"}

    return {"draft": False, "prerelease": False, "published_at": "2026-12-11T00:00:00Z",
            "tag_name": tag, "assets": [asset(*arch) for arch in ARCHES]}


class CollectorTests(unittest.TestCase):
    def test_exact_native_assets_and_machine_version(self):
        catalog = normalize(release())
        [pkg] = catalog["packages"]
        self.assertEqual(pkg["id"], ID)
        self.assertEqual(pkg["version"], "26.50.0")
        self.assertEqual(pkg["windowsPublisher"], WINDOWS_PUBLISHER)
        self.assertEqual(pkg["windowsUpgradeCode"], WINDOWS_UPGRADE_CODE)
        self.assertEqual([x["architecture"] for x in pkg["installers"]], ["x64", "arm64"])
        self.assertTrue(all(x["scope"] == "machine" and x["type"] == "msi" for x in pkg["installers"]))
        self.assertEqual(pkg["installers"][1]["sha256"], "b" * 64)
        self.assertIn("choco upgrade mariana.sortofremoteng", landing(catalog))
        self.assertIn("sortOfRemoteNG/package-feed/chocolatey/index.json", landing(catalog))
        self.assertEqual(normalize(release("27.1"))["packages"][0]["version"], "27.1.0")

    def test_ignores_zip_and_nsis_not_an_msi_replacement(self):
        r = release()
        r["assets"].extend([{"name": "sortOfRemoteNG_26.50.0_windows-x86_64.zip"}, {"name": "installer.exe"}])
        self.assertEqual(len(normalize(r)["packages"][0]["installers"]), 2)
        r["assets"].pop(0)
        with self.assertRaisesRegex(ValueError, "x64 MSI"):
            normalize(r)

    def test_rejects_missing_digest_wrong_url_or_unpublished_release(self):
        for key, invalid in {"draft": True, "prerelease": True, "published_at": "", "tag_name": "v26.50"}.items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                normalize(release() | {key: invalid})
        for key, invalid in {"digest": None, "browser_download_url": "https://elsewhere.test/installer.msi", "state": "new", "size": 0}.items():
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "arm64"):
                r = release()
                r["assets"][1][key] = invalid
                normalize(r)
        r = release()
        r["assets"].append(copy.deepcopy(r["assets"][0]))
        with self.assertRaisesRegex(ValueError, "exactly one"):
            normalize(r)


if __name__ == "__main__":
    unittest.main()
