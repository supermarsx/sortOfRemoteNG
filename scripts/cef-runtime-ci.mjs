#!/usr/bin/env node
// Trusted, explicit engine producer. Never used by ordinary application builds.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  statfs,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import {
  assertMacSourceWriteAdmission,
  assertMacIntelSourceWriteAdmission,
} from "./lib/cef-mac-source-metadata.mjs";
import { TARGETS } from "./browser-runtime-package.mjs";
import { RECIPE as HOSTED_RECIPE } from "./cef-hosted-bootstrap.mjs";
import { inventoryCustomArtifact } from "./cef-custom-artifact-inventory.mjs";
import {
  checkpointHost,
  compileSlice,
  hostRemaining,
  SOURCE_METADATA_DATE_EPOCH,
} from "./lib/cef-engineering-checkpoint.mjs";
import {
  prepareMacMetalToolchain,
  revalidateMacMetalToolchain,
  macMetalCommandDiagnostic,
  macMetalFingerprint,
} from "./cef-hosted-provision.mjs";
import {
  customRuntimeBuildRecipe,
  identitySha256,
  preflightCustomRuntime,
  sourceAcquisitionPlan,
  validateSourceLock,
  verifySourceBuildIsolation,
  verifySourceCheckoutVersion,
  verifyToolchainFiles,
} from "./lib/browser-custom-runtime.mjs";
import {
  bindRuntimeRelease,
  RELEASE_LIMITS,
  releaseRelativePath,
  validateRuntimeReleaseDescriptor,
} from "./lib/browser-runtime-release.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const MAX_RELEASE_ASSET = 2 * 1024 ** 3 - 1; // GitHub requires < 2 GiB.
const FIELDS = ["sourceLock", "manifest", "receipt", "archive"];
export const RUNNERS = Object.freeze(
  Object.fromEntries(
    TARGETS.map((target) => {
      const arch = target.startsWith("aarch64") ? "ARM64" : "X64";
      const platform = target.includes("windows")
        ? "Windows"
        : target.includes("linux")
          ? "Linux"
          : "macOS";
      return [
        target,
        ["self-hosted", "sorng-cef-engine", platform, arch, `cef-${target}`],
      ];
    }),
  ),
);

export const HELP = `Explicit patched CEF engineering producer (no admission grant):
  plan --inputs CHECKOUT_RELATIVE_DIR --target all|TRIPLE
  build --inputs CHECKOUT_RELATIVE_DIR --target TRIPLE --repository OWNER/REPO --execute
  publish --bundle DIR --repository OWNER/REPO --execute

plan validates every lock-referenced file before dispatching expensive runners.
build requires native dedicated runners, RUNNER_TEMP outside the checkout and all
node_modules ancestors, and provisioned SORNG_CEF_TOOLS_ROOT. It fetches/syncs
pinned source, runs upstream hooks/build, packages a flat minimal SDK, inventories
real bytes, and round-trips extraction. No system packages are installed.

Each target's existing toolchain-lock files array must pin (size + SHA-256):
  cef-ci-runner-<target>.json
at the tools root. That reviewed JSON has EXACT fields:
  schemaVersion: 1, kind: "sorng-cef-ci-runner", target: TRIPLE,
  python: "relative/path/to/python", path: ["relative/tool/bin"],
  syncJobs: 1..8, buildJobs: 1..32, environment: { ... }
Python itself must be in the same toolchain inventory (Python >= 3.12 required).
Environment permits GYP_MSVS_OVERRIDE_PATH, GYP_MSVS_VERSION, WINDOWSSDKDIR,
WDK_DIR, SDKROOT, DEVELOPER_DIR, MACOSX_DEPLOYMENT_TARGET. Values are literals
or @TOOLS@/relative, @SOURCE@/relative, @DEPOT@/relative; never private absolute
paths. path entries are additional provisioned directories beneath tools root.
All map bytes affect the full source-lock identity through the toolchain pin.
Provisioned system/SDK dependencies still require review; this is not a hermetic
toolchain attestation. No six-target production locks are supplied or invented.

publish is a separate protected-environment job on the default branch, with
GH_TOKEN granted contents:write only there. It creates an engineering prerelease,
compares existing asset bytes, never overwrites, and uploads runtime.json last.
Each asset must be under 2 GiB. Raw runtime.json SHA-256 requires independent
review before adding descriptorUrl/descriptorSha256 to the consumer catalog.
Source/build logs stay in RUNNER_TEMP; partial outputs are preserved on failure.
`;

