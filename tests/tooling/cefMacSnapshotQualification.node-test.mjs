import {
  beforeReader,
  beforeReaderFile,
} from "./helpers/cefWindowsReaderHistory.mjs";
import {
  beforeMacImageFileForHistory,
  inverseMacImageFile,
  beforeMacImageRowsForHistory,
} from "./helpers/cefMacImageReviewedHistory.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  codeTreeDigest,
  MAC_NATIVE_CENSUS_ADMITTED,
} from "../../scripts/lib/cef-engineering-checkpoint.mjs";
import {
  MAC_SOURCE_SCOPE_QUALIFICATION,
  MAC_SOURCE_POLICY,
  MAC_INTEL_SOURCE_POLICY,
  macSourceScopeQualified,
} from "../../scripts/lib/cef-mac-source-metadata.mjs";
import {
  inverseMacSnapshotFile,
  inverseMacSnapshotData,
  CURRENT_MAC_SNAPSHOT_PRODUCER,
  BEFORE_MAC_SNAPSHOT_PRODUCER,
} from "./helpers/cefMacSnapshotReviewedHistory.mjs";
import {
  beforeAvfCompatRowsForHistory,
  BEFORE_AVF_COMPAT_PRODUCER,
} from "./helpers/cefAvfCompatibilityReviewedHistory.mjs";

const data = JSON.parse(
  readFileSync("tests/fixtures/cef/mac_snapshot_compat_inverse.json", "utf8"),
);
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
test("Mac runner change pins the entire producer and restores the prior Git blobs", () => {
  const change = JSON.parse(
    readFileSync("tests/fixtures/cef/mac_image_inverse.json", "utf8"),
  );
  const rows = execFileSync(
    "git",
    [
      "ls-tree",
      "-r",
      "HEAD",
      "--",
      "scripts",
      ".node-version",
      "native/cef-hosted-recipe.json",
      ".github/workflows/cef-engineering-checkpoint.yml",
    ],
    { encoding: "utf8", windowsHide: true },
  )
    .trim()
    .split("\n")
    .map((line) => {
      const [permission, file] = line.split("\t");
      const [mode, type, sha] = permission.split(" ");
      return { mode, type, sha, path: file };
    });
  assert.equal(
    codeTreeDigest(beforeReader(rows, process.cwd()).rows),
    change.currentProducer,
  );
  assert.deepEqual(
    beforeMacImageRowsForHistory(rows, process.cwd()),
    change.beforeRows,
  );
  for (const spec of change.files) {
    const read = (ref) =>
      execFileSync("git", ["show", ref + ":" + spec.path], {
        windowsHide: true,
      });
    const bytes = beforeReaderFile(read("HEAD"), spec.path);
    assert.deepEqual(inverseMacImageFile(bytes, spec.path), read(change.base));
    bytes[0] ^= 1;
    assert.throws(() => inverseMacImageFile(bytes, spec.path));
  }
});
const q = MAC_SOURCE_SCOPE_QUALIFICATION;
const files = new Map();
const batch = execFileSync("git", ["cat-file", "--batch"], {
  input: data.beforeRows.map((row) => `${data.base}:${row.path}\n`).join(""),
  maxBuffer: 4 * 1024 ** 2,
  windowsHide: true,
});
let offset = 0;
for (const row of data.beforeRows) {
  const end = batch.indexOf(10, offset);
  const match = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(
    batch.subarray(offset, end).toString(),
  );
  assert(match && match[1] === row.sha);
  offset = end + 1;
  const bytes = Number(match[2]);
  files.set(row.path, Buffer.from(batch.subarray(offset, offset + bytes)));
  offset += bytes;
  assert.equal(batch[offset++], 10);
}
assert.equal(offset, batch.length);
// This fixture reconstructs committed blobs. An autocrlf checkout can have
// different worktree bytes even when Git considers the tracked file clean.
execFileSync(
  "git",
  ["diff", "--quiet", "HEAD", "--", ...data.files.map((spec) => spec.path)],
  { windowsHide: true },
);
for (const spec of data.files) {
  const blob = execFileSync("git", ["cat-file", "blob", "HEAD:" + spec.path], {
    windowsHide: true,
    maxBuffer: 1024 ** 2,
  });
  const local = readFileSync(spec.path);
  if (!local.equals(blob))
    assert.deepEqual(
      Buffer.from(local.toString("utf8").replaceAll("\r\n", "\n")),
      blob,
    );
  files.set(spec.path, beforeMacImageFileForHistory(blob, spec.path));
}

