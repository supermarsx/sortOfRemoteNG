import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const runId = 46178459220;
const head = "0316114d90a6712e3eb916d6d635b78012f79e75";
const branch = "codex/mac-snapshot-source-proof-20261128";
const worktree = path.join(root, ".orchestration/worktrees/mac-snapshot-proof");
const output = path.join(root, ".artifacts/cef-six-platform-20261128/mac-proof-46178459220");
await fs.mkdir(output, { recursive: true });
const sha = b => createHash("sha256").update(b).digest("hex");
const api = (route, binary = false) => {
  const raw = execFileSync("gh", ["api", `repos/supermarsx/sortOfRemoteNG/${route}`], { maxBuffer: 4 * 1024 ** 2, windowsHide: true });
  return binary ? raw : JSON.parse(raw);
};
const { WITNESSES, parseGitWitness, validateReport } = await import(pathToFileURL(path.join(worktree, "tests/fixtures/cef/mac_clang_resource_carrier.mjs")));
const { CANDIDATE, publicSourceScopeCases } = await import(pathToFileURL(path.join(worktree, "tests/fixtures/cef/mac_source_scope_binding.mjs")));
const { validateSupervisorReport } = await import(pathToFileURL(path.join(worktree, "tests/fixtures/cef/mac_process_census_carrier.mjs")));
const rawWitness = execFileSync("git", ["cat-file", "--batch"], { cwd: worktree, input: WITNESSES.map(p => `${head}:${p}\n`).join(""), maxBuffer: 2 * 1024 ** 2, windowsHide: true });
const witness = parseGitWitness(rawWitness).map(r => ({ path: r.path, bytes: r.bytes.length, sha256: r.sha256 }));
const witnessSha256 = sha(Buffer.from(JSON.stringify(witness)));
const before = api(`actions/runs/${runId}`);
const jobsBefore = api(`actions/runs/${runId}/jobs?per_page=100`);
const listingBefore = api(`actions/runs/${runId}/artifacts?per_page=100`);
function checkRun(run) {
  assert.equal(run.head_sha, head);
  assert.equal(run.head_branch, branch);
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.path, ".github/workflows/cef-mac-clang-resource-proof.yml");
  assert.equal(run.repository.id, 1010282954);
  assert.equal(run.run_attempt, 1);
}
checkRun(before);
for (const [name, value] of Object.entries({"run-before": before, "jobs-before": jobsBefore, "artifacts-before": listingBefore})) await fs.writeFile(path.join(output, name + ".json"), JSON.stringify(value, null, 2) + "\n");
const reports = {};
for (const [kind, artifactName, jobName, names] of [
  ["metadata", `cef-mac-clang-resource-proof-${runId}-1`, "proof", ["proof.json", "carrier.json"]],
  ["supervisor", `cef-mac-new-source-supervisor-proof-${runId}-1`, "supervisor-scope", ["proof.json", "scope-carrier.json"]],
]) {
  const matches = listingBefore.artifacts.filter(a => a.name === artifactName);
  if (!matches.length) continue;
  assert.equal(matches.length, 1);
  const artifact = matches[0];
  assert.equal(artifact.expired, false);
  assert.equal(artifact.workflow_run.head_sha, head);
  const job = jobsBefore.jobs.find(j => j.name === jobName);
  assert(job && job.status === "completed" && job.conclusion === "success");
  const zip = api(`actions/artifacts/${artifact.id}/zip`, true);
  assert.equal(zip.length, artifact.size_in_bytes);
  assert.equal(`sha256:${sha(zip)}`, artifact.digest);
  const zipPath = path.join(output, `${kind}.zip`);
  await fs.writeFile(zipPath, zip);
  const extracted = JSON.parse(execFileSync("python", ["-I", "-B", "-S", "-c", "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); expected=json.loads(sys.argv[2]); assert sorted(z.namelist())==sorted(expected); assert sum(i.file_size for i in z.infolist())<262144; print(json.dumps({n:z.read(n).decode('utf8') for n in expected}))", zipPath, JSON.stringify(names)], { maxBuffer: 512 * 1024, windowsHide: true }));
  for (const [name, text] of Object.entries(extracted)) await fs.writeFile(path.join(output, `${kind}-${name}`), text);
  const raw = Object.fromEntries(Object.entries(extracted).map(([name, text]) => [name, { bytes: Buffer.byteLength(text), sha256: sha(Buffer.from(text)) }]));
  if (kind === "metadata") {
    const report = JSON.parse(extracted["proof.json"]);
    const expected = { head, runId: String(runId), runAttempt: "1", attemptId: report.attemptId, sourceWitnessSha256: witnessSha256 };
    validateReport(report, expected);
    const carrier = JSON.parse(extracted["carrier.json"]);
    assert.equal(carrier.sourceWitnessSha256, witnessSha256);
    reports[kind] = { artifact, raw, complete: true, sources: report.cases.map(row => ({ target: row.target, source: row.source })) };
  } else {
    const scope = JSON.parse(extracted["scope-carrier.json"]);
    assert.equal(scope.head, head);
    assert.equal(scope.runId, String(runId));
    assert.equal(scope.runAttempt, "1");
    assert.equal(scope.candidateProducer, CANDIDATE.producer);
    assert.equal(scope.candidateOriginalFreezeSha256, CANDIDATE.originalFreezeSha256);
    assert.deepEqual(scope.sources, CANDIDATE.sources);
    assert.equal(scope.sourceWitnessSha256, witnessSha256);
    assert.deepEqual(scope.witness, witness);
    assert.equal(scope.complete, true);
    for (const key of ["productionAdmitted", "productionInputWrites", "sourceAcquisition", "GNExecuted", "sdkBuilt", "nativeAcceptance", "runtimeReady"]) assert.equal(scope[key], false);
    assert.deepEqual(scope.productionRefusals.before, scope.productionRefusals.after);
    assert.deepEqual(scope.productionRefusals.pythonBefore, scope.productionRefusals.pythonAfter);
    assert.equal(scope.productionRefusals.before.length, publicSourceScopeCases().length);
    const inner = validateSupervisorReport(JSON.parse(extracted["proof.json"]));
    assert.deepEqual(scope.supervisor, inner);
    reports[kind] = { artifact, raw, complete: true, positiveSupervisorCases: inner.cases };
  }
}
const after = api(`actions/runs/${runId}`);
const listingAfter = api(`actions/runs/${runId}/artifacts?per_page=100`);
checkRun(after);
const jobsAfter = api(`actions/runs/${runId}/jobs?per_page=100`);
for (const [name, value] of Object.entries({"run-after": after, "jobs-after": jobsAfter, "artifacts-after": listingAfter})) await fs.writeFile(path.join(output, name + ".json"), JSON.stringify(value, null, 2) + "\n");
for (const value of Object.values(reports)) {
  const live = listingAfter.artifacts.find(a => a.id === value.artifact.id);
  assert(live && live.digest === value.artifact.digest && !live.expired && live.size_in_bytes === value.artifact.size_in_bytes);
}
const complete = after.status === "completed" && after.conclusion === "success" && reports.metadata?.complete && reports.supervisor?.complete;
const authenticated = { schemaVersion: 1, kind: "authenticated-held-mac-snapshot-source-proof", observedAt: new Date().toISOString(), runId, head, branch, status: after.status, conclusion: after.conclusion, sourceWitnessSha256: witnessSha256, candidateProducer: CANDIDATE.producer, candidateFreezeSha256: CANDIDATE.originalFreezeSha256, sources: CANDIDATE.sources, reports, complete: Boolean(complete), productionPromotionApproved: false, nativeAcceptance: false, runtimeReady: false };
await fs.writeFile(path.join(output, "authenticated.json"), JSON.stringify(authenticated, null, 2) + "\n");
console.log(JSON.stringify({ runId, status: after.status, conclusion: after.conclusion, complete: Boolean(complete), authenticatedReports: Object.keys(reports), sourceWitnessSha256: witnessSha256 }));