const fail = (message) => {
  throw new Error(message);
};
function shape(value, fields, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    fail(`${label}: exact fields required (${fields.join(", ")})`);
}
export function stableJson(value) {
  const sort = (item) =>
    Array.isArray(item)
      ? item.map(sort)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, sort(item[key])]),
          )
        : item;
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const exists = async (file) => {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return (
    rel === "" ||
    (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
  );
};

export async function measure(file, maximum = MAX_RELEASE_ASSET) {
  const info = await lstat(file);
  if (
    !info.isFile() ||
    !Number.isSafeInteger(info.size) ||
    info.size <= 0 ||
    info.size > maximum
  )
    fail(
      `Invalid/oversized regular asset: ${path.basename(file)} (release assets must be under 2 GiB)`,
    );
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return { sha256: digest.digest("hex"), size: info.size };
}
async function pinned(root, pin) {
  releaseRelativePath(pin.path);
  const file = path.resolve(root, pin.path);
  if (!inside(await realpath(root), await realpath(file)))
    fail("Pinned input escapes its root");
  const actual = await measure(file);
  if (
    actual.sha256 !== pin.sha256 ||
    (pin.size !== undefined && actual.size !== pin.size)
  )
    fail(`Reviewed input mismatch: ${pin.path}`);
  return file;
}
export function releaseIdentity(sourceLock, target) {
  validateSourceLock(sourceLock);
  if (!sourceLock.builds.some((item) => item.target === target))
    fail("Target has no reviewed build pin");
  const sourceLockSha256 = identitySha256(sourceLock);
  const key = `${sourceLockSha256}-${target}`;
  return {
    key,
    sourceLockSha256,
    tag: `cef-patched-${key}`,
    archive: `sorng-cef-custom-${key}.tar.bz2`,
  };
}
const mapName = (target) => `cef-ci-runner-${target}.json`;
export const WINDOWS_GIT_PROGRAMS = Object.freeze({
  "x86_64-pc-windows-msvc": "Program Files/Git/ucrt64/bin/git.exe",
  "aarch64-pc-windows-msvc": "Program Files/Git/clangarm64/bin/git.exe",
});
export const WINDOWS_GIT_TEMPLATE_SHA256 =
  "51253d48d2c9e101cd3f79d99f4a7efdbbb85350007b065d9e963296f6f7f23c";
export async function verifyWindowsGitProgram({
  runner,
  target,
  toolchain,
  toolsRoot,
}) {
  if (runner.git !== WINDOWS_GIT_PROGRAMS[target])
    fail("A reviewed explicit native Windows Git program is required");
  const pin = toolchain.files.find((entry) => entry.path === runner.git);
  if (!pin) fail("The selected Windows Git program has no reviewed file pin");
  return pinned(toolsRoot, pin);
}
export async function prepareWindowsGitLauncher({
  depot,
  gitExecutable,
  logs,
}) {
  if (!path.isAbsolute(gitExecutable) || /[%!^&|<>"\r\n]/.test(gitExecutable))
    fail("Unsafe explicit Windows Git program path");
  const template = await readFile(
    path.join(depot, "bootstrap", "git.template.bat"),
  );
  if (
    createHash("sha256").update(template).digest("hex") !==
    WINDOWS_GIT_TEMPLATE_SHA256
  )
    fail("Pinned depot_tools Git launcher template mismatch");
  const bytes = Buffer.from(
    template
      .toString("utf8")
      .replace("${GIT_PATH_PREPEND}", path.dirname(gitExecutable))
      .replace("${GIT_PROGRAM}", gitExecutable),
  );
  if (bytes.includes(Buffer.from("${")))
    fail("Unresolved Git launcher template field");
  await writeFile(path.join(depot, "git.bat"), bytes, { flag: "wx" });
  const receipt = {
    kind: "reviewed-native-windows-git-launcher",
    gitExecutable,
    depotToolsCommit: "c101dcbe0489c455fce7c2247bfee19680b116c3",
    templateSha256: WINDOWS_GIT_TEMPLATE_SHA256,
    launcherSha256: createHash("sha256").update(bytes).digest("hex"),
    bootstrapExecuted: false,
    globalGitConfigurationWritten: false,
    pathFallbackAllowed: false,
  };
  await writeFile(
    path.join(logs, "windows-git-launcher.json"),
    stableJson(receipt),
    { flag: "wx" },
  );
  return receipt;
}

function toolchainShape(value, target) {
  shape(value, ["schemaVersion", "kind", "target", "files"], "toolchain lock");
  if (
    value.schemaVersion !== 1 ||
    value.kind !== "sorng-cef-toolchain-lock" ||
    value.target !== target ||
    !Array.isArray(value.files) ||
    !value.files.length
  )
    fail("Invalid target toolchain inventory");
  const names = new Set();
  for (const item of value.files) {
    shape(item, ["path", "size", "sha256"], "toolchain pin");
    releaseRelativePath(item.path);
    if (
      !/^[a-f0-9]{64}$/.test(item.sha256) ||
      /^0+$/.test(item.sha256) ||
      !Number.isSafeInteger(item.size) ||
      item.size <= 0 ||
      names.has(item.path.toLowerCase())
    )
      fail("Invalid/duplicate toolchain pin");
    names.add(item.path.toLowerCase());
  }
  if (!value.files.some((pin) => pin.path === mapName(target)))
    fail(`Missing reviewed runner map pin: ${mapName(target)}`);
  return value;
}

export async function plan({
  inputs,
  target = "all",
  checkout = ROOT,
  runnerMode = "dedicated",
}) {
  if (!["dedicated", "hosted"].includes(runnerMode))
    fail("Unknown engine runner mode");
  releaseRelativePath(inputs);
  const base = await realpath(checkout);
  const inputsRoot = await realpath(path.resolve(base, inputs));
  if (!inside(base, inputsRoot))
    fail("Reviewed inputs must be inside the trusted checkout");
  const sourceLock = validateSourceLock(
    await json(path.join(inputsRoot, "source-lock.json")),
  );
  const selected = target === "all" ? TARGETS : [target];
  if (selected.some((item) => !TARGETS.includes(item)))
    fail("Unknown engine target");
  for (const item of selected) releaseIdentity(sourceLock, item); // Missing target fails before any fetch.
  for (const pin of [...sourceLock.patches, sourceLock.bridge.header])
    await pinned(inputsRoot, pin);
  // Validate ALL lock inputs, not just the selected target: identity covers all pins.
  const hostedMaps = new Map();
  for (const item of sourceLock.builds) {
    const toolchain = await json(await pinned(inputsRoot, item.toolchainLock));
    toolchainShape(toolchain, item.target);
    if (runnerMode === "hosted") {
      const mapPin = toolchain.files.find(
        (entry) => entry.path === mapName(item.target),
      );
      const map = validateRunnerMap(
        await json(await pinned(inputsRoot, mapPin)),
        item.target,
      );
      if (map.schemaVersion !== 2)
        fail("Hosted builds require reviewed image-bound runner maps");
      if (
        selected.includes(item.target) &&
        item.target.includes("windows") &&
        (map.git !== WINDOWS_GIT_PROGRAMS[item.target] ||
          !toolchain.files.some((pin) => pin.path === map.git))
      )
        fail(
          "Hosted Windows acquisition requires a reviewed explicit native Git file pin",
        );
      hostedMaps.set(item.target, map);
    }
    await customRuntimeBuildRecipe({
      sourceLock,
      inputsRoot,
      target: item.target,
      checkouts: { cef: base, chromium: base, depotTools: base },
    });
  }
  return {
    sourceLock,
    inputsRoot,
    matrix: {
      include: selected.map((item) => ({
        target: item,
        runners:
          runnerMode === "hosted"
            ? hostedMaps.get(item).hosted.runner
            : RUNNERS[item],
        ...(runnerMode === "hosted"
          ? {
              provisionTarget: hostedBuildHost(item, hostedMaps.get(item))
                .target,
              runnerMode,
            }
          : {}),
        key: releaseIdentity(sourceLock, item).key,
      })),
    },
  };
}

const ENV_NAMES = new Set([
  "GYP_MSVS_OVERRIDE_PATH",
  "GYP_MSVS_VERSION",
  "WINDOWSSDKDIR",
  "WDK_DIR",
  "SDKROOT",
  "DEVELOPER_DIR",
  "MACOSX_DEPLOYMENT_TARGET",
]);
export function validateRunnerMap(value, target) {
  shape(
    value,
    [
      "schemaVersion",
      "kind",
      "target",
      "python",
      "path",
      "syncJobs",
      "buildJobs",
      "environment",
      ...(Object.hasOwn(value ?? {}, "git") ? ["git"] : []),
      ...(value?.schemaVersion === 2 ? ["hosted"] : []),
    ],
    "runner map",
  );
  if (
    ![1, 2].includes(value.schemaVersion) ||
    value.kind !== "sorng-cef-ci-runner" ||
    value.target !== target
  )
    fail("Runner map target/schema mismatch");
  if (value.schemaVersion === 2) {
    shape(
      value.hosted,
      [
        "runner",
        "imageOS",
        "imageVersion",
        "platform",
        "architecture",
        "acceptanceRunner",
      ],
      "hosted runner identity",
    );
    const expected = hostedBuildHost(target, value);
    const native = HOSTED_RECIPE.targets.find(
      (entry) => entry.target === target,
    );
    if (
      value.hosted.runner !== expected.runner ||
      value.hosted.platform !== expected.platform ||
      value.hosted.architecture !== expected.architecture ||
      value.hosted.acceptanceRunner !== native.runner ||
      typeof value.hosted.imageOS !== "string" ||
      typeof value.hosted.imageVersion !== "string" ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(value.hosted.imageOS) ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(value.hosted.imageVersion)
    )
      fail(
        "Hosted runner identity does not match the reviewed fixed target contract",
      );
    if (value.syncJobs > 2 || value.buildJobs > 4)
      fail("Hosted engine parallelism exceeds its reviewed bound");
  }
  if (Object.hasOwn(value, "git") && value.git !== WINDOWS_GIT_PROGRAMS[target])
    fail("Runner Git program must be the reviewed target-native executable");
  releaseRelativePath(value.python);
  if (!Array.isArray(value.path) || value.path.length > 32)
    fail("Invalid runner PATH additions");
  value.path.forEach(releaseRelativePath);
  for (const [key, max] of [
    ["syncJobs", 8],
    ["buildJobs", 32],
  ])
    if (!Number.isInteger(value[key]) || value[key] < 1 || value[key] > max)
      fail(`Bounded ${key} required`);
  if (
    !value.environment ||
    typeof value.environment !== "object" ||
    Array.isArray(value.environment)
  )
    fail("Invalid runner environment");
  for (const [key, val] of Object.entries(value.environment)) {
    if (!ENV_NAMES.has(key) || typeof val !== "string")
      fail(`Unreviewable runner environment: ${key}`);
    const templated = /^@(TOOLS|SOURCE|DEPOT)@\/(.+)$/.exec(val);
    if (templated) releaseRelativePath(templated[2]);
    else if (!/^[A-Za-z0-9_.-]+$/.test(val))
      fail("Runner environment must be relocatable, not host-absolute");
  }
  return value;
}

export function hostedBuildHost(target, map) {
  const source = HOSTED_RECIPE.targets.find((entry) => entry.target === target);
  if (!source) fail("Unknown hosted target");
  // Only these upstream-supported, same-OS cross-builds are permitted. Linux
  // cross-builds require an explicit pinned x64 map; historical native ARM maps
  // and the no-map default retain their original host identity. Actual output
  // ELF/Mach-O architecture is checked independently, never inferred from host.
  const cross =
    target === "aarch64-apple-darwin"
      ? "x86_64-apple-darwin"
      : target === "aarch64-unknown-linux-gnu" &&
          map?.hosted?.platform === "linux" &&
          map.hosted.architecture === "x64" &&
          map.hosted.runner === "ubuntu-24.04"
        ? "x86_64-unknown-linux-gnu"
        : null;
  return cross
    ? HOSTED_RECIPE.targets.find((entry) => entry.target === cross)
    : source;
}

// acceptedImageVersions is the reviewed, exact set of hosted images whose build-relevant contents
// are equivalent to the map's own pin. It can only widen the pin to named versions: it must contain
// the pin, hold at most four unique exact strings, and never means "any image".
export function assertHostedBuildIdentity(
  map,
  target,
  env,
  platform = process.platform,
  architecture = process.arch,
  acceptedImageVersions = [],
) {
  validateRunnerMap(map, target);
  if (
    !Array.isArray(acceptedImageVersions) ||
    acceptedImageVersions.length > 4 ||
    new Set(acceptedImageVersions).size !== acceptedImageVersions.length ||
    !acceptedImageVersions.every(
      (version) =>
        typeof version === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(version),
    ) ||
    (acceptedImageVersions.length > 0 &&
      !acceptedImageVersions.includes(map.hosted.imageVersion))
  )
    fail(
      "Accepted hosted images must be an exact reviewed set containing the reviewed pin",
    );
  const expected = hostedBuildHost(target, map);
  if (
    map.schemaVersion !== 2 ||
    platform !== expected.platform ||
    architecture !== expected.architecture ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    env.GITHUB_REPOSITORY_VISIBILITY !== "public" ||
    env.ImageOS !== map.hosted.imageOS ||
    (env.ImageVersion !== map.hosted.imageVersion &&
      !acceptedImageVersions.includes(env.ImageVersion))
  )
    fail("Hosted build OS, architecture or reviewed image identity changed");
  return {
    platform,
    architecture,
    imageOS: env.ImageOS,
    imageVersion: env.ImageVersion,
    target,
    crossCompiled: expected.target !== target,
  };
}

export function assertHostedCapacity(
  { availableGiB, memoryGiB, cpus },
  runner,
) {
  if (
    !Number.isFinite(availableGiB) ||
    availableGiB < HOSTED_RECIPE.minimumFreeDiskGiB ||
    !Number.isFinite(memoryGiB) ||
    memoryGiB < HOSTED_RECIPE.minimumMemoryGiB ||
    !Number.isSafeInteger(cpus) ||
    cpus < runner.buildJobs
  )
    fail("Hosted engine workspace or bounded CPU/RAM capacity is insufficient");
}

const ADMISSION_STAGES = new Set([
  "identity",
  "capacity",
  "runner-map",
  "tool-pins",
  "runner-path",
  "workspace",
  "isolation",
  "workdir",
]);

const PREPARATION_PHASES = new Set([
  "environment",
  "metal",
  "external-inputs",
  "mac-gcs-preparation",
]);
const PREPARATION_CAUSES = new Set([
  "MAC_SOURCE_HOST_SCOPE",
  "MAC_SOURCE_ENV_SCOPE",
  "MAC_SOURCE_RUNNER_SCOPE",
  "MAC_SOURCE_IDENTITY_SCOPE",
  "MAC_METAL_SELECTED_ENV",
  "MAC_METAL_FILE_BOUND",
  "MAC_METAL_FILE_CHANGED",
  "MAC_METAL_VERSION_BOUND",
  "MAC_METAL_VERSION_MISSING",
  "MAC_METAL_OBSERVATION",
  "MAC_METAL_DOWNLOAD_POLICY",
  "MAC_METAL_DEADLINE",
  "MAC_METAL_COMMAND_FAILED",
  "MAC_METAL_RESOLVED_PATH",
  "MAC_METAL_COMPONENT_DRIFT",
  "MAC_METAL_PROBE_FAILED",
  "MAC_METAL_UNAVAILABLE",
  "MAC_EXTERNAL_ATTESTATION",
  "MAC_EXTERNAL_CONTEXT",
  "MAC_EXTERNAL_DEADLINE",
  "MAC_EXTERNAL_ENTRY_CYCLE",
  "MAC_EXTERNAL_ENTRY_KIND",
  "MAC_EXTERNAL_ENTRY_TARGET",
  "MAC_EXTERNAL_ENTRY",
  "MAC_EXTERNAL_METAL",
  "MAC_EXTERNAL_MODE",
  "MAC_EXTERNAL_OUTPUT",
  "MAC_EXTERNAL_PINS",
  "MAC_EXTERNAL_PLAN",
  "MAC_EXTERNAL_PYTHON",
  "MAC_EXTERNAL_REPORT_CHANGED",
  "MAC_EXTERNAL_REPORT_HASH",
  "MAC_EXTERNAL_REPORT_PARENT",
  "MAC_EXTERNAL_REPORT",
  "MAC_EXTERNAL_REQUIRED_PIN",
  "MAC_EXTERNAL_RESULT",
  "MAC_EXTERNAL_ROLE",
  "MAC_EXTERNAL_SDK_RELATION_CHANGED",
  "MAC_EXTERNAL_SDK_RELATION",
  "MAC_EXTERNAL_SDK",
  "MAC_EXTERNAL_SELECTED",
  "MAC_EXTERNAL_TARGET",
  "MAC_EXTERNAL_TOTALS",
]);

// At most two closed-schema records per fixed phase. Observation failures never
// replace the operation's original result, exception or cancellation object.
export async function observePreparationPhase(
  logs,
  phase,
  operation,
  { openFile = open, emit = console.log } = {},
) {
  if (!PREPARATION_PHASES.has(phase))
    fail("Invalid preparation observation phase");
  let file;
  try {
    file = await openFile(
      path.join(logs, `preparation-${phase}.jsonl`),
      "wx",
      0o600,
    );
  } catch {
    /* Observation only. */
  }
  const record = async (status, cause, metalCommand) => {
    const value = {
      kind: "cef-pre-acquisition",
      phase,
      status,
      ...(cause ? { cause } : {}),
      ...(metalCommand ? { metalCommand } : {}),
    };
    const line = JSON.stringify(value);
    try {
      emit(`[cef-runtime-ci] preparation=${line}`);
    } catch {
      /* Observation only. */
    }
    try {
      await file?.writeFile(line + "\n");
    } catch {
      /* Observation only. */
    }
  };
  try {
    await record("start");
    try {
      const result = await operation();
      await record("pass");
      return result;
    } catch (error) {
      let cause = "operation-failed";
      try {
        const message = error?.message;
        if (PREPARATION_CAUSES.has(message)) cause = message;
      } catch {
        /* Even an error accessor must not replace the primary. */
      }
      await record("failure", cause, macMetalCommandDiagnostic(error));
      throw error;
    }
  } finally {
    try {
      await file?.close();
    } catch {
      /* Observation only. */
    }
  }
}

// Retain an exclusive file handle in the already-owned preparation logs. No
// exception text or caller-supplied record is serialized. These observations do
// not grant admission or change the original checks, inputs or deadlines.
export async function hostedAdmissionRecorder(logs) {
  const file = await open(
    path.join(logs, "hosted-admission.jsonl"),
    "wx",
    0o600,
  );
  let rows = 0,
    bytes = 0,
    active = null,
    closed = false;
  const seen = new Set();
  const record = async (value) => {
    const line = `${JSON.stringify(value)}\n`;
    if (closed || rows >= 20 || bytes + Buffer.byteLength(line) > 16 * 1024)
      fail("Hosted admission observation bound");
    rows++;
    bytes += Buffer.byteLength(line);
    await file.writeFile(line);
  };
  const finite = (value) =>
    Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
      ? value
      : null;
  return {
    async run(stage, operation) {
      if (!ADMISSION_STAGES.has(stage) || seen.has(stage) || active || closed)
        fail("Invalid hosted admission observation stage");
      seen.add(stage);
      active = stage;
      try {
        await record({ stage, status: "start" });
        const result = await operation();
        await record({ stage, status: "pass" });
        return result;
      } catch (error) {
        // A diagnostic write must not replace the original policy/OS failure.
        try {
          await record({ stage, status: "fail" });
        } catch {
          // The original operation remains failed; no later action is admitted.
        }
        throw error;
      } finally {
        active = null;
      }
    },
    async capacity(measured, runner) {
      if (active !== "capacity")
        fail("Capacity observation requires its stage");
      await record({
        stage: "capacity",
        status: "observed",
        availableGiB: finite(measured.availableGiB),
        totalMemoryGiB: finite(measured.memoryGiB),
        availableParallelism: Number.isSafeInteger(measured.cpus)
          ? finite(measured.cpus)
          : null,
        minimumFreeDiskGiB: HOSTED_RECIPE.minimumFreeDiskGiB,
        minimumMemoryGiB: HOSTED_RECIPE.minimumMemoryGiB,
        requiredParallelism: runner.buildJobs,
        admitted: null,
      });
      try {
        assertHostedCapacity(measured, runner);
      } catch (error) {
        try {
          await record({
            stage: "capacity",
            status: "admission",
            admitted: false,
          });
        } catch {
          // Preserve the original capacity rejection.
        }
        throw error;
      }
      await record({ stage: "capacity", status: "admission", admitted: true });
    },
    async close() {
      if (closed) return;
      closed = true;
      await file.close();
    },
  };
}

export function buildEnvironment(
  map,
  { toolsRoot, source, depot, python },
  inherited = process.env,
  sourceMetadata = false,
) {
  if (
    (typeof sourceMetadata !== "boolean" &&
      sourceMetadata !== "mac-arm" &&
      sourceMetadata !== "mac-intel") ||
    (sourceMetadata === true && map.target !== "aarch64-unknown-linux-gnu") ||
    (sourceMetadata === "mac-arm" && map.target !== "aarch64-apple-darwin") ||
    (sourceMetadata === "mac-intel" && map.target !== "x86_64-apple-darwin")
  )
    fail("Closed Linux ARM source metadata environment");
  if (sourceMetadata === "mac-arm")
    assertMacSourceWriteAdmission(undefined, inherited, map);
  if (sourceMetadata === "mac-intel")
    assertMacIntelSourceWriteAdmission(undefined, inherited, map);
  const env = { ...inherited };
  // Credentials belong to the read/publish client, never upstream build hooks.
  for (const key of Object.keys(env))
    if (
      /^(GH_|GITHUB_|ACTIONS_|RUNNER_|INPUT_|RBE_|RECLIENT_|SISO_|NINJA_|GN_|GYP_|CEF_|DEPOT_TOOLS_|PYTHON|NODE_OPTIONS$|CC$|CXX$|CFLAGS$|CXXFLAGS$|LDFLAGS$|SDKROOT$|DEVELOPER_DIR$|WINDOWSSDKDIR$|WDK_DIR$|MACOSX_DEPLOYMENT_TARGET$|GIT_CONFIG|GIT_DIR$|GIT_WORK_TREE$)/i.test(
        key,
      )
    )
      delete env[key];
  const inheritedPath = inherited.PATH ?? inherited.Path ?? "";
  for (const key of Object.keys(env))
    if (key.toLowerCase() === "path") delete env[key];
  const locations = { TOOLS: toolsRoot, SOURCE: source, DEPOT: depot };
  for (const [key, val] of Object.entries(map.environment))
    env[key] = val.replace(
      /^@(TOOLS|SOURCE|DEPOT)@\/(.+)$/,
      (_, name, suffix) => path.join(locations[name], suffix),
    );
  if (sourceMetadata) {
    // Fixed before acquisition/hooks; pinned autoninja also sets this for actions.
    delete env.PYTHONPYCACHEPREFIX;
    env.PYTHONDONTWRITEBYTECODE = "1";
    env.SOURCE_DATE_EPOCH = SOURCE_METADATA_DATE_EPOCH;
  }
  env.PATH = [
    depot,
    path.dirname(python),
    ...map.path.map((entry) => path.join(toolsRoot, entry)),
    inheritedPath,
  ].join(path.delimiter);
  return {
    ...env,
    // The pinned CEF generator otherwise omits ARM64 on an Intel Mac, even
    // with target_cpu=arm64 and GN_OUT_CONFIGS=Release_GN_arm64. This is a CPU
    // configuration opt-in for this explicit target, never an inherited flag.
    ...(map.target === "aarch64-apple-darwin" ? { CEF_ENABLE_ARM64: "1" } : {}),
    DEPOT_TOOLS_UPDATE: "0",
    DEPOT_TOOLS_WIN_TOOLCHAIN: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export async function sourceWorkspace(temp, checkout = ROOT) {
  if (!temp) fail("RUNNER_TEMP is required");
  const root = await realpath(temp);
  const repo = await realpath(checkout);
  if (inside(repo, root) || inside(root, repo))
    fail("RUNNER_TEMP must be outside and independent of the checkout");
  await verifySourceBuildIsolation(root);
  // Acquisition itself rejects spaces. Fail now, before fetching Chromium.
  sourceAcquisitionPlan(path.join(root, "cef-ci-probe", "source"));
  return mkdtemp(path.join(root, "cef-ci-"));
}

export function createHostedBuildBudget(
  milliseconds = 300 * 60_000,
  clock = () => performance.now(),
) {
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds <= 0 ||
    milliseconds > 300 * 60_000
  )
    fail("Hosted build budget must be bounded to 300 minutes");
  const deadline = clock() + milliseconds;
  return {
    remaining: () => Math.max(0, deadline - clock()),
    assertRemaining() {
      if (this.remaining() <= 0)
        fail("Hosted build budget exhausted; inspect retained diagnostics");
    },
  };
}

async function stopOwnedBuildChild(child, env) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return "not-started";
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null)
      return "parent-ended-descendants-unconfirmed";
    return new Promise((resolve) => {
      const killer = spawn(
        path.join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, shell: false, stdio: "ignore" },
      );
      const timer = setTimeout(() => {
        killer.kill();
        resolve("cleanup-timeout");
      }, 5000);
      killer.once("error", () => {
        clearTimeout(timer);
        resolve("cleanup-failed");
      });
      killer.once("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? "owned-tree-terminated" : "cleanup-failed");
      });
    });
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") return "cleanup-failed";
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") return "cleanup-failed";
  }
  return "owned-group-terminated";
}

