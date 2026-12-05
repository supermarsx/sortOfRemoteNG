import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  checkpointProfile,
  compileSlice,
  createMacCensusIntegrationProofFactory,
  macCensusIntegrationStatus,
} from "../../scripts/lib/cef-engineering-checkpoint.mjs";

const [root, executable, ...args] = process.argv.slice(2);
const runnerTemp = process.env.RUNNER_TEMP;
assert(path.dirname(root) === runnerTemp);
assert(path.basename(root).startsWith("cef-siso-interrupt-"));
const scratch = path.join(runnerTemp, `cef-mac-census-integration-${randomUUID()}`);
const logs = path.join(root, "logs");
await mkdir(scratch, { mode: 0o700 });
await mkdir(logs, { mode: 0o700 });
const target = "x86_64-apple-darwin";
const { source } = checkpointProfile(target);
const censusFactory = await createMacCensusIntegrationProofFactory({
  target,
  source,
  canonicalRoot: path.join(runnerTemp, "sorng-cef-engineering", target, source),
  scratch,
  python: "/usr/local/Cellar/python@3.14/3.14.7/Frameworks/Python.framework/Versions/3.14/bin/python3.14",
  deadline: performance.now() + 42_000,
});
const compile = await compileSlice(executable, args, {
  cwd: root,
  env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root },
  logs,
  milliseconds: 4_000,
  censusFactory,
});
assert.equal(compile.outcome, "slice-ended");
assert.equal(compile.quiescent, true);
assert.throws(() => process.kill(-compile.groupId, 0), { code: "ESRCH" });
const status = macCensusIntegrationStatus(censusFactory);
assert.equal(status.workerJoined, true);
assert.equal(status.poisoned, false);
const receipt = JSON.parse(
  await readFile(path.join(logs, "checkpoint-compile.outcome.json"), "utf8"),
);
assert.equal(receipt.ownTimerExpired, true);
assert.equal(receipt.quiescence, "observed-lineage-and-root-group");
console.log(JSON.stringify({
  outcome: compile.outcome,
  exitCode: compile.exitCode,
  workerJoined: status.workerJoined,
  nativeAcceptance: false,
}));
