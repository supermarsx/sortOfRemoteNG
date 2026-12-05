import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";
import {
  beforeWindowsArmVerifierDataForHistory,
  beforeWindowsArmVerifierFileForHistory,
  beforeWindowsArmVerifierRowsForHistory,
} from "./cefWindowsArmVerifierReviewedHistory.mjs";
import {
  beforeMacCompileInterruptData,
  beforeMacCompileInterruptFile,
  beforeMacCompileInterruptRows,
} from "./cefMacCompileInterruptHistory.mjs";
import {
  beforeArchiveFileIdData,
  beforeArchiveFileIdFile,
  beforeArchiveFileIdRows,
} from "./cefCheckpointArchiveFileIdHistory.mjs";
import {
  beforeLinuxProcDirectoryData,
  beforeLinuxProcDirectoryFile,
  beforeLinuxProcDirectoryRows,
} from "./cefLinuxProcDirectoryHistory.mjs";

// Exact test-only source history. No build, restore, SDK or runtime authority.
const RAW = readFileSync(
  new URL(
    "../../fixtures/cef/mac_gcs_snapshot_binding_inverse.json",
    import.meta.url,
  ),
);
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
assert.equal(RAW.length, 45673);
assert.equal(
  sha(RAW),
  "bc07435712d9de1ac4389583b110469a33c852b3c6bb1a7988729ef29810d3c6",
);
const DATA = JSON.parse(RAW);
export const CURRENT_MAC_GCS_BINDING_PRODUCER = DATA.currentProducer;
export const BEFORE_MAC_GCS_BINDING_PRODUCER = DATA.beforeProducer;
export const INTEGRATED_RUNTIME_FIXES_PRODUCER =
  "d0b95f37346ade8cecfdad043251ea7bd69deeb758649d2bb5e2b810d3f31764";