export async function run(
  executable,
  args,
  { cwd, env, logs, name, capture = false, budget },
) {
  budget?.assertRemaining();
  const stdout = createWriteStream(path.join(logs, `${name}.stdout.log`), {
    flags: "wx",
  });
  const stderr = createWriteStream(path.join(logs, `${name}.stderr.log`), {
    flags: "wx",
  });
  let text = "";
  const child = spawn(executable, args, {
    cwd,
    env,
    windowsHide: true,
    shell: false,
    detached: Boolean(budget) && process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    if (capture) {
      text += chunk;
      if (text.length > 1024 * 1024) child.kill();
    }
  });
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  // Avoid flooding CI with compiler progress; full streams remain artifacts.
  process.stderr.write(`[cef-runtime-ci] ${name}; logs: ${logs}\n`);
  let deadlineTimer;
  let timedOut = false;
  try {
    await new Promise((resolve, reject) => {
      child.once("error", (error) => {
        if (!timedOut) reject(error);
      });
      child.once("close", (code) => {
        if (timedOut) return;
        code === 0
          ? resolve()
          : reject(
              new Error(`${name} failed (${code}); inspect retained logs`),
            );
      });
      if (budget)
        deadlineTimer = setTimeout(() => {
          timedOut = true;
          void stopOwnedBuildChild(child, env)
            .then(async (cleanup) => {
              try {
                await writeFile(
                  path.join(logs, `${name}.deadline.json`),
                  stableJson({
                    kind: "hosted-build-deadline",
                    stage: name,
                    budgetExpired: true,
                    cleanup,
                    productionReady: false,
                  }),
                );
              } finally {
                child.stdout.unpipe(stdout);
                child.stderr.unpipe(stderr);
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
              }
              reject(
                new Error(
                  "Hosted build budget exhausted; inspect command cleanup and retained diagnostics",
                ),
              );
            })
            .catch(reject);
        }, Math.ceil(budget.remaining()));
    });
  } finally {
    clearTimeout(deadlineTimer);
    stdout.end();
    stderr.end();
    await Promise.all([finished(stdout), finished(stderr)]);
  }
  budget?.assertRemaining();
  if (capture && text.length > 1024 * 1024)
    fail("Command output exceeded capture bound");
  return text.trim();
}
async function output(key, value) {
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

// CEF 682c378d's translator hashes the wall-clock year into its generated
// sources despite SOURCE_DATE_EPOCH. Reproduce the Mac checkpoint's release
// year only inside that generator. Leave get_date and the checkout untouched.
const macTranslator = `import hashlib,os,runpy,sys,types
sys.argv=sys.argv[1:]
script=os.path.abspath(sys.argv[0])
tools=os.path.dirname(script)
sys.path.insert(0,tools)
helper=os.path.join(tools,'date_util.py')
with open(helper,'rb') as stream:
 raw=stream.read(448)
if hashlib.sha256(raw).hexdigest()!='d825886264c03088c7790ccee5a71ceca1d742e350ec92980be96606060b6143':
 raise RuntimeError('Unexpected CEF date helper')
dates=types.ModuleType('date_util')
dates.__file__=helper
exec(compile(raw,helper,'exec'),dates.__dict__)
dates.get_year=lambda:'2026'
sys.modules['date_util']=dates
runpy.run_path(script,run_name='__main__')`;

// The pinned CEF hook invokes `gn` by name, whose depot_tools shell/batch
// launcher requires a separately bootstrapped Python. Keep using the reviewed
// interpreter, including for that one nested invocation; do not modify sources.
export function cefHookArguments(cef, depot, sourceMetadata = false) {
  if (!path.isAbsolute(cef) || !path.isAbsolute(depot))
    fail("CEF hook requires absolute pinned checkout paths");
  const translatorAction =
    sourceMetadata === "mac-arm" || sourceMetadata === "mac-intel"
      ? ` if command==[sys.executable,'tools/version_manager.py','-u','--fast-check']:
  if directory!=os.path.dirname(os.path.dirname(hook)):
   raise RuntimeError('Unexpected CEF translator directory')
  command=[sys.executable,'-B','-P','-c',${JSON.stringify(macTranslator)},*command[1:]]
`
      : "";
  return [
    "-B",
    "-c",
    `import os,runpy,sys
hook,gn=sys.argv[1:]
sys.path.insert(0,os.path.dirname(hook))
import gclient_util
original=gclient_util.RunAction
def reviewed_action(directory,command):
${translatorAction} if command and command[0]=='gn':
  if len(command)<3 or command[1]!='gen':
   raise RuntimeError('Unsupported CEF GN invocation')
  command=[sys.executable,'-B',gn,*command[1:]]
 return original(directory,command)
gclient_util.RunAction=reviewed_action
sys.argv=[hook]
runpy.run_path(hook,run_name='__main__')`,
    path.join(cef, "tools", "gclient_hook.py"),
    path.join(depot, "gn.py"),
  ];
}

export function boundedBuildCommands(recipe, jobs) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32)
    fail("Bounded buildJobs required");
  let count = 0;
  const commands = recipe.commands.map((step) => {
    if (path.basename(step.args[0]) !== "autoninja.py") return step;
    count++;
    // use_siso=true bypasses NINJA_CORE_ADDITION/LIMIT. Explicit -j is converted
    // by pinned autoninja to Siso's bounded local job flags, including offline.
    return {
      ...step,
      args: [step.args[0], "-j", String(jobs), ...step.args.slice(1)],
    };
  });
  if (count !== 1)
    fail("Reviewed recipe must contain exactly one autoninja build");
  return commands;
}

