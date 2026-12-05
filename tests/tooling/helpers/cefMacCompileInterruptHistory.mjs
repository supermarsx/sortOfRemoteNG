import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";

// Exact producer history for tests that exercise an older checkpoint.
const fixture = readFileSync(
  new URL(
    "../../fixtures/cef/mac_compile_interrupt_history.json",
    import.meta.url,
  ),
  "utf8",
).replaceAll("\r\n", "\n");
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
assert.equal(Buffer.byteLength(fixture), 2455);
assert.equal(
  sha(fixture),
  "c6261193c8d29f017900defaf99f2977a2b815d0dde5481d9d8d7d99127b495b",
);
const data = JSON.parse(fixture);
export const CURRENT_MAC_COMPILE_INTERRUPT_PRODUCER = data.currentProducer;
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));

function assertPinned(raw, pin) {
  assert.equal(raw.length, pin.bytes);
  assert.equal(sha(raw), pin.sha256);
  assert.equal(blob(raw), pin.blob);
}

function inverse(raw) {
  assertPinned(raw, data.after);
  let text = raw.toString("utf8");
  for (const insertion of data.inserts) {
    assert.equal(text.split(insertion).length, 2);
    text = text.replace(insertion, "");
  }
  const previous = Buffer.from(text);
  assertPinned(previous, data.before);
  return previous;
}

function previousRows(rows) {
  const current = rows.filter((row) => row.path === data.path);
  assert.equal(current.length, 1);
  assert.equal(current[0].mode, "100644");
  assert.equal(current[0].sha, data.after.blob);
  const previous = rows.map((row) =>
    row.path === data.path ? { ...row, sha: data.before.blob } : row,
  );
  assert.equal(digest(previous), data.beforeProducer);
  return previous;
}

export function beforeMacCompileInterruptFile(raw, file) {
  return file === data.path &&
    raw.length === data.after.bytes &&
    sha(raw) === data.after.sha256
    ? inverse(raw)
    : raw;
}

export function beforeMacCompileInterruptData(rows, files) {
  if (digest(rows) !== CURRENT_MAC_COMPILE_INTERRUPT_PRODUCER)
    return { rows, files };
  assert(files instanceof Map && files.size === rows.length);
  for (const row of rows)
    assert.equal(blob(files.get(row.path)), row.sha, row.path);
  const previous = new Map(files);
  previous.set(data.path, inverse(files.get(data.path)));
  return { rows: previousRows(rows), files: previous };
}

export function beforeMacCompileInterruptRows(rows, root) {
  if (digest(rows) !== CURRENT_MAC_COMPILE_INTERRUPT_PRODUCER) return rows;
  const raw = execFileSync("git", ["cat-file", "blob", `HEAD:${data.path}`], {
    cwd: root,
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  inverse(raw);
  return previousRows(rows);
}
