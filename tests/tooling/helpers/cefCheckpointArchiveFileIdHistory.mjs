import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";

// Exact producer history for tests that exercise an older checkpoint.
const fixture = readFileSync(
  new URL(
    "../../fixtures/cef/checkpoint_archive_file_id_history.json",
    import.meta.url,
  ),
  "utf8",
).replaceAll("\r\n", "\n");
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
assert.equal(Buffer.byteLength(fixture), 1674);
assert.equal(
  sha(fixture),
  "57baa92c418087088bf3863b180af520e767c9175ebb4f0bb77e46f8978422eb",
);
const data = JSON.parse(fixture);
export const CURRENT_ARCHIVE_FILE_ID_PRODUCER = data.currentProducer;
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));

function assertPinned(raw, pin) {
  assert.equal(raw.length, pin.bytes);
  assert.equal(sha(raw), pin.sha256);
  assert.equal(blob(raw), pin.blob);
}

function inverse(raw) {
  assertPinned(raw, data.after);
  const text = raw.toString("utf8");
  assert.equal(text.split(data.current).length, 2);
  const previous = Buffer.from(text.replace(data.current, () => data.previous));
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

export function beforeArchiveFileIdFile(raw, file) {
  return file === data.path &&
    raw.length === data.after.bytes &&
    sha(raw) === data.after.sha256
    ? inverse(raw)
    : raw;
}

export function beforeArchiveFileIdData(rows, files) {
  if (digest(rows) !== CURRENT_ARCHIVE_FILE_ID_PRODUCER) return { rows, files };
  assert(files instanceof Map && files.size === rows.length);
  for (const row of rows)
    assert.equal(blob(files.get(row.path)), row.sha, row.path);
  const previous = new Map(files);
  previous.set(data.path, inverse(files.get(data.path)));
  return { rows: previousRows(rows), files: previous };
}

export function beforeArchiveFileIdRows(rows, root) {
  if (digest(rows) !== CURRENT_ARCHIVE_FILE_ID_PRODUCER) return rows;
  const raw = execFileSync("git", ["cat-file", "blob", `HEAD:${data.path}`], {
    cwd: root,
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  inverse(raw);
  return previousRows(rows);
}