export async function flattenSdk(
  distribution,
  destination,
  sourceLock,
  inputsRoot,
) {
  if (await exists(destination)) fail("Flat SDK destination must be new");
  const source = await realpath(distribution);
  await mkdir(destination);
  const names = new Set();
  const copy = async (from, name) => {
    releaseRelativePath(name);
    if (names.has(name.toLowerCase()))
      fail(`SDK flattening collision: ${name}`);
    names.add(name.toLowerCase());
    if (!inside(source, await realpath(from)))
      fail("SDK source escapes distribution");
    await cp(from, path.join(destination, name), {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
  };
  for (const dir of ["Release", "Resources"]) {
    const location = path.join(source, dir);
    if (!(await exists(location))) {
      if (dir === "Release") fail("Missing Release SDK output");
      continue;
    }
    for (const name of (await readdir(location)).sort())
      await copy(path.join(location, name), name);
  }
  for (const name of [
    "include",
    "cmake",
    "libcef_dll",
    "CMakeLists.txt",
    "LICENSE.txt",
    "CREDITS.html",
  ])
    await copy(path.join(source, name), name);
  if (await exists(path.join(source, "README.txt")))
    await copy(path.join(source, "README.txt"), "README.txt");
  const header = await pinned(inputsRoot, sourceLock.bridge.header);
  const destinationHeader = path.join(
    destination,
    sourceLock.bridge.header.path,
  );
  if (await exists(destinationHeader)) {
    if (
      (await measure(destinationHeader)).sha256 !==
      sourceLock.bridge.header.sha256
    )
      fail("Distribution bridge header mismatch");
  } else await copyFile(header, destinationHeader, constants.COPYFILE_EXCL);
  await writeFile(
    path.join(destination, "archive.json"),
    stableJson({
      type: "minimal",
      kind: "sorng-cef-custom-sdk",
      sourceLockSha256: identitySha256(sourceLock),
    }),
    { flag: "wx" },
  );
  return destination;
}

// Stable archive metadata: no build timestamps, host user IDs or private paths.
export const PACK_PYTHON = `import pathlib, sys, tarfile
source, output = map(pathlib.Path, sys.argv[1:])
def normalize(member):
    member.uid = member.gid = 0
    member.uname = member.gname = ""
    member.mtime = 0
    member.pax_headers = {}
    return member
with tarfile.open(output, "x:bz2", format=tarfile.PAX_FORMAT, dereference=False) as archive:
    archive.add(source, arcname=source.name, recursive=False, filter=normalize)
    for entry in sorted(source.rglob("*")):
        if entry.is_symlink() or entry.is_file():
            archive.add(entry, arcname=source.name + "/" + entry.relative_to(source).as_posix(), recursive=False, filter=normalize)
`;

function repositoryName(repository) {
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repository)
  )
    fail("Explicit OWNER/REPO required");
  return repository;
}
export async function descriptorFor({
  bundle,
  sourceLock,
  target,
  repository,
  archiveRoot,
}) {
  const identity = releaseIdentity(sourceLock, target);
  const base = `https://github.com/${repositoryName(repository)}/releases/download/${identity.tag}`;
  const names = {
    sourceLock: "source-lock.json",
    manifest: "manifest.json",
    receipt: "receipt.json",
    archive: identity.archive,
  };
  const descriptor = {
    schemaVersion: 1,
    kind: "sorng-cef-runtime-release",
    target,
  };
  for (const field of FIELDS)
    descriptor[field] = {
      url: `${base}/${names[field]}`,
      path: names[field],
      ...(await measure(
        path.join(bundle, names[field]),
        field === "archive" ? MAX_RELEASE_ASSET : RELEASE_LIMITS.metadata,
      )),
    };
  descriptor.sdk = { archiveRoot };
  validateRuntimeReleaseDescriptor(descriptor, {
    descriptorUrl: `${base}/runtime.json`,
    target,
  });
  bindRuntimeRelease(
    descriptor,
    await json(path.join(bundle, "manifest.json")),
    sourceLock,
  );
  return descriptor;
}

