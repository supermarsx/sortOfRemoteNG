import { beforeMacImageFileForHistory } from "./cefMacImageReviewedHistory.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";
import {
  beforeMacGcsBindingFileForHistory,
  beforeMacGcsBindingDataForHistory,
  beforeMacGcsBindingRowsForHistory,
} from "./cefMacGcsBindingReviewedHistory.mjs";

// Exact test-only source history. No build, restore, SDK or runtime authority.
const RAW = readFileSync(
  new URL(
    "../../fixtures/cef/mac_snapshot_compat_inverse.json",
    import.meta.url,
  ),
);
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
assert.equal(RAW.length, 66800);
assert.equal(
  sha(RAW),
  "f47c4a698525fdd42af2906199b10778787d0a247eb0dad0d07a325cd8dbe333",
);
const DATA = JSON.parse(RAW);
export const CURRENT_MAC_SNAPSHOT_PRODUCER = DATA.currentProducer;
export const BEFORE_MAC_SNAPSHOT_PRODUCER = DATA.beforeProducer;
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));
function pin(raw, expected) {
  assert(Buffer.isBuffer(raw));
  assert.equal(raw.length, expected.bytes);
  assert.equal(sha(raw), expected.sha256);
  assert.equal(blob(raw), expected.blob);
}
export function inverseMacSnapshotFile(raw, file) {
  const spec = DATA.files.find((row) => row.path === file);
  assert(spec, "Unknown snapshot compatibility source");
  pin(raw, spec.after);
  let text = raw.toString("utf8");
  for (const pair of [...spec.pairs].reverse()) {
    assert.equal(
      text.split(pair.current).length,
      2,
      "Non-unique snapshot compatibility inverse",
    );
    text = text.replace(pair.current, () => pair.previous);
  }
  const previous = Buffer.from(text);
  pin(previous, spec.before);
  return previous;
}
export function beforeMacSnapshotFileForHistory(raw, file) {
  raw = beforeMacGcsBindingFileForHistory(raw, file);
  const spec = DATA.files.find((row) => row.path === file);
  return spec &&
    raw.length === spec.after.bytes &&
    sha(raw) === spec.after.sha256
    ? inverseMacSnapshotFile(raw, file)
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
    "Snapshot full producer rows differ",
  );
  assert.equal(rows.length, 132);
  assert.equal(new Set(rows.map((row) => row.path)).size, 132);
  assert.equal(digest(rows), CURRENT_MAC_SNAPSHOT_PRODUCER);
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
  assert.equal(digest(previous), BEFORE_MAC_SNAPSHOT_PRODUCER);
  return previous;
}
export function beforeMacSnapshotDataForHistory(rows, files) {
  ({ rows, files } = beforeMacGcsBindingDataForHistory(rows, files));
  if (digest(rows) !== CURRENT_MAC_SNAPSHOT_PRODUCER) return { rows, files };
  return inverseMacSnapshotData(rows, files);
}
export function inverseMacSnapshotData(rows, files) {
  assert.equal(digest(rows), CURRENT_MAC_SNAPSHOT_PRODUCER);
  assert(files instanceof Map && files.size === rows.length);
  for (const row of rows)
    assert.equal(blob(files.get(row.path)), row.sha, row.path);
  const previous = new Map(files);
  for (const spec of DATA.files)
    previous.set(
      spec.path,
      inverseMacSnapshotFile(files.get(spec.path), spec.path),
    );
  const previousRows = rewindRows(rows);
  for (const row of previousRows)
    assert.equal(blob(previous.get(row.path)), row.sha, row.path);
  return { rows: previousRows, files: previous };
}
export function beforeMacSnapshotRowsForHistory(rows, root) {
  rows = beforeMacGcsBindingRowsForHistory(rows, root);
  if (digest(rows) !== CURRENT_MAC_SNAPSHOT_PRODUCER) return rows;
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
    const bytes = Number(matched[2]);
    offset = end + 1;
    const current = raw.subarray(offset, offset + bytes);
    assert.equal(blob(current), matched[1]);
    inverseMacSnapshotFile(
      beforeMacImageFileForHistory(current, spec.path),
      spec.path,
    );
    offset += bytes;
    assert.equal(raw[offset++], 10);
  }
  assert.equal(offset, raw.length);
  return rewindRows(rows);
}