const INTEGRATED_FILES = new Set([
  "scripts/lib/cef-checkpoint-archive.py",
  "scripts/lib/cef-engineering-checkpoint.mjs",
  "scripts/lib/cef-owned-sdk-handoff.mjs",
  "scripts/lib/cef-windows-arm-sdk-origin.mjs",
]);
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));
function pin(raw, expected) {
  assert(Buffer.isBuffer(raw));
  assert.equal(raw.length, expected.bytes);
  assert.equal(sha(raw), expected.sha256);
  assert.equal(blob(raw), expected.blob);
}
export function inverseMacGcsBindingFile(raw, file) {
  const spec = DATA.files.find((row) => row.path === file);
  assert(spec, "Unknown GCS source binding source");
  pin(raw, spec.after);
  let text = raw.toString("utf8");
  for (const pair of [...spec.pairs].reverse()) {
    assert.equal(
      text.split(pair.current).length,
      2,
      "Non-unique GCS source binding inverse",
    );
    text = text.replace(pair.current, () => pair.previous);
  }
  const previous = Buffer.from(text);
  pin(previous, spec.before);
  return previous;
}
function beforeRuntimeFixesFile(raw, file) {
  raw = beforeWindowsArmVerifierFileForHistory(raw, file);
  raw = beforeLinuxProcDirectoryFile(raw, file);
  raw = beforeMacCompileInterruptFile(raw, file);
  return beforeArchiveFileIdFile(raw, file);
}
function beforeIntegratedRuntimeFixesRows(rows, read) {
  const previous = rows.map((row) => {
    if (!INTEGRATED_FILES.has(row.path)) return row;
    const current = read(row.path);
    assert.equal(row.mode, "100644");
    assert.equal(blob(current), row.sha);
    const sha = blob(beforeRuntimeFixesFile(current, row.path));
    assert.notEqual(sha, row.sha);
    return { ...row, sha };
  });
  assert.equal(digest(previous), CURRENT_MAC_GCS_BINDING_PRODUCER);
  return previous;
}
export function beforeMacGcsBindingFileForHistory(raw, file) {
  raw = beforeRuntimeFixesFile(raw, file);
  const spec = DATA.files.find((row) => row.path === file);
  return spec &&
    raw.length === spec.after.bytes &&
    sha(raw) === spec.after.sha256
    ? inverseMacGcsBindingFile(raw, file)
    : raw;
}
function rewindRows(rows) {
  assert.deepEqual(
    rows.map((row) => ({
      mode: row.mode,
      type: "blob",
      sha: row.sha,
      path: row.path,
    })),
    DATA.afterRows,
    "GCS binding full producer rows differ",
  );
  assert.equal(rows.length, 132);
  assert.equal(new Set(rows.map((row) => row.path)).size, 132);
  assert.equal(digest(rows), CURRENT_MAC_GCS_BINDING_PRODUCER);
  const previous = rows.map((row) => {
    const spec = DATA.files.find((file) => file.path === row.path);
    return spec ? { ...row, sha: spec.before.blob } : row;
  });
  assert.deepEqual(
    previous.map((row) => ({
      mode: row.mode,
      type: "blob",
      sha: row.sha,
      path: row.path,
    })),
    DATA.beforeRows,
  );
  assert.equal(digest(previous), BEFORE_MAC_GCS_BINDING_PRODUCER);
  return previous;
}
export function beforeMacGcsBindingDataForHistory(rows, files) {
  if (digest(rows) === INTEGRATED_RUNTIME_FIXES_PRODUCER) {
    assert(files instanceof Map && files.size === rows.length);
    for (const row of rows)
      assert.equal(blob(files.get(row.path)), row.sha, row.path);
    const previous = new Map(files);
    rows = beforeIntegratedRuntimeFixesRows(rows, (file) => files.get(file));
    for (const file of INTEGRATED_FILES)
      previous.set(file, beforeRuntimeFixesFile(files.get(file), file));
    files = previous;
  }
  ({ rows, files } = beforeWindowsArmVerifierDataForHistory(rows, files));
  ({ rows, files } = beforeMacCompileInterruptData(rows, files));
  ({ rows, files } = beforeArchiveFileIdData(rows, files));
  ({ rows, files } = beforeLinuxProcDirectoryData(rows, files));
  if (digest(rows) !== CURRENT_MAC_GCS_BINDING_PRODUCER) return { rows, files };
  return inverseMacGcsBindingData(rows, files);
}
export function inverseMacGcsBindingData(rows, files) {
  assert.equal(digest(rows), CURRENT_MAC_GCS_BINDING_PRODUCER);
  assert(files instanceof Map && files.size === rows.length);
  for (const row of rows)
    assert.equal(blob(files.get(row.path)), row.sha, row.path);
  const previous = new Map(files);
  for (const spec of DATA.files)
    previous.set(
      spec.path,
      inverseMacGcsBindingFile(files.get(spec.path), spec.path),
    );
  const previousRows = rewindRows(rows);
  for (const row of previousRows)
    assert.equal(blob(previous.get(row.path)), row.sha, row.path);
  return { rows: previousRows, files: previous };
}
export function beforeMacGcsBindingRowsForHistory(rows, root) {
  if (digest(rows) === INTEGRATED_RUNTIME_FIXES_PRODUCER)
    rows = beforeIntegratedRuntimeFixesRows(rows, (file) =>
      execFileSync("git", ["cat-file", "blob", `HEAD:${file}`], {
        cwd: root,
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }),
    );
  rows = beforeWindowsArmVerifierRowsForHistory(rows, root);
  rows = beforeMacCompileInterruptRows(rows, root);
  rows = beforeArchiveFileIdRows(rows, root);
  rows = beforeLinuxProcDirectoryRows(rows, root);
  if (digest(rows) !== CURRENT_MAC_GCS_BINDING_PRODUCER) return rows;
  const raw = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 2 << 20,
    input: DATA.files.map((spec) => `HEAD:${spec.path}\n`).join(""),
  });
  let offset = 0;
  for (const spec of DATA.files) {
    const end = raw.indexOf(10, offset);
    assert(end >= offset);
    const matched = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(
      raw.subarray(offset, end).toString(),
    );
    assert(matched);
    assert.equal(matched[1], spec.after.blob);
    const bytes = Number(matched[2]);
    offset = end + 1;
    inverseMacGcsBindingFile(raw.subarray(offset, offset + bytes), spec.path);
    offset += bytes;
    assert.equal(raw[offset++], 10);
  }
  assert.equal(offset, raw.length);
  return rewindRows(rows);
}