export function engineeringBuildProfile(
  { inputs, target, runnerMode, sourceLockIdentity },
  platform = process.platform,
  architecture = process.arch,
) {
  if (runnerMode !== "hosted")
    fail("Engineering checkpoint requires its reviewed native hosted target");
  const profile = checkpointHost(target, platform, architecture);
  if (inputs !== profile.inputs || sourceLockIdentity !== profile.source)
    fail(
      "Engineering checkpoint requires its exact reviewed inputs and source identity",
    );
  return profile;
}

// BEGIN inactive Linux fixed GN supervision
function linuxGnRemaining(capture) {
  const remaining = Math.min(
    capture.remaining(),
    hostRemaining(capture.hostClock),
  );
  if (!Number.isFinite(remaining) || remaining <= 0)
    fail("LINUX_SOURCE_OWNER_DEADLINE");
  return remaining;
}
function linuxGnDirectoryIdentity(info) {
  if (!info.isDirectory() || info.isSymbolicLink())
    fail("LINUX_GN_LOG_DIRECTORY");
  return [info.dev, info.ino, info.mode, info.uid].map(String).join(":");
}
async function superviseLinuxSourceGn(capture, role, state) {
  const check = () =>
    state
      ? retainedLinuxSourceOwner(state.context, state, state.epoch)
      : linuxGnRemaining(capture);
  if (role !== "initial" && role !== "revalidation") fail("LINUX_GN_ROLE");
  for (const key of Object.keys(capture.env))
    if (/^(GH_|GITHUB_|ACTIONS_)/i.test(key)) fail("LINUX_GN_CREDENTIAL");
  if (check() <= 30000) fail("LINUX_GN_CLEANUP_RESERVE");
  const parent = path.resolve(capture.logs);
  if ((await realpath(parent)) !== parent) fail("LINUX_GN_LOG_DIRECTORY");
  const parentInfo = await lstat(parent, { bigint: true });
  const parentIdentity = linuxGnDirectoryIdentity(parentInfo);
  if (parentInfo.uid !== BigInt(process.getuid())) fail("LINUX_GN_LOG_OWNER");
  const directory = path.join(parent, `source-gn-${role}`);
  await mkdir(directory, { mode: 0o700 }); // Exclusive: a prior attempt is denial.
  const info = await lstat(directory, { bigint: true });
  const identity = linuxGnDirectoryIdentity(info);
  if (info.uid !== parentInfo.uid || (info.mode & 0o777n) !== 0o700n)
    fail("LINUX_GN_LOG_OWNER");
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
  const checkLogs = async () => {
    if (
      (await realpath(parent)) !== parent ||
      linuxGnDirectoryIdentity(await lstat(parent, { bigint: true })) !==
        parentIdentity ||
      (await realpath(directory)) !== directory ||
      linuxGnDirectoryIdentity(await lstat(directory, { bigint: true })) !==
        identity ||
      linuxGnDirectoryIdentity(await handle.stat({ bigint: true })) !== identity
    )
      fail("LINUX_GN_LOG_DIRECTORY");
  };
  let failed = false,
    primary;
  try {
    await checkLogs();
    const milliseconds = Math.floor(check()) - 30000;
    if (milliseconds <= 0) fail("LINUX_GN_CLEANUP_RESERVE");
    const result = await compileSlice(capture.python, capture.args, {
      cwd: capture.cwd,
      env: capture.env,
      logs: directory,
      milliseconds,
      outputLedger: { bytes: 0, cap: 64 * 1024 ** 2 },
      ...(state ? { stopSignal: state.controller.signal } : {}),
    });
    check();
    if (
      result.outcome !== "compiler-complete" ||
      result.exitCode !== 0 ||
      result.quiescent !== true ||
      result.quiescence !== "observed-lineage-and-root-group"
    )
      fail("LINUX_GN_COHORT_UNCONFIRMED");
    await checkLogs();
    check();
    // Do not expose compileSlice's live result capability to callbacks/readers.
  } catch (error) {
    failed = true;
    primary = error;
  } finally {
    let closeTimer;
    try {
      // One creation-owned close attempt, bounded by the unchanged work lease.
      // A late close has a rejection owner but cannot qualify a source receipt.
      const closing = handle.close();
      void closing.catch(() => {});
      const remaining = Math.min(30000, linuxGnRemaining(capture));
      await Promise.race([
        closing,
        new Promise((resolve, reject) => {
          closeTimer = setTimeout(
            () => reject(new Error("LINUX_GN_LOG_CLOSE_DEADLINE")),
            Math.max(1, Math.floor(remaining)),
          );
        }),
      ]);
    } catch (error) {
      if (!failed) {
        failed = true;
        primary = error;
      }
    } finally {
      clearTimeout(closeTimer);
    }
  }
  if (failed) throw primary;
  check();
}
// END inactive Linux fixed GN supervision

// BEGIN inactive Linux genuine source owner
// Only the actual build callsite below registers contexts. These registries
// have no public writer and never populate migration readiness.
const linuxSourceOwners = new WeakMap();
const linuxSourceReceipts = new WeakMap();
function sourceOwnerFailure(state, error) {
  if (!state.failed) {
    state.failed = true;
    state.error = error;
  }
  return state.error;
}
function retainedLinuxSourceOwner(context, state, epoch) {
  if (
    !state ||
    !state.active ||
    linuxSourceOwners.get(context) !== state ||
    state.epoch !== epoch
  )
    fail("LINUX_SOURCE_OWNER_RETIRED");
  if (state.failed) throw state.error;
  const remaining = Math.min(
    state.capture.remaining(),
    hostRemaining(state.capture.hostClock),
  );
  if (!Number.isFinite(remaining) || remaining <= 0)
    fail("LINUX_SOURCE_OWNER_DEADLINE");
  return remaining;
}
async function withLinuxSourceOwner(context, capture, callback) {
  if (linuxSourceOwners.has(context)) fail("LINUX_SOURCE_OWNER_DUPLICATE");
  const state = {
    capture,
    active: true,
    epoch: 0,
    used: false,
    failed: false,
    error: undefined,
    pending: null,
    done: false,
    receipt: null,
    context,
    controller: new AbortController(),
  };
  linuxSourceOwners.set(context, state);
  let result;
  try {
    result = await callback(context);
    if (state.used) retainedLinuxSourceOwner(context, state, 0);
  } catch (error) {
    sourceOwnerFailure(state, error);
  } finally {
    // Revoke before any awaited join. An escaped operation cannot mint a late
    // receipt, nor may a new compiler stage start before its existing run joins.
    state.active = false;
    state.epoch++;
    if (linuxSourceOwners.get(context) === state)
      linuxSourceOwners.delete(context);
    if (state.pending && !state.done)
      sourceOwnerFailure(state, new Error("LINUX_SOURCE_OWNER_ESCAPED"));
    state.controller.abort(state.error);
    if (state.pending) {
      try {
        await state.pending;
      } catch (error) {
        sourceOwnerFailure(state, error);
      }
    }
  }
  if (state.failed) throw state.error;
  return result;
}

export function revalidateLinuxSourceOwner(context) {
  const state = linuxSourceOwners.get(context);
  if (!state || !state.active) fail("LINUX_SOURCE_OWNER_REQUIRED");
  if (state.failed) throw state.error;
  if (state.used) fail("LINUX_SOURCE_OWNER_ALREADY_USED");
  state.used = true;
  const epoch = state.epoch;
  const pending = (async () => {
    try {
      retainedLinuxSourceOwner(context, state, epoch);
      const fixed = state.capture;
      await superviseLinuxSourceGn(fixed, "revalidation", state);
      // No await between the last ownership/lease check and private branding.
      retainedLinuxSourceOwner(context, state, epoch);
      const receipt = Object.freeze({
        kind: "provisional-linux-source-owner-revalidation",
      });
      linuxSourceReceipts.set(receipt, {
        state,
        epoch,
        snapshot: Object.freeze({
          ...fixed.binding,
          commandCompleted: true,
          cohortQuietProven: true,
          quiescence: "observed-lineage-and-root-group",
          sourceInputsRevalidated: false,
          productionReadinessIssued: false,
          sourceMigrationAdmitted: false,
          nativeAcceptance: false,
          runtimeReady: false,
        }),
      });
      state.receipt = receipt;
      return receipt;
    } catch (error) {
      throw sourceOwnerFailure(state, error);
    } finally {
      state.done = true;
    }
  })();
  state.pending = pending;
  // The owner also joins escaped calls; observing their rejection here avoids
  // an ignored caller promise becoming an unhandled rejection during cleanup.
  void pending.catch(() => {});
  return pending;
}

// BEGIN inactive Linux source live assertion
export function assertLiveLinuxSourceContext(context) {
  const state = linuxSourceOwners.get(context);
  if (!state) fail("LINUX_SOURCE_OWNER_REQUIRED");
  const remainingMilliseconds = retainedLinuxSourceOwner(
    context,
    state,
    state.epoch,
  );
  return Object.freeze({
    ...state.capture.binding,
    logs: state.capture.logs,
    initialCohortQuietProven: true,
    revalidationUsed: state.used,
    remainingMilliseconds,
  });
}
// END inactive Linux source live assertion

export function assertLinuxSourceOwnerReceipt(context, receipt) {
  const record = linuxSourceReceipts.get(receipt);
  const state = linuxSourceOwners.get(context);
  if (!record || record.state !== state || state?.receipt !== receipt)
    fail("LINUX_SOURCE_OWNER_RECEIPT");
  retainedLinuxSourceOwner(context, state, record.epoch);
  return Object.freeze({ ...record.snapshot });
}
// END inactive Linux genuine source owner

