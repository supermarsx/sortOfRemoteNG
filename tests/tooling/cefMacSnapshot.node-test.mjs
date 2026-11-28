import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  identitySha256,
  validateSourceLock,
} from "../../scripts/lib/browser-custom-runtime.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const exec = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const patchName =
  "patches/0026-chromium-macos-snapshot-deprecation-compat.patch";
const original = await readFile(
  path.join(root, "tests/fixtures/cef/minimal-sdk-upstream/snapshot_mac.mm"),
);
const json = async (file) =>
  JSON.parse(await readFile(path.join(root, file), "utf8"));

for (const [arch, target] of [
  ["intel", "x86_64-apple-darwin"],
  ["arm", "aarch64-apple-darwin"],
]) {
  const parent = `native/cef-build-inputs/20261119-r5-owned-http3-mac${arch}-sdk26-2-avfoundation-compat`;
  const inputs = `native/cef-build-inputs/20261128-r5-owned-http3-mac${arch}-sdk26-2-snapshot-compat`;
  test(`Mac ${arch} snapshot compatibility retains every prior payload and source policy`, async () => {
    const old = validateSourceLock(await json(`${parent}/source-lock.json`));
    const current = validateSourceLock(
      await json(`${inputs}/source-lock.json`),
    );
    assert.deepEqual(current, {
      ...old,
      patches: [...old.patches, current.patches.at(-1)],
    });
    assert.equal(current.patches.at(-1).path, patchName);
    assert.equal(current.patches.at(-1).repository, "chromium");
    const patch = await readFile(path.join(root, inputs, patchName));
    assert.equal(sha(patch), current.patches.at(-1).sha256);
    const receipt = await json(`${inputs}/review-receipt.json`);
    assert.equal(receipt.sourceLockIdentity, identitySha256(current));
    assert.equal(receipt.parentSourceLockIdentity, identitySha256(old));
    assert.equal(
      receipt.upstreamChromiumCommit,
      current.upstream.chromium.commit,
    );
    assert.equal(receipt.upstreamSha256, sha(original));
    assert.equal(receipt.engineBuilt, false);
    assert.equal(receipt.nativeAcceptancePassed, false);
    assert.equal(receipt.published, false);
    for (const pin of [
      ...old.patches,
      old.bridge.header,
      ...old.builds.flatMap((b) => [b.gnArgs, b.toolchainLock]),
      { path: `cef-ci-runner-${target}.json` },
    ]) {
      const before = await readFile(path.join(root, parent, pin.path));
      assert.deepEqual(
        await readFile(path.join(root, inputs, pin.path)),
        before,
        pin.path,
      );
      assert.deepEqual(
        receipt.inheritedPayloads.find((row) => row.path === pin.path),
        { path: pin.path, bytes: before.length, sha256: sha(before) },
      );
    }
  });
  test(`Mac ${arch} patch applies to pinned source and restores byte-for-byte on reversal`, async () => {
    const base = path.join(root, ".orchestration/scratch");
    await mkdir(base, { recursive: true });
    const scratch = await mkdtemp(path.join(base, "mac-snapshot-"));
    try {
      const source = path.join(scratch, "ui/snapshot/snapshot_mac.mm");
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, original);
      await exec("git", ["init", "--quiet"], {
        cwd: scratch,
        windowsHide: true,
      });
      const patch = path.join(root, inputs, patchName);
      await exec(
        "git",
        ["-c", "core.autocrlf=false", "apply", "--check", patch],
        { cwd: scratch, windowsHide: true },
      );
      await exec("git", ["-c", "core.autocrlf=false", "apply", patch], {
        cwd: scratch,
        windowsHide: true,
      });
      const after = await readFile(source, "utf8");
      const receipt = await json(`${inputs}/review-receipt.json`);
      assert.equal(sha(Buffer.from(after)), receipt.patchedSha256);
      const start = after.indexOf("#pragma clang diagnostic push");
      const end = after.indexOf("#pragma clang diagnostic pop", start);
      const local = after.slice(start, end);
      assert.equal(after.match(/#pragma clang diagnostic push/g)?.length, 1);
      assert.equal(after.match(/#pragma clang diagnostic pop/g)?.length, 1);
      assert(local.includes('diagnostic ignored "-Wdeprecated-declarations"'));
      assert(local.includes("CGWindowListCreateImage("));
      assert(!local.includes("if ("));
      assert(
        after.includes(
          "GrabViewSnapshotScreenCaptureKitImpl(view, source_rect,",
        ),
      );
      assert(after.includes("if (base::mac::MacOSVersion() >= 26'00'00)"));
      await exec(
        "git",
        ["-c", "core.autocrlf=false", "apply", "--reverse", patch],
        { cwd: scratch, windowsHide: true },
      );
      assert.deepEqual(await readFile(source), original);
    } finally {
      assert(path.resolve(scratch).startsWith(path.resolve(base) + path.sep));
      await rm(scratch, { recursive: true });
    }
  });
}
