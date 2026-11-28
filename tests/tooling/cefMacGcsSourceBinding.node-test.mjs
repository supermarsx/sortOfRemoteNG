import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  checkpointProfile,
  codeTreeDigest,
} from "../../scripts/lib/cef-engineering-checkpoint.mjs";
import {
  inverseMacGcsBindingFile,
  inverseMacGcsBindingData,
  CURRENT_MAC_GCS_BINDING_PRODUCER,
  BEFORE_MAC_GCS_BINDING_PRODUCER,
} from "./helpers/cefMacGcsBindingReviewedHistory.mjs";

const file = "scripts/lib/cef-mac-gcs-normalize.py";
const raw = readFileSync(file);
const data = JSON.parse(
  readFileSync(
    "tests/fixtures/cef/mac_gcs_snapshot_binding_inverse.json",
    "utf8",
  ),
);
const profiles = Object.fromEntries(
  ["x86_64-apple-darwin", "aarch64-apple-darwin"].map((target) => [
    target,
    checkpointProfile(target).source,
  ]),
);
const python = process.platform === "win32" ? "python" : "python3";
const previousSources = {
  "x86_64-apple-darwin":
    "15af3ea9142658464a5227f365bbcc92e4ab52675d5ed6f81cbb4faa3afc91b4",
  "aarch64-apple-darwin":
    "cb334e9c4146dfe82c9be3f5a4ec043ea56986c66d69c5a84486ac8db43d5fd5",
};

test("actual GCS main admits only current profile roots before filesystem work", () => {
  // Host and filesystem boundaries are mocked deliberately; this is no native host proof.
  const result = execFileSync(
    python,
    [
      "-I",
      "-B",
      "-S",
      "-c",
      `
import contextlib,importlib.util,io,json,sys,time
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('gcs_binding',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
profiles=json.loads(sys.argv[2]);previous=json.loads(sys.argv[3]);assert m.SOURCES==profiles
for target,source in profiles.items():
 root='/Users/runner/work/_temp/sorng-cef-engineering/'+target+'/'+source+'/source'
 deadline=str(int(time.time()*1000)+4000)
 with patch.object(m.sys,'platform','darwin'),patch.object(m.platform,'machine',return_value='x86_64'),patch.object(m.signal,'signal'),patch.object(m,'normalize_root',return_value={'synthetic':True}) as normalize:
  with patch.object(m.sys,'argv',['owned-gcs',target,root,deadline]),contextlib.redirect_stdout(io.StringIO()):m.main()
  assert normalize.call_count==1 and normalize.call_args.args[0]==Path(root)
  normalize.reset_mock()
  for rejected in (previous[target],'0'*64):
   wrong='/Users/runner/work/_temp/sorng-cef-engineering/'+target+'/'+rejected+'/source'
   with patch.object(m.sys,'argv',['owned-gcs',target,wrong,deadline]):
    try:m.main()
    except m.PrepError as e:assert e.code=='ARGUMENTS'
    else:raise AssertionError('stale source root admitted')
   assert normalize.call_count==0
  for platform,architecture in [('linux','x86_64'),('darwin','arm64')]:
   with patch.object(m.sys,'platform',platform),patch.object(m.platform,'machine',return_value=architecture),patch.object(m.sys,'argv',['owned-gcs',target,root,deadline]):
    try:m.main()
    except m.PrepError as e:assert e.code=='TARGET'
    else:raise AssertionError('unsupported build host admitted')
   assert normalize.call_count==0
print(json.dumps({'targets':len(profiles),'currentRootsAdmitted':2,'staleAndUnknownRootsDenied':4,'unsupportedHostsDenied':4,'filesystemWork':False,'nativeProof':False}))
`,
      file,
      JSON.stringify(profiles),
      JSON.stringify(previousSources),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 16384 },
  );
  assert.deepEqual(JSON.parse(result), {
    targets: 2,
    currentRootsAdmitted: 2,
    staleAndUnknownRootsDenied: 4,
    unsupportedHostsDenied: 4,
    filesystemWork: false,
    nativeProof: false,
  });
});

test("current read-only ARM external diagnostic binds the selected profile source", () => {
  const workflow = readFileSync(
    ".github/workflows/cef-sdk-layout-probe.yml",
    "utf8",
  );
  const match =
    /require\(profile\.source ===\s*"([a-f0-9]{64})", "MAC_ARM_EXTERNAL_SOURCE"\)/.exec(
      workflow,
    );
  assert(match);
  assert.equal(match[1], profiles["aarch64-apple-darwin"]);
});

test("GCS binding changes only two source rows and exactly rewinds the entire previous helper", () => {
  const before = execFileSync("git", ["show", `${data.base}:${file}`], {
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  assert.deepEqual(inverseMacGcsBindingFile(raw, file), before);
  const body = raw.toString();
  const old = before.toString();
  let restored = body;
  for (const [target, source] of Object.entries(profiles))
    restored = restored.replace(source, previousSources[target]);
  assert.equal(restored, old);
  const changed = Buffer.from(raw);
  changed[Math.floor(changed.length / 2)] ^= 1;
  assert.throws(() => inverseMacGcsBindingFile(changed, file));
  assert.throws(() => inverseMacGcsBindingFile(before, file));
});

test("GCS binding history verifies every producer row and rejects unrelated byte or row changes", () => {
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
  files.set(file, raw);
  assert.equal(
    codeTreeDigest(data.afterRows),
    CURRENT_MAC_GCS_BINDING_PRODUCER,
  );
  assert.equal(
    codeTreeDigest(data.beforeRows),
    BEFORE_MAC_GCS_BINDING_PRODUCER,
  );
  assert.deepEqual(
    inverseMacGcsBindingData(data.afterRows, files).rows,
    data.beforeRows,
  );
  const damaged = new Map(files);
  const other = "scripts/lib/cef-engineering-checkpoint.mjs";
  damaged.set(other, Buffer.concat([files.get(other), Buffer.from("\n")]));
  assert.throws(() => inverseMacGcsBindingData(data.afterRows, damaged));
  assert.throws(() => inverseMacGcsBindingData(data.beforeRows, files));
  assert.throws(() => inverseMacGcsBindingData(data.afterRows.slice(1), files));
  assert.throws(() =>
    inverseMacGcsBindingData([...data.afterRows, data.afterRows[0]], files),
  );
  for (const change of [{ mode: "100755" }, { sha: "0".repeat(40) }])
    assert.throws(() =>
      inverseMacGcsBindingData(
        data.afterRows.map((row, i) => (i === 0 ? { ...row, ...change } : row)),
        files,
      ),
    );
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    data.files[0].after.sha256,
  );
});