export async function build(
  {
    inputs,
    target,
    repository,
    execute,
    checkout = ROOT,
    runnerMode = "dedicated",
    engineering,
  },
  env = process.env,
) {
  if (!execute) fail("build requires --execute");
  // BEGIN fixed Linux engineering source budget
  let budget =
    runnerMode === "hosted"
      ? createHostedBuildBudget(
          engineering
            ? (target === "x86_64-apple-darwin" ||
              target === "aarch64-apple-darwin"
                ? 210
                : 120) * 60_000
            : undefined,
        )
      : undefined;
  // END fixed Linux engineering source budget
  if (engineering) {
    if (runnerMode !== "hosted")
      fail("Engineering checkpoint requires its reviewed native hosted target");
    checkpointHost(target, process.platform, process.arch);
  }
  repositoryName(repository);
  const { sourceLock, inputsRoot } = await plan({
    inputs,
    target,
    checkout,
    runnerMode,
  });
  const identity = releaseIdentity(sourceLock, target);
  if (engineering)
    engineeringBuildProfile({
      inputs,
      target,
      runnerMode,
      sourceLockIdentity: identity.sourceLockSha256,
    });
  const expectedPlatform = target.includes("windows")
    ? "win32"
    : target.includes("linux")
      ? "linux"
      : "darwin";
  const expectedArch = target.startsWith("aarch64") ? "arm64" : "x64";
  if (
    runnerMode === "dedicated" &&
    (process.platform !== expectedPlatform || process.arch !== expectedArch)
  )
    fail("Target requires a native matching OS/architecture runner");
  if (!env.SORNG_CEF_TOOLS_ROOT)
    fail("Provision SORNG_CEF_TOOLS_ROOT before source acquisition");
  const toolsRoot = await realpath(env.SORNG_CEF_TOOLS_ROOT);
  const buildPin = sourceLock.builds.find((item) => item.target === target);
  const toolchain = toolchainShape(
    await json(await pinned(inputsRoot, buildPin.toolchainLock)),
    target,
  );
  let buildHost = null,
    admission = null,
    runner,
    python,
    gitExecutable,
    work,
    logs,
    bundle,
    earlyFailed = false;
  const early = (stage, operation) =>
    admission ? admission.run(stage, operation) : operation();
  try {
    if (runnerMode === "hosted") {
      const mapPin = toolchain.files.find(
        (entry) => entry.path === mapName(target),
      );
      const reviewedMap = await pinned(inputsRoot, mapPin);
      const map = await json(reviewedMap);
      const preparationLogs = await mkdtemp(
        path.join(env.RUNNER_TEMP, "cef-hosted-prepare-"),
      );
      await output("logs", preparationLogs);
      await writeFile(
        path.join(preparationLogs, "hosted-identity.json"),
        stableJson({
          target,
          observed: {
            platform: process.platform,
            architecture: process.arch,
            imageOS: String(env.ImageOS ?? "").slice(0, 128),
            imageVersion: String(env.ImageVersion ?? "").slice(0, 128),
          },
          reviewed: map.hosted,
          sourceLockIdentity: identity.sourceLockSha256,
          admissionGranted: false,
        }),
        { flag: "wx" },
      );
      admission = await hostedAdmissionRecorder(preparationLogs);
      buildHost = await early("identity", () =>
        assertHostedBuildIdentity(
          map,
          target,
          env,
          process.platform,
          process.arch,
          engineering?.acceptedImageVersions ?? [],
        ),
      );
      await early("capacity", async () => {
        const disk = await statfs(env.RUNNER_TEMP);
        await admission.capacity(
          {
            availableGiB: (disk.bavail * disk.bsize) / 1024 ** 3,
            memoryGiB: os.totalmem() / 1024 ** 3,
            cpus: os.availableParallelism(),
          },
          map,
        );
      });
    }
    runner = await early("runner-map", async () => {
      const value = validateRunnerMap(
        await json(
          await pinned(
            runnerMode === "hosted" ? inputsRoot : toolsRoot,
            toolchain.files.find((item) => item.path === mapName(target)),
          ),
        ),
        target,
      );
      if (runnerMode === "dedicated" && value.schemaVersion !== 1)
        fail(
          "Hosted image maps cannot silently select the dedicated producer path",
        );
      return value;
    });
    python = path.join(toolsRoot, runner.python);
    await early("tool-pins", async () => {
      await verifyToolchainFiles({
        sourceLock,
        target,
        inputsRoot,
        toolsRoot,
        python,
        runnerMapFromInputs: runnerMode === "hosted",
      });
      gitExecutable = runner.git
        ? await verifyWindowsGitProgram({
            runner,
            target,
            toolchain,
            toolsRoot,
          })
        : undefined;
      if (
        runnerMode === "hosted" &&
        expectedPlatform === "win32" &&
        !gitExecutable
      )
        fail(
          "Hosted Windows acquisition requires a reviewed explicit native Git file pin",
        );
    });
    await early("runner-path", async () => {
      for (const entry of runner.path)
        if (!inside(toolsRoot, await realpath(path.join(toolsRoot, entry))))
          fail("Runner PATH escapes tools root");
    });
    work = await early("workspace", () =>
      engineering
        ? realpath(engineering.workspace)
        : sourceWorkspace(env.RUNNER_TEMP, checkout),
    );
    await early("isolation", async () => {
      if (engineering) {
        const temp = await realpath(env.RUNNER_TEMP);
        if (!inside(temp, work) || inside(checkout, work))
          fail("Checkpoint workspace isolation");
        await verifySourceBuildIsolation(work);
      }
    });
    logs = path.join(work, "logs");
    bundle = path.join(work, "bundle");
    await early("workdir", async () => {
      await mkdir(logs);
      await mkdir(bundle);
      await output("logs", logs);
      await output("bundle", bundle);
    });
  } catch (error) {
    earlyFailed = true;
    throw error;
  } finally {
    try {
      await admission?.close();
    } catch (error) {
      if (!earlyFailed) throw error;
    }
  }
  const source = path.join(work, "source");
  const chromium = path.join(source, "src"),
    cef = path.join(chromium, "cef"),
    depot = path.join(source, "depot_tools");
  const childEnv = await observePreparationPhase(logs, "environment", () =>
    buildEnvironment(
      runner,
      { toolsRoot, source, depot, python },
      env,
      engineering?.sourceMetadata === "mac-intel"
        ? "mac-intel"
        : engineering?.sourceMetadata === "mac-arm"
          ? "mac-arm"
          : engineering?.sourceMetadata === true,
    ),
  );
  // Non-secret job ownership marker permits the Actions runner's final cleanup
  // if stopping the exact owned child tree itself fails.
  if (budget && env.RUNNER_TRACKING_ID)
    childEnv.RUNNER_TRACKING_ID = env.RUNNER_TRACKING_ID;
  const checkBudget = async (stage) => {
    if (budget && budget.remaining() <= 0) {
      await writeFile(
        path.join(logs, "hosted-budget-exhausted.json"),
        stableJson({
          kind: "hosted-build-budget",
          stage,
          exhausted: true,
          productionReady: false,
        }),
      );
      budget.assertRemaining();
    }
  };
  const call = async (exe, args, name, cwd = checkout, capture = false) => {
    await checkBudget(name);
    try {
      return await run(exe, args, {
        cwd,
        env: childEnv,
        logs,
        name,
        capture,
        budget,
      });
    } catch (error) {
      await checkBudget(name);
      throw error;
    }
  };
  // Supplemental Apple components are observed AFTER the selected tool-map pins;
  // they are not retroactively claimed to be part of that static inventory.
  const metal = await observePreparationPhase(logs, "metal", () =>
    prepareMacMetalToolchain({
      platform: expectedPlatform,
      selected: {
        DEVELOPER_DIR: childEnv.DEVELOPER_DIR,
        SDKROOT: childEnv.SDKROOT,
      },
      env,
      allowDownload: runnerMode === "hosted",
      remainingMilliseconds: () =>
        budget?.remaining() ??
        HOSTED_RECIPE.provisioning.macMetalToolchain.maximumMilliseconds,
    }),
  );
  if (metal)
    await writeFile(
      path.join(logs, "mac-metal-toolchain.json"),
      stableJson({
        observation: metal,
        fingerprint: macMetalFingerprint(metal),
      }),
      { flag: "wx" },
    );
  const macExternalInputs = engineering?.beforeAcquire
    ? await observePreparationPhase(logs, "external-inputs", () =>
        engineering.beforeAcquire({
          metal,
          env: childEnv,
          logs,
          runner,
          work,
        }),
      )
    : undefined;
  const patched = path.join(checkout, "scripts/cef-patched-runtime.mjs");
  const facts = JSON.parse(
    await call(
      python,
      [
        "-I",
        "-c",
        "import json,sys; print(json.dumps(list(sys.version_info[:2])))",
      ],
      "python",
      checkout,
      true,
    ),
  );
  if (facts[0] !== 3 || facts[1] < 12) fail("Provision pinned Python >= 3.12");
  if (process.platform === "win32")
    await call(
      process.execPath,
      [patched, "doctor", "--python", python],
      "doctor",
    );
  try {
    await call(
      process.execPath,
      [
        patched,
        "acquire",
        "--root",
        source,
        "--target",
        target,
        "--execute",
        ...(gitExecutable ? ["--git", gitExecutable] : []),
      ],
      "acquire",
    );
  } finally {
    if (await exists(path.join(source, "acquisition-logs")))
      await cp(
        path.join(source, "acquisition-logs"),
        path.join(logs, "acquisition"),
        { recursive: true, errorOnExist: true, force: false },
      );
  }
  if (gitExecutable)
    await prepareWindowsGitLauncher({ depot, gitExecutable, logs });
  await call(
    python,
    [
      path.join(depot, "gclient.py"),
      "sync",
      "--jobs",
      String(runner.syncJobs),
      "--nohooks",
      "--no-history",
      "--revision",
      `src@${sourceLock.upstream.chromium.commit}`,
    ],
    "sync",
    source,
  );
  await call(
    python,
    [
      path.join(depot, "gclient.py"),
      "runhooks",
      "--jobs",
      String(runner.syncJobs),
    ],
    "dependency-hooks",
    source,
  );
  // Fixed bookkeeping preparation precedes CEF/GN and every source snapshot.
  // It never runs inside source verification or grants old checkpoint reuse.
  if (
    engineering?.sourceMetadata === "mac-intel" ||
    engineering?.sourceMetadata === "mac-arm"
  ) {
    if (
      !budget ||
      (engineering.sourceMetadata === "mac-intel"
        ? target !== "x86_64-apple-darwin"
        : target !== "aarch64-apple-darwin")
    )
      fail("Mac bookkeeping preparation requires its exact hosted target");
    budget.assertRemaining();
    const deadline =
      Date.now() + Math.min(5000, Math.floor(budget.remaining()));
    await observePreparationPhase(logs, "mac-gcs-preparation", () =>
      call(
        python,
        [
          "-I",
          "-B",
          path.join(checkout, "scripts/lib/cef-mac-gcs-normalize.py"),
          target,
          source,
          String(deadline),
        ],
        "mac-gcs-preparation",
        source,
      ),
    );
  }
  const recipe = await customRuntimeBuildRecipe({
    sourceLock,
    target,
    inputsRoot,
    checkouts: { cef, chromium, depotTools: depot },
  });
  await verifySourceBuildIsolation(chromium);
  await verifySourceCheckoutVersion(
    python,
    chromium,
    sourceLock.upstream.cef.version,
  );
  // The shared apply command verifies clean pinned repositories, every input,
  // and git apply --check before making any source change.
  await call(
    process.execPath,
    [
      patched,
      "apply",
      "--lock",
      path.join(inputsRoot, "source-lock.json"),
      "--inputs",
      inputsRoot,
      "--cef",
      cef,
      "--chromium",
      chromium,
      "--depot-tools",
      depot,
      ...(gitExecutable ? ["--git", gitExecutable] : []),
    ],
    "apply",
  );
  const commands = boundedBuildCommands(recipe, runner.buildJobs);
  await writeFile(
    path.join(logs, "build-recipe.json"),
    stableJson({ ...recipe, commands }),
    { flag: "wx" },
  );
  Object.assign(childEnv, recipe.environment);
  // BEGIN retained original preparation budget diagnostic
  const sourceBudget = budget;
  // END retained original preparation budget diagnostic
  const engineeringContext = {
    // BEGIN retained original preparation budget diagnostic
    sourceRemainingMilliseconds: () => sourceBudget?.remaining(),
    // END retained original preparation budget diagnostic
    sourceLockIdentity: identity.sourceLockSha256,
    metal,
    ...(macExternalInputs === undefined ? {} : { macExternalInputs }),
    ...(engineering?.beforeAcquire
      ? {
          reobserveMacExternalInputs: () =>
            engineering.beforeAcquire({
              metal,
              env: childEnv,
              logs,
              runner,
              work,
            }),
        }
      : {}),
    revalidateGn: () =>
      call(
        python,
        cefHookArguments(cef, depot, engineering?.sourceMetadata),
        "checkpoint-gn-revalidation",
        commands[0].cwd,
      ),
    env: childEnv,
    work,
    chromium,
    cef,
    depot,
    toolsRoot,
    runner,
    recipe,
    sourceLock,
    logs,
  };
  for (const [index, step] of commands.entries()) {
    if (metal) {
      const currentMetal = await revalidateMacMetalToolchain({
        platform: expectedPlatform,
        selected: {
          DEVELOPER_DIR: childEnv.DEVELOPER_DIR,
          SDKROOT: childEnv.SDKROOT,
        },
        env,
        allowDownload: false,
        remainingMilliseconds: () =>
          budget?.remaining() ??
          HOSTED_RECIPE.provisioning.macMetalToolchain.maximumMilliseconds,
      });
      if (
        JSON.stringify(macMetalFingerprint(currentMetal)) !==
        JSON.stringify(macMetalFingerprint(metal))
      )
        fail("MAC_METAL_PRODUCER_DRIFT");
    }
    if (step.executable !== "python3")
      fail("Unexpected reviewed recipe executable");
    if (
      index === 0 &&
      (step.args.length !== 1 || step.args[0] !== "cef/tools/gclient_hook.py")
    )
      fail("Unexpected reviewed CEF hook command");
    if (engineering && index === 1) {
      const decision = await engineering.compile({
        ...engineeringContext,
        executable: python,
        args: step.args,
        cwd: step.cwd,
        env: childEnv,
      });
      if (!engineeringSdkContinuation(engineering, decision)) return decision;

      engineeringContext.completedCompile = decision.compile;
      budget = createHostedBuildBudget(engineering.packagingMilliseconds());
      continue;
    }
    // BEGIN inactive Linux supervised GN dispatch
    if (!(engineering && index === 0 && target === "aarch64-unknown-linux-gnu"))
      await call(
        python,
        index === 0
          ? cefHookArguments(cef, depot, engineering?.sourceMetadata)
          : step.args,
        `build-${index}`,
        step.cwd,
      );
    // END inactive Linux supervised GN dispatch
    // BEGIN inactive Linux genuine source owner callsite
    if (engineering && index === 0) {
      if (target === "aarch64-unknown-linux-gnu") {
        const originalBudget = budget;
        const capture = Object.freeze({
          python,
          args: Object.freeze([...cefHookArguments(cef, depot)]),
          cwd: step.cwd,
          env: Object.freeze({ ...childEnv, TZ: "UTC" }),
          logs,
          remaining: () => originalBudget.remaining(),
          hostClock: Object.freeze({
            CEF_ENGINEERING_JOB_STARTED_MS: env.CEF_ENGINEERING_JOB_STARTED_MS,
          }),
          binding: Object.freeze({
            target,
            sourceLockIdentity: identity.sourceLockSha256,
            canonicalRoot: work,
            toolsRoot,
            python,
            cef,
            depot,
            cwd: step.cwd,
          }),
        });
        await superviseLinuxSourceGn(capture, "initial");
        await withLinuxSourceOwner(engineeringContext, capture, () =>
          engineering.afterGn(engineeringContext),
        );
      } else await engineering.afterGn(engineeringContext);
    }
    // END inactive Linux genuine source owner callsite
  }
  const distributions = (
    await readdir(path.join(cef, "binary_distrib"), { withFileTypes: true })
  ).filter(
    (entry) =>
      entry.isDirectory() && /^cef_binary_.+_minimal$/.test(entry.name),
  );
  if (distributions.length !== 1)
    fail("Expected exactly one new minimal CEF SDK distribution");
  const archiveRoot = distributions[0].name;
  const sdk = await flattenSdk(
    path.join(cef, "binary_distrib", archiveRoot),
    path.join(work, archiveRoot),
    sourceLock,
    inputsRoot,
  );
  await writeFile(
    path.join(bundle, "source-lock.json"),
    stableJson(sourceLock),
    { flag: "wx" },
  );
  await call(
    python,
    ["-I", "-c", PACK_PYTHON, sdk, path.join(bundle, identity.archive)],
    "package",
  );
  await measure(path.join(bundle, identity.archive)); // Fail oversized output before any upload.
  await inventoryCustomArtifact({
    lock: path.join(bundle, "source-lock.json"),
    target,
    sdk,
    "artifact-root": bundle,
    archive: identity.archive,
    manifest: "manifest.json",
    receipt: "receipt.json",
  });
  await call(
    python,
    [
      "-I",
      path.join(checkout, "scripts/lib/extract-custom-runtime.py"),
      path.join(bundle, identity.archive),
      path.join(work, "roundtrip"),
      path.join(bundle, "manifest.json"),
      target,
      archiveRoot,
      String(RELEASE_LIMITS.expanded),
      String(RELEASE_LIMITS.members),
    ],
    "roundtrip",
  );
  await preflightCustomRuntime({
    sourceLock,
    manifest: await json(path.join(bundle, "manifest.json")),
    target,
    artifactRoot: bundle,
    sdkRoot: path.join(work, "roundtrip", archiveRoot),
  });
  await checkBudget("package-verification");
  const descriptor = await descriptorFor({
    bundle,
    sourceLock,
    target,
    repository,
    archiveRoot,
  });
  await writeFile(path.join(bundle, "runtime.json"), stableJson(descriptor), {
    flag: "wx",
  });
  await checkBudget("package-complete");
  const result = {
    target,
    key: identity.key,
    bundle,
    logs,
    descriptorSha256: (await measure(path.join(bundle, "runtime.json"))).sha256,
    archiveSdkRelationship: "extracted-and-inventory-verified",
    nativeAcceptance: "not-tested",
    ...(buildHost ? { buildHost, targetArchitectureVerified: true } : {}),
    ...(metal
      ? {
          supplementalMetal: macMetalFingerprint(metal),
          supplementalMetalPrePinned: false,
        }
      : {}),
    productionReady: false,
  };
  await writeFile(path.join(logs, "result.json"), stableJson(result), {
    flag: "wx",
  });
  if (engineeringContext.completedCompile)
    result.sdkCompletion = {
      compile: engineeringContext.completedCompile,
      identity: engineeringContext.checkpoint.identity,
      distributionExitCode: 0,
    };
  return result;
}

