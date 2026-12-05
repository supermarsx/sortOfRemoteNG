import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";

// Exact test history for Windows acceptance code in the shared producer tree.
const rawData = Buffer.from(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_arm_verifier_history.json",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("\r\n", "\n"),
);
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
assert.equal(rawData.length, 11742);
assert.equal(
  sha(rawData),
  "f0d065ee16e04694ad1376a356bc97a551b5592d75363559c7756d70141fbcc0",
);
const data = JSON.parse(rawData);
export const CURRENT_WINDOWS_ARM_VERIFIER_PRODUCER = data.currentProducer;
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));

function inverse(raw, spec) {
  assert.equal(raw.length, spec.after.bytes);
  assert.equal(sha(raw), spec.after.sha256);
  assert.equal(blob(raw), spec.after.blob);
  let text = raw.toString("utf8");
  for (const { current, previous } of spec.pairs) {
    assert.equal(text.split(current).length, 2, spec.path);
    text = text.replace(current, () => previous);
  }
  const old = Buffer.from(text);
  assert.equal(old.length, spec.before.bytes);
  assert.equal(sha(old), spec.before.sha256);
  assert.equal(blob(old), spec.before.blob);
  return old;
}

export function beforeWindowsArmVerifierFileForHistory(raw, file) {
  const spec = data.files.find((entry) => entry.path === file);
  return spec &&
    raw.length === spec.after.bytes &&
    sha(raw) === spec.after.sha256
    ? inverse(raw, spec)
    : raw;
}

function previousRows(rows) {
  const previous = rows.map((row) => {
    const spec = data.files.find((entry) => entry.path === row.path);
    if (!spec) return row;
    assert.equal(row.mode, spec.mode);
    assert.equal(row.sha, spec.after.blob);
    return { ...row, sha: spec.before.blob };
  });
  assert.equal(digest(previous), data.beforeProducer);
  return previous;
}

export function beforeWindowsArmVerifierDataForHistory(rows, files) {
  if (digest(rows) !== CURRENT_WINDOWS_ARM_VERIFIER_PRODUCER)
    return { rows, files };
  assert(files instanceof Map && files.size === rows.length);
  for (const row of rows)
    assert.equal(blob(files.get(row.path)), row.sha, row.path);
  const oldFiles = new Map(files);
  for (const spec of data.files)
    oldFiles.set(spec.path, inverse(files.get(spec.path), spec));
  return { rows: previousRows(rows), files: oldFiles };
}

export function beforeWindowsArmVerifierRowsForHistory(rows, root) {
  if (digest(rows) !== CURRENT_WINDOWS_ARM_VERIFIER_PRODUCER) return rows;
  for (const spec of data.files) {
    const raw = execFileSync("git", ["cat-file", "blob", `HEAD:${spec.path}`], {
      cwd: root,
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    inverse(raw, spec);
  }
  return previousRows(rows);
}
