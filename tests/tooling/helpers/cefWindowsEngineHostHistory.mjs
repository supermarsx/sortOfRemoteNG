import { beforeReaderFile } from "./cefWindowsReaderHistory.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const specs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_engine_host_arch_inverse.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const metadataSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_metadata_diagnostic_inverse.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const worker = "native/windows-arm-full-sdk/full-sdk-engine-worker.mjs";
const cacheSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_siso_cache_inverse.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const capSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_compile_cap_inverse.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const hooksSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_hooks_budget_inverse.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const restoreInputSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_restore_input_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const sourceCpuSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_source_cpu_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
// Next layer: the short DOS-device cwd for the cef-engine compile.
const compileAliasSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_compile_alias_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
// Outermost layer: the restore allowance for a reordered .gcs_entries.
const gcsEntriesSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_gcs_entries_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const image340Specs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_image_340_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const packCheckSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_pack_check_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const shortCheckoutSpecs = JSON.parse(
  readFileSync(
    new URL(
      "../../fixtures/cef/windows_short_checkout_history.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
function withoutHistoricalInputs(text, file, history) {
  const spec = history[file];
  if (!spec) return text;
  const normal =
    file.startsWith("tests/") || file.endsWith(".yml")
      ? text.replaceAll("\r\n", "\n")
      : text;
  if (sha(normal) !== spec.sha256) return text;
  assert.equal(Buffer.byteLength(normal), spec.bytes);
  text = normal;
  for (const pair of spec.pairs) {
    assert.equal(text.split(pair.current).length, 2);
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(Buffer.byteLength(text), spec.beforeBytes);
  assert.equal(sha(text), spec.beforeSha256);
  return text;
}
export function withoutShortCheckout(text, file) {
  text = withoutHistoricalInputs(text, file, image340Specs);
  text = withoutHistoricalInputs(text, file, packCheckSpecs);
  return withoutHistoricalInputs(text, file, shortCheckoutSpecs);
}
// Only exact whole files enter each historical inverse.
export function hooksBudgetInput(text, file) {
  // The accounting-inverse tests address the workflow by its short name.
  if (file === "workflow") file = ".github/workflows/windows-arm-full-sdk.yml";
  text = withoutShortCheckout(text, file);
  text = withoutHistoricalInputs(text, file, gcsEntriesSpecs);
  text = withoutHistoricalInputs(text, file, compileAliasSpecs);
  text = withoutHistoricalInputs(text, file, sourceCpuSpecs);
  text = withoutHistoricalInputs(text, file, restoreInputSpecs);
  return text;
}
export function withoutHooksBudget(text, file) {
  if (file === "scripts/lib/cef-windows-arm-sdk-origin.mjs")
    text = beforeReaderFile(Buffer.from(text), file).toString("utf8");
  if (file === "workflow") file = ".github/workflows/windows-arm-full-sdk.yml";
  text = hooksBudgetInput(text, file);
  const spec = hooksSpecs[file];
  if (!spec) return text;
  // Only ordinary Git text witnesses (tests/) and the LF-indexed workflow may expand to CRLF on Windows.
  const normal =
    file.startsWith("tests/") ||
    file.startsWith("scripts/") ||
    file.endsWith(".yml")
      ? text.replaceAll("\r\n", "\n")
      : text;
  if (sha(normal) !== spec.sha256) return text;
  text = normal;
  assert.equal(Buffer.byteLength(text), spec.bytes, "HOOKS_BUDGET_BYTES");
  for (const pair of spec.pairs) {
    assert.equal(text.split(pair.current).length, 2, "HOOKS_BUDGET_COUNT");
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(
    Buffer.byteLength(text),
    spec.beforeBytes,
    "HOOKS_BUDGET_OLD_BYTES",
  );
  assert.equal(sha(text), spec.beforeSha256, "HOOKS_BUDGET_OLD_WHOLE");
  return text;
}
// Image requalification (20261116.315.1): the history layers invert whole current files to
// their old states, whose pins and names are the previous image's. Models that need the
// current pins after the older layers are inverted apply this forward table last.
const requalForwardPairs = JSON.parse(
  readFileSync(
    new URL("../../fixtures/cef/windows_requal_forward.json", import.meta.url),
    "utf8",
  ),
);
export function requalForward(text) {
  for (const [from, to] of requalForwardPairs) text = text.replaceAll(from, to);
  return text;
}
// Outermost layer: the optional compile_cap_minutes input in the controller.
export function withoutCompileCapInput(text, file) {
  text = withoutHooksBudget(text, file);
  // The accounting-inverse tests address the workflow by its short name.
  if (file === "workflow") file = ".github/workflows/windows-arm-full-sdk.yml";
  const spec = capSpecs[file];
  if (!spec) return text;
  // The workflow is pinned by its LF index bytes; a Windows checkout is CRLF.
  const normal = file.endsWith(".yml") ? text.replaceAll("\r\n", "\n") : text;
  if (sha(normal) !== spec.sha256) return text;
  text = normal;
  assert.equal(
    Buffer.byteLength(text),
    spec.bytes,
    "COMPILE_CAP_HISTORY_BYTES",
  );
  for (const pair of spec.pairs) {
    assert.equal(
      text.split(pair.current).length,
      2,
      "COMPILE_CAP_HISTORY_COUNT",
    );
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(
    Buffer.byteLength(text),
    spec.beforeBytes,
    "COMPILE_CAP_HISTORY_OLD_BYTES",
  );
  assert.equal(sha(text), spec.beforeSha256, "COMPILE_CAP_HISTORY_OLD_WHOLE");
  return text;
}
export function withoutSisoMetadataCache(text, file) {
  text = withoutCompileCapInput(text, file);
  if (file === "tests/tooling/windowsArmFullSdk.node-test.mjs")
    text = text.replaceAll("\r\n", "\n");
  const spec = cacheSpecs[file];
  assert(spec, "SISO_CACHE_HISTORY_SCOPE");
  assert.equal(Buffer.byteLength(text), spec.bytes, "SISO_CACHE_HISTORY_BYTES");
  assert.equal(sha(text), spec.sha256, "SISO_CACHE_HISTORY_WHOLE");
  for (const pair of spec.pairs) {
    assert.equal(
      text.split(pair.current).length,
      2,
      "SISO_CACHE_HISTORY_COUNT",
    );
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(
    Buffer.byteLength(text),
    spec.beforeBytes,
    "SISO_CACHE_HISTORY_OLD_BYTES",
  );
  assert.equal(sha(text), spec.beforeSha256, "SISO_CACHE_HISTORY_OLD_WHOLE");
  return text;
}
export function sisoMetadataCachePrefix(text, file) {
  text = withoutCompileCapInput(text, file);
  const spec = cacheSpecs[file];
  if (file === "tests/tooling/windowsArmFullSdk.node-test.mjs")
    text = text.replaceAll("\r\n", "\n");
  return spec && sha(text) === spec.sha256
    ? withoutSisoMetadataCache(text, file)
    : text;
}
// Test DATA only: never imported by native execution or SDK admission.
export function withoutSourceMetadataDiagnostic(text, file) {
  text = sisoMetadataCachePrefix(text, file);
  const spec = metadataSpecs[file];
  assert(spec, "METADATA_HISTORY_SCOPE");
  assert.equal(Buffer.byteLength(text), spec.bytes, "METADATA_HISTORY_BYTES");
  assert.equal(sha(text), spec.sha256, "METADATA_HISTORY_WHOLE");
  for (const pair of spec.pairs) {
    assert.equal(text.split(pair.current).length, 2, "METADATA_HISTORY_COUNT");
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(
    Buffer.byteLength(text),
    spec.beforeBytes,
    "METADATA_HISTORY_OLD_BYTES",
  );
  assert.equal(sha(text), spec.beforeSha256, "METADATA_HISTORY_OLD_WHOLE");
  return text;
}
export function sourceMetadataDiagnosticPrefix(text, file) {
  text = sisoMetadataCachePrefix(text, file);
  const spec = metadataSpecs[file];
  return spec && sha(text) === spec.sha256
    ? withoutSourceMetadataDiagnostic(text, file)
    : text;
}
export function withoutEngineHostArchitecture(text, file = worker) {
  text = sourceMetadataDiagnosticPrefix(text, file);
  const spec = specs[file];
  assert(spec, "ENGINE_HOST_SCOPE");
  assert.equal(Buffer.byteLength(text), spec.bytes, "ENGINE_HOST_BYTES");
  assert.equal(sha(text), spec.sha256, "ENGINE_HOST_WHOLE");
  for (const pair of spec.pairs) {
    assert.equal(text.split(pair.current).length, 2, "ENGINE_HOST_COUNT");
    text = text.replace(pair.current, () => pair.previous);
  }
  assert.equal(
    Buffer.byteLength(text),
    spec.beforeBytes,
    "ENGINE_HOST_OLD_BYTES",
  );
  assert.equal(sha(text), spec.beforeSha256, "ENGINE_HOST_OLD_WHOLE");
  return text;
}
export function engineHostArchitecturePrefix(text, file = worker) {
  text = sourceMetadataDiagnosticPrefix(text, file);
  const spec = specs[file];
  return spec && sha(text) === spec.sha256
    ? withoutEngineHostArchitecture(text, file)
    : text;
}