export function engineeringSdkContinuation(engineering, decision) {
  if (decision?.kind !== "continue-sdk") return false;
  if (
    engineering.completeSdk !== true ||
    decision.compile?.outcome !== "compiler-complete" ||
    decision.compile?.exitCode !== 0 ||
    decision.compile?.quiescent !== true
  )
    fail("Only genuine clean compiler completion may continue SDK packaging");
  return true;
}

export async function verifyBundle(bundle, repository) {
  const descriptorFile = path.join(bundle, "runtime.json");
  const descriptorPin = await measure(
    descriptorFile,
    RELEASE_LIMITS.descriptor,
  );
  const descriptor = validateRuntimeReleaseDescriptor(
    await json(descriptorFile),
  );
  for (const field of FIELDS) await pinned(bundle, descriptor[field]);
  const sourceLock = validateSourceLock(
    await json(path.join(bundle, descriptor.sourceLock.path)),
  );
  const identity = releaseIdentity(sourceLock, descriptor.target);
  const base = `https://github.com/${repositoryName(repository)}/releases/download/${identity.tag}`;
  validateRuntimeReleaseDescriptor(descriptor, {
    descriptorUrl: `${base}/runtime.json`,
  });
  const manifest = await json(path.join(bundle, descriptor.manifest.path));
  const artifact = bindRuntimeRelease(descriptor, manifest, sourceLock);
  const receipt = await json(path.join(bundle, descriptor.receipt.path));
  const expected = {
    schemaVersion: 1,
    kind: "sorng-cef-custom-build-receipt",
    target: descriptor.target,
    sourceLockSha256: identity.sourceLockSha256,
    archiveSha256: descriptor.archive.sha256,
    sdkInventorySha256: identitySha256(artifact.sdkFiles),
    buildInputsSha256: identitySha256(
      sourceLock.builds.find((item) => item.target === descriptor.target),
    ),
  };
  if (stableJson(receipt) !== stableJson(expected))
    fail("Build receipt does not bind complete release inventory/inputs");
  const assets = [
    ...FIELDS.map((field) => ({
      ...descriptor[field],
      file: path.join(bundle, descriptor[field].path),
      name: path.basename(descriptor[field].path),
    })),
    { ...descriptorPin, file: descriptorFile, name: "runtime.json" },
  ];
  if (assets.some((item) => item.size > MAX_RELEASE_ASSET))
    fail("Release asset exceeds GitHub 2 GiB bound");
  return {
    descriptor,
    identity,
    assets,
    descriptorUrl: `${base}/runtime.json`,
    descriptorSha256: descriptorPin.sha256,
  };
}

