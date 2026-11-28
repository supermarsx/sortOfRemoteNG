// Frozen denied candidate bytes. This proof cannot issue production authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CANDIDATE } from "./mac_source_scope_candidate.mjs";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";
export { CANDIDATE };
export const OLD_SOURCES = Object.freeze({
  "aarch64-apple-darwin": "cb334e9c4146dfe82c9be3f5a4ec043ea56986c66d69c5a84486ac8db43d5fd5",
  "x86_64-apple-darwin": "15af3ea9142658464a5227f365bbcc92e4ab52675d5ed6f81cbb4faa3afc91b4",
});
const sha = b => createHash("sha256").update(b).digest("hex");
const blob = b => createHash("sha1").update(Buffer.from(`blob ${b.length}\0`)).update(b).digest("hex");
export function verifyCandidateWitness(rows) {
  assert.equal(CANDIDATE.kind, "held-unqualified-mac-source-scope-candidate");
  assert.equal(CANDIDATE.originalFreezeSha256, "8255e333ceb9941c6f3f9cc701d4f36558a5c6b5e877f8e73fea381391d82ab0");
  assert.equal(CANDIDATE.producer, "5e3bcb881813eab77f2128f421f339c40f55852e4c48e6028ad86e4b9041ca31");
  assert.equal(CANDIDATE.productionAdmitted, false);
  assert.equal(CANDIDATE.sourceFiles.length, 7);
  assert.equal(CANDIDATE.nativeInputFiles.length, 64);
  assert.equal(new Set(rows.map(row => row.path)).size, rows.length, "SCOPE_PROOF_DUPLICATE_WITNESS");
  const byPath = new Map(rows.map(row => [row.path, row.bytes]));
  const freeze = byPath.get("tests/fixtures/cef/mac_snapshot_candidate_freeze.json");
  assert(Buffer.isBuffer(freeze), "SCOPE_PROOF_MISSING_FREEZE");
  assert.equal(sha(freeze), CANDIDATE.originalFreezeSha256, "SCOPE_PROOF_FREEZE_DRIFT");
  for (const expected of [...CANDIDATE.sourceFiles, ...CANDIDATE.nativeInputFiles]) {
    const raw = byPath.get(expected.path);
    assert(Buffer.isBuffer(raw), "SCOPE_PROOF_MISSING_CANDIDATE");
    assert.equal(raw.length, expected.bytes, "SCOPE_PROOF_ORIGINAL_BYTES");
    assert.equal(sha(raw), expected.sha256, "SCOPE_PROOF_ORIGINAL_SHA");
    assert.equal(blob(raw), expected.blob, "SCOPE_PROOF_ORIGINAL_GIT_BLOB");
    assert.equal(expected.mode, "100644");
  }
}
export function verifySelectedRows(raw, rows) {
  verifyCandidateWitness(rows);
  assert(Buffer.isBuffer(raw) && raw.length < 128 * 1024, "SCOPE_PROOF_TREE_BOUND");
  const tree = raw.toString("utf8").trim().split("\n").map(line => {
    const match = /^(100644) (blob) ([a-f0-9]{40})\t([^\r\n]+)$/.exec(line);
    assert(match, "SCOPE_PROOF_TREE_ROW");
    return { mode: match[1], type: "blob", sha: match[3], path: match[4] };
  });
  assert.equal(tree.length, 196);
  assert.equal(CANDIDATE.selectedRows.length, 132);
  const selectedPaths = new Set(CANDIDATE.selectedRows.map(row => row.path));
  const actual = tree.filter(row => selectedPaths.has(row.path));
  assert.deepEqual(actual, CANDIDATE.selectedRows, "SCOPE_PROOF_SELECTED_TREE_DRIFT");
  const native = tree.filter(row => !selectedPaths.has(row.path));
  assert.equal(native.length, 64);
  const expectedNative = new Map(CANDIDATE.nativeInputFiles.map(row => [row.path, row]));
  for (const row of native) {
    const expected = expectedNative.get(row.path);
    assert(expected, "SCOPE_PROOF_EXTRA_NATIVE_INPUT");
    assert.deepEqual(row, { mode: expected.mode, type: "blob", sha: expected.blob, path: expected.path });
  }
  assert.equal(codeTreeDigest(actual), CANDIDATE.producer);
  return { rows: 132, candidateProducer: CANDIDATE.producer, proofProducer: CANDIDATE.producer, candidateOriginalTreeVerified: true };
}
export function publicSourceScopeCases() {
  return ["aarch64-apple-darwin", "x86_64-apple-darwin"].flatMap(target => [
    ["old", OLD_SOURCES[target]], ["new", CANDIDATE.sources[target]], ["wrong", "0".repeat(64)],
  ].map(([label, source]) => ({ target, source, case: label, modesDenied: 3, productionAdmitted: false })));
}
export function validatePublicSourceScopes(value) {
  assert(value && Object.keys(value).sort().join(",") === "after,before", "SCOPE_PROOF_PUBLIC_SCOPES");
  assert.deepEqual(value.before, publicSourceScopeCases());
  assert.deepEqual(value.after, publicSourceScopeCases());
  return value;
}