test("new Mac qualification pins actual authenticated native reports without claiming SDK or runtime readiness", () => {
  assert.equal(q.image, "20261215.0925.1");
  assert.equal(q.runId, 50553034783);
  assert.equal(q.head, "794bdcba39585cda5e265228849da8a6df690f71");
  const raw = readFileSync(q.evidencePath);
  assert.equal(sha(raw), q.evidenceSha256);
  const packet = JSON.parse(raw);
  assert.deepEqual(packet.sources, q.sources);
  assert.equal(
    packet.sourceWitnessSha256,
    "86870bba043be6f048c66c1d85dedc6397f84865b6267f9cbbd5af40552ac411",
  );
  assert.equal(packet.nativeARMRuntimeAcceptance, false);
  assert.equal(packet.compilerSDKOrRuntimeQualification, false);
  assert.equal(packet.positiveSupervisorCases["x86_64-apple-darwin"].length, 5);
  assert.deepEqual(packet.positiveSupervisorCases["aarch64-apple-darwin"], [
    "foreign",
  ]);
});

test("snapshot history rewinds all five exact source files and every producer row to actual previous Git bytes", () => {
  assert.equal(data.files.length, 5);
  assert.equal(codeTreeDigest(data.afterRows), CURRENT_MAC_SNAPSHOT_PRODUCER);
  assert.equal(codeTreeDigest(data.beforeRows), BEFORE_MAC_SNAPSHOT_PRODUCER);
  const result = inverseMacSnapshotData(data.afterRows, files);
  assert.deepEqual(result.rows, data.beforeRows);
  for (const spec of data.files) {
    const expected = execFileSync(
      "git",
      ["show", `${data.base}:${spec.path}`],
      { maxBuffer: 1024 ** 2, windowsHide: true },
    );
    assert.deepEqual(
      inverseMacSnapshotFile(files.get(spec.path), spec.path),
      expected,
    );
    assert.deepEqual(result.files.get(spec.path), expected);
  }
});

test("older AVFoundation row history validates current HEAD bytes through the newest snapshot inverse", () => {
  const rows = beforeAvfCompatRowsForHistory(data.afterRows, process.cwd());
  assert.equal(codeTreeDigest(rows), BEFORE_AVF_COMPAT_PRODUCER);
});

test("snapshot inverse rejects third producers, extra or missing rows, changed modes and complete-fix deletion", () => {
  for (const spec of data.files) {
    const damaged = Buffer.from(files.get(spec.path));
    damaged[Math.floor(damaged.length / 2)] ^= 1;
    assert.throws(() => inverseMacSnapshotFile(damaged, spec.path));
    const wrong = new Map(files);
    wrong.set(spec.path, damaged);
    assert.throws(() => inverseMacSnapshotData(data.afterRows, wrong));
    const removed = execFileSync("git", ["show", `${data.base}:${spec.path}`], {
      maxBuffer: 1024 ** 2,
      windowsHide: true,
    });
    assert.throws(() => inverseMacSnapshotFile(removed, spec.path));
  }
  assert.throws(() => inverseMacSnapshotData(data.beforeRows, files));
  assert.throws(() => inverseMacSnapshotData(data.afterRows.slice(1), files));
  assert.throws(() =>
    inverseMacSnapshotData([...data.afterRows, data.afterRows[0]], files),
  );
  for (const change of [{ mode: "100755" }, { sha: "0".repeat(40) }]) {
    const wrong = data.afterRows.map((row, i) =>
      i === 0 ? { ...row, ...change } : row,
    );
    assert.throws(() => inverseMacSnapshotData(wrong, files));
  }
});

test("production retains original source-bound predicates and admission flags without either private proof exemption", () => {
  assert.equal(MAC_NATIVE_CENSUS_ADMITTED, true);
  for (const policy of [MAC_SOURCE_POLICY, MAC_INTEL_SOURCE_POLICY]) {
    assert.equal(
      macSourceScopeQualified({ ...policy, image: "20260824.0482.1" }),
      false,
    );
    assert.equal(policy.darwinWriteAdmitted, true);
    assert.equal(macSourceScopeQualified(policy), true);
    assert.equal(
      macSourceScopeQualified({
        ...policy,
        sourceScopeQualification: { ...q },
      }),
      false,
    );
  }
  const core = files
    .get("scripts/lib/cef-engineering-checkpoint.mjs")
    .toString();
  assert(!core.includes("proofOnly || macSourceScopeQualified"));
  assert(core.includes("macSourceScopeQualified({"));
  const census = files.get("scripts/lib/cef-mac-process-census.py").toString();
  assert(census.includes("PRODUCTION_CENSUS_ADMITTED = True"));
  assert(!census.includes("'integration-proof' or native_scope_qualified"));
  assert(
    census.includes(
      "native_scope_qualified(value['target'],value['source'],value['image']) and",
    ),
  );
  const archive = files.get("scripts/lib/cef-checkpoint-archive.py").toString();
  assert(archive.includes("MAC_SOURCE_WRITE_ADMITTED = True"));
  assert(archive.includes("MAC_INTEL_SOURCE_WRITE_ADMITTED = True"));
});