// An injected transport makes publication fully fixture-testable without any
// release writes. Production always uses the fixed github.com API origins below.
export function githubClient(repository, token, request = fetch) {
  repositoryName(repository);
  if (!token) fail("GH_TOKEN required for explicit release operation");
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    Accept: "application/vnd.github+json",
  };
  const api = async (method, route, body, allow404 = false) => {
    const response = await request(
      `https://api.github.com/repos/${repository}${route}`,
      {
        method,
        redirect: "error",
        headers: { ...headers, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(120_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (allow404 && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      fail(`GitHub ${method} failed: HTTP ${response.status}`);
    }
    return response.json();
  };
  return {
    get: (tag) =>
      api("GET", `/releases/tags/${encodeURIComponent(tag)}`, undefined, true),
    create: (value) => api("POST", "/releases", value),
    finalize: (id) =>
      api("PATCH", `/releases/${id}`, {
        draft: false,
        prerelease: true,
        make_latest: "false",
      }),
    async assets(id) {
      const result = [];
      for (let page = 1; page <= 10; page++) {
        const entries = await api(
          "GET",
          `/releases/${id}/assets?per_page=100&page=${page}`,
        );
        result.push(...entries);
        if (entries.length < 100) return result;
      }
      fail("Unexpected excessive release asset inventory");
    },
    async digest(asset) {
      const route = `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`;
      let response = await request(route, {
        headers: { ...headers, Accept: "application/octet-stream" },
        redirect: "manual",
        signal: AbortSignal.timeout(120_000),
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        const url = new URL(location);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          url.hash ||
          ![
            "release-assets.githubusercontent.com",
            "objects.githubusercontent.com",
          ].includes(url.hostname)
        )
          fail("Unsafe release download redirect");
        // Signed storage URL receives no repository token.
        response = await request(url.href, {
          redirect: "error",
          signal: AbortSignal.timeout(30 * 60_000),
        });
      }
      if (!response.ok) {
        await response.body?.cancel();
        fail(`Release byte comparison failed: HTTP ${response.status}`);
      }
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_RELEASE_ASSET || size > asset.size)
          fail("Remote asset exceeds declared size");
        digest.update(chunk);
      }
      return { size, sha256: digest.digest("hex") };
    },
    async upload(id, asset) {
      const body = createReadStream(asset.file);
      try {
        const response = await request(
          `https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${encodeURIComponent(asset.name)}`,
          {
            method: "POST",
            redirect: "error",
            headers: {
              ...headers,
              "Content-Type": "application/octet-stream",
              "Content-Length": String(asset.size),
            },
            body,
            duplex: "half",
            signal: AbortSignal.timeout(30 * 60_000),
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          fail(
            `New asset upload failed: HTTP ${response.status}; existing bytes preserved`,
          );
        }
        return response.json();
      } finally {
        body.destroy();
      }
    },
  };
}

export async function publish({ bundle, repository, execute, commit }, client) {
  if (!execute) fail("publish requires --execute");
  if (!/^[a-f0-9]{40}$/.test(commit ?? ""))
    fail("Explicit trusted workflow commit required");
  const checked = await verifyBundle(bundle, repository);
  const tag = checked.identity.tag;
  let release = await client.get(tag);
  if (release && (!release.prerelease || release.tag_name !== tag))
    fail("Existing release is not the expected engineering prerelease");
  if (!release)
    release = await client.create({
      tag_name: tag,
      target_commitish: commit,
      name: tag,
      draft: true,
      prerelease: true,
      body: "Engineering patched CEF SDK. Source/inventory hashes bind bytes, not publisher authenticity or native TLS/sandbox acceptance. No production admission grant. Review runtime.json SHA-256 independently before catalog use.",
      make_latest: "false",
    });
  const existing = await client.assets(release.id);
  const expectedNames = new Set(checked.assets.map((asset) => asset.name));
  if (
    existing.some((asset) => !expectedNames.has(asset.name)) ||
    new Set(existing.map((asset) => asset.name)).size !== existing.length
  )
    fail(
      "Unexpected/duplicate assets on immutable release; preserved for review",
    );
  const missing = [];
  // Compare ALL existing assets before writing even one new byte. Do not trust
  // filename, size, or a release-hosted digest as a substitute for actual bytes.
  for (const asset of checked.assets) {
    const previous = existing.find((item) => item.name === asset.name);
    if (!previous) {
      missing.push(asset);
      continue;
    }
    if (previous.state !== "uploaded" || previous.size !== asset.size)
      fail(`Existing immutable asset differs: ${asset.name}`);
    const actual = await client.digest(previous);
    if (actual.size !== asset.size || actual.sha256 !== asset.sha256)
      fail(`Existing immutable asset differs: ${asset.name}`);
  }
  if (!release.draft && missing.length)
    fail("Published immutable release is incomplete; will not mutate it");
  for (const asset of missing) {
    // runtime.json is last: no usable descriptor until every payload is present.
    await pinned(bundle, {
      path: path.relative(bundle, asset.file).replaceAll(path.sep, "/"),
      ...asset,
    });
    const uploaded = await client.upload(release.id, asset);
    const actual = await client.digest(uploaded);
    if (actual.size !== asset.size || actual.sha256 !== asset.sha256)
      fail(`Uploaded asset verification failed: ${asset.name}`);
  }
  if (release.draft) await client.finalize(release.id);
  return {
    descriptorUrl: checked.descriptorUrl,
    descriptorSha256: checked.descriptorSha256,
    uploaded: missing.length,
    reused: checked.assets.length - missing.length,
    prerelease: true,
    productionReady: false,
  };
}

export function parseArguments(argv) {
  const [command, ...args] = argv;
  if (!command || command === "--help") return { command: "help" };
  if (!["plan", "build", "publish"].includes(command))
    fail("Unknown producer command");
  const options = { command };
  for (let i = 0; i < args.length; i++) {
    const key = args[i].replace(/^--/, "");
    if (
      !args[i].startsWith("--") ||
      ![
        "inputs",
        "target",
        "repository",
        "bundle",
        "execute",
        "runner-mode",
      ].includes(key) ||
      Object.hasOwn(options, key === "runner-mode" ? "runnerMode" : key)
    )
      fail("Unknown/duplicate producer argument");
    if (key === "execute") options.execute = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith("--")) fail(`Missing ${key}`);
      options[key === "runner-mode" ? "runnerMode" : key] = value;
    }
  }
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArguments(argv);
  if (options.command === "help") return HELP;
  if (options.command === "plan") {
    const result = await plan(options);
    await output("matrix", JSON.stringify(result.matrix));
    return { matrix: result.matrix, productionReady: false };
  }
  // Defense in depth beyond workflow conditions. Local tests call pure helpers;
  // CLI source builds/publication are only explicit trusted default-branch jobs.
  if (options.command === "build" && options.runnerMode === "hosted") {
    if (
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      !/^refs\/heads\/.+/.test(env.GITHUB_REF ?? "") ||
      env.GITHUB_REPOSITORY !== options.repository ||
      env.GITHUB_ACTIONS !== "true" ||
      env.RUNNER_ENVIRONMENT !== "github-hosted" ||
      env.GITHUB_REPOSITORY_VISIBILITY !== "public"
    )
      fail("Explicit public hosted branch workflow_dispatch required");
  } else if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== `refs/heads/${env.CEF_DEFAULT_BRANCH}` ||
    !env.CEF_DEFAULT_BRANCH ||
    env.GITHUB_REPOSITORY !== options.repository
  )
    fail("Trusted default-branch workflow_dispatch required");
  if (options.command === "build") return build(options, env);
  if (env.CEF_PUBLISH_APPROVED !== "true")
    fail("Protected publish job approval required");
  return publish(
    { ...options, commit: env.GITHUB_SHA },
    githubClient(options.repository, env.GH_TOKEN),
  );
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main()
    .then((result) =>
      process.stdout.write(
        typeof result === "string" ? result : stableJson(result),
      ),
    )
    .catch((error) => {
      console.error(`[cef-runtime-ci] ${error.message}`);
      process.exitCode = 1;
    });
