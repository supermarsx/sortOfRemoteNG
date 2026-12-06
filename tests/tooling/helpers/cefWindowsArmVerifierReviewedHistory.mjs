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
const origin = "scripts/lib/cef-windows-arm-sdk-origin.mjs";
export const CURRENT_WINDOWS_ARM_SOURCE_BUDGET_PRODUCER =
  "c9d38e6aa31eb0c7f2c78f0f61ce452c64b98a75288fd7dab39738f2b1cec2e2";
export const CURRENT_WINDOWS_ARM_SOURCE_CPU_PRODUCER =
  "d92f4ad362b0f667a4ee30bcfdb4f1da89badd8e480658d88708b5a0eb264e06";
const sourceBudgetBlob = "1de41b469145cc531a809938a7cfbb2c2cfc4633";
const sourceCpuBlob = "92ead5e8d0e7f9a8c3bdad6b8b7005037e419f5d";
const beforeSourceBudgetBlob = "e59177c22d6af7dc00a09647dd5323c31bd2bc1e";
const sourceBudgetSha =
  "9eb34e87a8ca6da47bf7ee8f5d8bacc384f1377b87edeeb78b160bb3f5bd48c8";

export function beforeWindowsArmSourceBudgetFileForHistory(raw, file) {
  if (
    file === origin &&
    raw.length === 94345 &&
    sha(raw) ===
      "0fc98b0183245bd97828b242903dc32f7bc174347602f622e1f5b55d8fc35e65"
  ) {
    assert.equal(blob(raw), sourceCpuBlob);
    const text = raw.toString();
    const start = "  const sourceCpuRate =\n";
    const after =
      "  need(\n    !identities.has(rawJob(sj, 131072, sourceCpuRate)) &&";
    assert.equal(text.split(start).length, 2);
    assert.equal(text.split(after).length, 2);
    assert.ok(text.indexOf(start) < text.indexOf(after));
    raw = Buffer.from(
      text.slice(0, text.indexOf(start)) +
        text
          .slice(text.indexOf(after))
          .replace("rawJob(sj, 131072, sourceCpuRate)", "rawJob(sj, 131072)"),
    );
    assert.equal(sha(raw), sourceBudgetSha);
  }
  if (
    file !== origin ||
    raw.length !== 93977 ||
    sha(raw) !== sourceBudgetSha
  )
    return raw;
  assert.equal(blob(raw), sourceBudgetBlob);
  let text = raw.toString("utf8");
  for (const [current, previous] of [
    [
      "  // The current producer reserves 150 seconds in its four-hour source phase.\n" +
        "  // Its Job may spend up to 30 of those seconds joining cleanup.\n" +
        "  const maxSourceJobMs =\n" +
        "    source.image === CURRENT_IMAGE ? 14_400_000 - 150_000 + 30_000 : 7_230_000;\n",
      "",
    ],
    ["sj.value.elapsedMs <= maxSourceJobMs", "sj.value.elapsedMs <= 7230000"],
    [
      '  need(\n    sj.value.elapsedMs + elapsed <= seal.producerTiming.producerElapsedMs,\n    "RAW_ELAPSED",\n  );',
      '  need(elapsed <= seal.producerTiming.producerElapsedMs, "RAW_ELAPSED");',
    ],
  ]) {
    assert.equal(text.split(current).length, 2);
    text = text.replace(current, () => previous);
  }
  const previous = Buffer.from(text);
  assert.equal(previous.length, 93687);
  assert.equal(
    sha(previous),
    "bf877a16a1f0ae6d2c5e7a440dd451211cc8ac3b092cd27b5a546be1c54957a7",
  );
  assert.equal(blob(previous), beforeSourceBudgetBlob);
  return previous;
}

function beforeSourceBudgetRows(rows, originBlob) {
  const previous = rows.map((row) => {
    if (row.path !== origin) return row;
    assert.equal(row.mode, "100644");
    assert.equal(row.sha, originBlob);
    return { ...row, sha: beforeSourceBudgetBlob };
  });
  assert.equal(digest(previous), CURRENT_WINDOWS_ARM_VERIFIER_PRODUCER);
  return previous;
}

function sourceBudgetHistoryBlob(rows) {
  const producer = digest(rows);
  if (producer === CURRENT_WINDOWS_ARM_SOURCE_CPU_PRODUCER) return sourceCpuBlob;
  if (producer === CURRENT_WINDOWS_ARM_SOURCE_BUDGET_PRODUCER)
    return sourceBudgetBlob;
  return null;
}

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
  raw = beforeWindowsArmSourceBudgetFileForHistory(raw, file);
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
  const originBlob = sourceBudgetHistoryBlob(rows);
  if (originBlob) {
    assert(files instanceof Map && files.size === rows.length);
    assert.equal(blob(files.get(origin)), originBlob);
    files = new Map(files);
    files.set(
      origin,
      beforeWindowsArmSourceBudgetFileForHistory(files.get(origin), origin),
    );
    rows = beforeSourceBudgetRows(rows, originBlob);
  }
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
  const originBlob = sourceBudgetHistoryBlob(rows);
  if (originBlob) rows = beforeSourceBudgetRows(rows, originBlob);
  if (digest(rows) !== CURRENT_WINDOWS_ARM_VERIFIER_PRODUCER) return rows;
  for (const spec of data.files) {
    const raw = execFileSync("git", ["cat-file", "blob", `HEAD:${spec.path}`], {
      cwd: root,
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    inverse(
      originBlob ? beforeWindowsArmSourceBudgetFileForHistory(raw, spec.path) : raw,
      spec,
    );
  }
  return previousRows(rows);
}
