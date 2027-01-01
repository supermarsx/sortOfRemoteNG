// Test-only rewind to the complete producer used by the Mac SDK builds.
// Neither runtime admission nor checkpoint restoration imports this helper.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";
const specs = {
  ...JSON.parse(
    readFileSync(
      new URL("../../fixtures/cef/mac_year_inverse.json", import.meta.url),
      "utf8",
    ),
  ),
  ".github/workflows/cef-engineering-checkpoint.yml": {
    current: "c8093d5d286de17c64451fa49181f445991ad214c255a32f44201e3b273fb4ac",
    previous:
      "86ecc72077e36e7d662550431cec570d430f9426234c29daaf09f25108ba6097",
    pairs: [
      [
        '        default: checkpoint\n      slice_minutes:\n        description: Explicit compile slice, or auto to fill the host bound (360 minutes on Mac, 300 on Linux) less the fixed post-compile reserve\n        type: choice\n        options: ["15", "30", "60", "120", "180", "auto"]\n',
        '        default: checkpoint\n      slice_minutes:\n        description: Explicit compile slice, or auto to fill the 300-minute host bound less the fixed post-compile reserve\n        type: choice\n        options: ["15", "30", "60", "120", "180", "auto"]\n',
      ],
      [
        "    if: github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.event.repository.visibility == 'public'\n    runs-on: ${{ inputs.target == 'aarch64-unknown-linux-gnu' && 'ubuntu-24.04' || 'macos-15-intel' }}\n    timeout-minutes: ${{ (inputs.target == 'x86_64-apple-darwin' || inputs.target == 'aarch64-apple-darwin') && 360 || 300 }}\n    concurrency:\n      group: cef-engineering-checkpoint-${{ github.ref }}-${{ inputs.target || 'x86_64-apple-darwin' }}-${{ inputs.target == 'aarch64-apple-darwin' && 'fd529869614b0c0e591f1d5ad10230e8deee860a231304a75448c10e6382251a' || inputs.target == 'aarch64-unknown-linux-gnu' && '5690461b26b848671a80fcbf68c6974e569f9789476baf106a181b10cd5eb20e' || '1bac1646e8e275a3175574a0672a7056531cc23aa7a8591f239dfd5b6680bb45' }}\n",
        "    if: github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.event.repository.visibility == 'public'\n    runs-on: ${{ inputs.target == 'aarch64-unknown-linux-gnu' && 'ubuntu-24.04' || 'macos-15-intel' }}\n    timeout-minutes: 300\n    concurrency:\n      group: cef-engineering-checkpoint-${{ github.ref }}-${{ inputs.target || 'x86_64-apple-darwin' }}-${{ inputs.target == 'aarch64-apple-darwin' && 'fd529869614b0c0e591f1d5ad10230e8deee860a231304a75448c10e6382251a' || inputs.target == 'aarch64-unknown-linux-gnu' && '5690461b26b848671a80fcbf68c6974e569f9789476baf106a181b10cd5eb20e' || '1bac1646e8e275a3175574a0672a7056531cc23aa7a8591f239dfd5b6680bb45' }}\n",
      ],
    ],
  },
  "scripts/lib/cef-checkpoint-archive.py": JSON.parse(
    readFileSync(
      new URL(
        "../../fixtures/cef/mac_output_budget_inverse.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
  "scripts/lib/cef-engineering-checkpoint.mjs": {
    current: "2dd1cb9823d365119491ef1b23f047d319682bb55b017d49051674cc762b8362",
    previous:
      "77923c6229c9501b14748fe02d09f258bec7a94b66af0b9324132cea8767668f",
    pairs: [
      [
        '    Number.isFinite(value.deadline) &&\n      value.deadline > performance.now() &&\n      value.deadline - performance.now() <=\n        (proofOnly ? LIMITS.hostMs : LIMITS.macHostMs),\n    "CENSUS_DEADLINE",\n  );\n',
        '    Number.isFinite(value.deadline) &&\n      value.deadline > performance.now() &&\n      value.deadline - performance.now() <= LIMITS.hostMs,\n    "CENSUS_DEADLINE",\n  );\n',
      ],
      [
        'const liveCompileSlices = new WeakMap();\nconst COMPILE_CLEANUP_MS = 30000;\nexport function macCensusCleanupMs(milliseconds) {\n  assert(\n    positive(milliseconds) && milliseconds <= LIMITS.maxCompileMs,\n    "CENSUS_REQUEST_BOUND",\n  );\n  // The native helper caps work plus cleanup at 180 minutes and 30 seconds.\n  // Leave the full original cleanup interval even for a maximum-length slice.\n  return Math.min(\n    90000,\n    LIMITS.maxCompileMs + COMPILE_CLEANUP_MS - milliseconds,\n  );\n}\nasync function compileWithin(operation, deadline) {\n  const remaining = Math.floor(deadline - performance.now());\n',
        "const liveCompileSlices = new WeakMap();\nconst COMPILE_CLEANUP_MS = 30000;\nasync function compileWithin(operation, deadline) {\n  const remaining = Math.floor(deadline - performance.now());\n",
      ],
      [
        "  const beginWallMs = Date.now(),\n    workDeadline = performance.now() + milliseconds;\n  // Keep the worker within its native maximum and the original factory\n  // deadline. Only a production Mac census may use the additional grace.\n  const cleanupMs =\n    censusBinding && !censusBinding.proofOnly\n      ? macCensusCleanupMs(milliseconds)\n      : COMPILE_CLEANUP_MS;\n  let firstError,\n    hasFailure = false,\n",
        "  const beginWallMs = Date.now(),\n    workDeadline = performance.now() + milliseconds;\n  let firstError,\n    hasFailure = false,\n",
      ],
      [
        '    if (censusBinding) {\n      assert(\n        workDeadline + cleanupMs <= censusBinding.deadline,\n        "CENSUS_DEADLINE",\n      );\n      censusSession = await openCensusSession(censusFactory, {\n        deadline: Math.min(censusBinding.deadline, workDeadline + cleanupMs),\n        workMilliseconds: milliseconds,\n        phase: "compile",\n',
        '    if (censusBinding) {\n      assert(\n        workDeadline + COMPILE_CLEANUP_MS <= censusBinding.deadline,\n        "CENSUS_DEADLINE",\n      );\n      censusSession = await openCensusSession(censusFactory, {\n        deadline: Math.min(\n          censusBinding.deadline,\n          workDeadline + COMPILE_CLEANUP_MS,\n        ),\n        workMilliseconds: milliseconds,\n        phase: "compile",\n',
      ],
      [
        "    snapshotPending = true;\n    const rows = await processSnapshot({\n      deadline: workDeadline + cleanupMs,\n      signal: observer.signal,\n      probeJoins,\n",
        "    snapshotPending = true;\n    const rows = await processSnapshot({\n      deadline: workDeadline + COMPILE_CLEANUP_MS,\n      signal: observer.signal,\n      probeJoins,\n",
      ],
      [
        "  };\n  const initial = processSnapshot({\n    deadline: workDeadline + cleanupMs,\n    signal: observer.signal,\n    probeJoins,\n",
        "  };\n  const initial = processSnapshot({\n    deadline: workDeadline + COMPILE_CLEANUP_MS,\n    signal: observer.signal,\n    probeJoins,\n",
      ],
      [
        "        () =>\n          processSnapshot({\n            deadline: workDeadline + cleanupMs,\n            signal: observer.signal,\n            probeJoins,\n",
        "        () =>\n          processSnapshot({\n            deadline: workDeadline + COMPILE_CLEANUP_MS,\n            signal: observer.signal,\n            probeJoins,\n",
      ],
      [
        "    await Promise.race([rootExit, closed, stopRequested]);\n    cleanupDeadline = Math.min(\n      performance.now() + cleanupMs,\n      workDeadline + cleanupMs,\n    );\n    clearTimeout(timer);\n",
        "    await Promise.race([rootExit, closed, stopRequested]);\n    cleanupDeadline = Math.min(\n      performance.now() + COMPILE_CLEANUP_MS,\n      workDeadline + COMPILE_CLEANUP_MS,\n    );\n    clearTimeout(timer);\n",
      ],
      [
        '            : Math.max(\n                0,\n                Math.floor(performance.now() - (cleanupDeadline - cleanupMs)),\n              ),\n        failure: hasFailure ? "UNCONFIRMED" : "NONE",\n',
        '            : Math.max(\n                0,\n                Math.floor(\n                  performance.now() - (cleanupDeadline - COMPILE_CLEANUP_MS),\n                ),\n              ),\n        failure: hasFailure ? "UNCONFIRMED" : "NONE",\n',
      ],
      [
        "  archiveMs: 600_000,\n  // Native Mac output trees exceed 160k entries. Keep time for upload within\n  // the existing one-hour post-compile reserve and the Mac job limit.\n  macOutputArchiveMs: 1_800_000,\n  // Linux owned-source metadata only (record/apply/verify without a Mac\n",
        "  archiveMs: 600_000,\n  // Native Mac output trees exceed 160k entries. Keep time for upload within\n  // the existing one-hour post-compile reserve and the five-hour job limit.\n  macOutputArchiveMs: 1_800_000,\n  // Linux owned-source metadata only (record/apply/verify without a Mac\n",
      ],
      [
        "  maxCompileMs: 180 * 60_000,\n  hostMs: 300 * 60_000,\n  macHostMs: 360 * 60_000,\n});\nexport const INPUTS =\n",
        "  maxCompileMs: 180 * 60_000,\n  hostMs: 300 * 60_000,\n});\nexport const INPUTS =\n",
      ],
      [
        '}\nexport const SLICES = Object.freeze([15, 30, 60, 120, 180]);\n// "auto" fills the job: the slice is whatever remains of the platform host\n// bound at compile start, less a fixed post-compile reserve (verify, pack,\n// upload, seal, plus a 30-minute margin), within [floor, ceiling]. Measured on\n',
        '}\nexport const SLICES = Object.freeze([15, 30, 60, 120, 180]);\n// "auto" fills the job: the slice is whatever remains of the 300-minute host\n// bound at compile start, less a fixed post-compile reserve (verify, pack,\n// upload, seal, plus a 30-minute margin), within [floor, ceiling]. Measured on\n',
      ],
      [
        'export function hostRemaining(env, now = Date.now()) {\n  const start = Number(env.CEF_ENGINEERING_JOB_STARTED_MS);\n  const limit =\n    env.CEF_ENGINEERING_TARGET === "x86_64-apple-darwin" ||\n    env.CEF_ENGINEERING_TARGET === "aarch64-apple-darwin"\n      ? LIMITS.macHostMs\n      : LIMITS.hostMs;\n  assert(\n    Number.isSafeInteger(start) &&\n      start > 0 &&\n      now >= start &&\n      now - start < limit,\n    "Engineering host clock required",\n  );\n  return limit - (now - start);\n}\nexport function sliceBudget(options, remaining, platformReserveMs = 0) {\n',
        'export function hostRemaining(env, now = Date.now()) {\n  const start = Number(env.CEF_ENGINEERING_JOB_STARTED_MS);\n  assert(\n    Number.isSafeInteger(start) &&\n      start > 0 &&\n      now >= start &&\n      now - start < LIMITS.hostMs,\n    "Engineering host clock required",\n  );\n  return LIMITS.hostMs - (now - start);\n}\nexport function sliceBudget(options, remaining, platformReserveMs = 0) {\n',
      ],
      [
        "  seal: 1024 ** 2,\n  archiveMs: 600_000,\n  // Native Mac output trees exceed 160k entries. Keep time for upload within\n  // the existing one-hour post-compile reserve and the five-hour job limit.\n  macOutputArchiveMs: 1_800_000,\n  // Linux owned-source metadata only (record/apply/verify without a Mac\n  // platform policy): it hashes the whole fetched tree. Pack, restore and\n  // external observation on Linux keep archiveMs.\n  linuxSourceMetadataMs: 2_400_000,\n  // Mac owned-source record/apply/verify walk the complete fetched tree (and hash\n",
        "  seal: 1024 ** 2,\n  archiveMs: 600_000,\n  // Linux owned-source metadata only (record/apply/verify without a Mac\n  // platform policy): it hashes the whole fetched tree. Pack, restore and\n  // external observation keep archiveMs.\n  linuxSourceMetadataMs: 2_400_000,\n  // Mac owned-source record/apply/verify walk the complete fetched tree (and hash\n",
      ],
      [
        '  helper,\n  args,\n  { timeout, observeFailure } = {},\n) {\n  const macOutput =\n    process.platform === "darwin" &&\n    Array.isArray(args) &&\n    ((args[0] === "pack" && args.length === 7) ||\n      (args[0] === "restore" &&\n        args.length === 9 &&\n        args[5] === "--manifest")) &&\n    args[1] === "--input" &&\n    args[3] === "--output" &&\n    args.at(-2) === "--generated-links" &&\n    args.every(\n      (value, i) =>\n        i % 2 === 1 ||\n        i === 0 ||\n        (typeof value === "string" && path.isAbsolute(value)),\n    );\n  const archiveLimit = macOutput ? LIMITS.macOutputArchiveMs : LIMITS.archiveMs;\n  if (timeout === undefined) timeout = archiveLimit;\n  let macSourceHostFacts = false;\n  if (\n',
        "  helper,\n  args,\n  { timeout = LIMITS.archiveMs, observeFailure } = {},\n) {\n  let macSourceHostFacts = false;\n  if (\n",
      ],
      [
        '            ? LIMITS.macSourceMetadataMs\n            : LIMITS.linuxSourceMetadataMs\n          : archiveLimit),\n    "Verified archive tool required",\n  );\n',
        '            ? LIMITS.macSourceMetadataMs\n            : LIMITS.linuxSourceMetadataMs\n          : LIMITS.archiveMs),\n    "Verified archive tool required",\n  );\n',
      ],
      [
        '          helper,\n          ...args,\n          ...(macOutput && timeout > LIMITS.archiveMs\n            ? ["--seconds", String(Math.floor(timeout / 1000) - 10)]\n            : []),\n        ],\n        {\n',
        "          helper,\n          ...args,\n        ],\n        {\n",
      ],
      [
        "Math.min(5000, end - performance.now() - 100)",
        "Math.min(1000, end - performance.now() - 100)",
      ],
    ],
  },
  "scripts/browser-app-build.mjs": {
    current: "9cee73df891501f78aa727b34f879943d5a0d84576aa8e343489471d5c9f6384",
    previous:
      "49c6f1b02b3e5a9d5a77a017d1aa0f83b12388df277b703d260d754562d58715",
    pairs: [
      [
        '  resolveLocalRuntime,\n  sameLocalPath,\n  verifyLocalRuntimeSelection,\n} from "./lib/browser-local-runtime.mjs";\nimport {\n  ensurePublishedRuntime,\n  repairMissingLocalRuntime,\n} from "./lib/browser-runtime-bootstrap.mjs";\nimport { showDevCefDialog } from "../native/dev-cef-dialog.mjs";\nimport { ensureBrowserSandboxAccess } from "./lib/browser-sandbox-access.mjs";\nimport {\n  prepareLinuxPackageSandbox,\n  applyLinuxPackageSandbox,\n',
        '  resolveLocalRuntime,\n  sameLocalPath,\n  verifyLocalRuntimeSelection,\n} from "./lib/browser-local-runtime.mjs";\nimport { ensurePublishedRuntime } from "./lib/browser-runtime-bootstrap.mjs";\nimport { ensureBrowserSandboxAccess } from "./lib/browser-sandbox-access.mjs";\nimport {\n  prepareLinuxPackageSandbox,\n  applyLinuxPackageSandbox,\n',
      ],
      [
        '      : [argument];\n  });\n  if (!["build", "dev"].includes(mode))\n    throw new Error(\n      "Usage: browser-app-build.mjs build|dev [Tauri options] [--cef-archive PATH] [--cef-sdk PATH] [--cef-output NEW_DIR] [--cef-offline] [--cef-download] [dev: --cef-repair]",\n    );\n  const options = {\n    mode,\n    target: env.CARGO_BUILD_TARGET || hostTarget(),\n',
        '      : [argument];\n  });\n  if (!["build", "dev"].includes(mode))\n    throw new Error(\n      "Usage: browser-app-build.mjs build|dev [Tauri options] [--cef-archive PATH] [--cef-sdk PATH] [--cef-output NEW_DIR] [--cef-offline] [--cef-download]",\n    );\n  const options = {\n    mode,\n    target: env.CARGO_BUILD_TARGET || hostTarget(),\n',
      ],
      [
        '    else if (arg === "--cef-download") {\n      options.download = true;\n      options.downloadRequested = true;\n    } else if (arg === "--cef-no-download") options.download = false;\n    else if (arg === "--cef-repair") {\n      if (mode !== "dev") throw new Error("--cef-repair requires dev mode");\n      options.repair = true;\n    } else if (arg === "--cef-static") options.dynamic = false;\n    else if (arg === "--cef-prepare-only") options.prepareOnly = true;\n    else if (arg === "--no-bundle") options.noBundle = true;\n    else if (arg === "--debug" || arg === "-d") {\n      options.debug = true;\n',
        '    else if (arg === "--cef-download") {\n      options.download = true;\n      options.downloadRequested = true;\n    } else if (arg === "--cef-no-download") options.download = false;\n    else if (arg === "--cef-static") options.dynamic = false;\n    else if (arg === "--cef-prepare-only") options.prepareOnly = true;\n    else if (arg === "--no-bundle") options.noBundle = true;\n    else if (arg === "--debug" || arg === "-d") {\n      options.debug = true;\n',
      ],
      [
        '    await child("rustc", ["--edition=2021", runnerSource, "-o", runner], env);\n  return { plan, config, env };\n}\n\nconst devCompileHelp = [\n  "To compile the dev app with reduced features and without CEF:",\n  "npm run tauri:dev -- --features lean -- --no-default-features",\n  "",\n  "To build and register patched CEF from source, see docs/cef-runtime-ci.md.",\n].join("\\n");\n\nasync function resolveBuildRuntime(argv, environment, acquisition) {\n  try {\n    await ensurePublishedRuntime(acquisition);\n    return parseArguments(argv, environment);\n  } catch (error) {\n    if (acquisition.mode !== "dev" || !acquisition.cef) throw error;\n    console.error(`[browser-app-build] ${error.message}\\n\\n${devCompileHelp}`);\n    let offered = false;\n    let repaired;\n    try {\n      repaired = await repairMissingLocalRuntime(\n        acquisition,\n        error,\n        async ({ offline }) => {\n          if (!acquisition.repair) {\n            const action = offline\n              ? "verified release cache"\n              : "pinned patched CEF release";\n            const prompt = `${error.message}\\n\\nReplace this target\'s registration using the ${action} and retry dev?\\n\\n${devCompileHelp}`;\n            console.error(\n              "[browser-app-build] To authorize the repair from the terminal, rerun with --cef-repair.",\n            );\n            offered = true;\n            if (\n              !(await showDevCefDialog(prompt, {\n                repair: true,\n                env: environment,\n              }))\n            )\n              return false;\n          }\n          console.log(\n            `[browser-app-build] Repairing ${acquisition.target} from the reviewed CEF release catalog.`,\n          );\n          return true;\n        },\n      );\n    } catch (cause) {\n      const message = `${error.message}\\n\\nCEF repair failed: ${cause.message}`;\n      console.error(`[browser-app-build] CEF repair failed: ${cause.message}`);\n      await showDevCefDialog(`${message}\\n\\n${devCompileHelp}`, {\n        env: environment,\n      });\n      throw new Error(message, { cause });\n    }\n    if (repaired) {\n      console.log(\n        "[browser-app-build] CEF registration repaired. Continuing dev startup.",\n      );\n      return parseArguments(argv, environment);\n    }\n    if (!offered)\n      await showDevCefDialog(`${error.message}\\n\\n${devCompileHelp}`, {\n        env: environment,\n      });\n    throw error;\n  }\n}\n\nexport async function main(\n  argv = process.argv.slice(2),\n  environment = process.env,\n) {\n',
        '    await child("rustc", ["--edition=2021", runnerSource, "-o", runner], env);\n  return { plan, config, env };\n}\n\nexport async function main(\n  argv = process.argv.slice(2),\n  environment = process.env,\n) {\n',
      ],
      [
        '  )\n    return child(process.execPath, [cli, ...argv], environment);\n  const acquisition = parseArguments(argv, environment, { deferRuntime: true });\n  validateBuildHost(acquisition);\n  const options = await resolveBuildRuntime(argv, environment, acquisition);\n  if (!options.cef) {\n    const passthrough = [\n      options.mode,\n      "--target",\n',
        '  )\n    return child(process.execPath, [cli, ...argv], environment);\n  const acquisition = parseArguments(argv, environment, { deferRuntime: true });\n  validateBuildHost(acquisition);\n  await ensurePublishedRuntime(acquisition);\n  const options = parseArguments(argv, environment);\n  if (!options.cef) {\n    const passthrough = [\n      options.mode,\n      "--target",\n',
      ],
      [
        '      [cli, ...passthrough],\n      buildNativeChildEnvironment({ baseEnv: environment }),\n    );\n  }\n  const { plan, config, env } = await prepare(options, environment).catch(\n    async (error) => {\n      if (options.mode === "dev") {\n        console.error(\n          `[browser-app-build] ${error.message}\\n\\n${devCompileHelp}`,\n        );\n        await showDevCefDialog(`${error.message}\\n\\n${devCompileHelp}`, {\n          env: environment,\n        });\n      }\n      throw error;\n    },\n  );\n  if (options.prepareOnly)\n    return {\n      plan: path.join(plan.root, "plan.json"),\n      config: plan.configFile,\n',
        '      [cli, ...passthrough],\n      buildNativeChildEnvironment({ baseEnv: environment }),\n    );\n  }\n  const { plan, config, env } = await prepare(options, environment);\n  if (options.prepareOnly)\n    return {\n      plan: path.join(plan.root, "plan.json"),\n      config: plan.configFile,\n',
      ],
    ],
  },
  "scripts/cef-runtime-fetch.mjs": {
    current: "420a6b19f2c86cebcf02731d9621384640320fe69b97fd49f601929112706a60",
    previous:
      "7d02a41af34d3dd8cfa7d73e10560b104e3960e0a3a85e69c567bfde9256b0a3",
    pairs: [
      [
        "    cacheRoot = DEFAULT_CACHE_ROOT,\n    selectionFile = LOCAL_RUNTIME_SELECTION_FILE,\n    offline = false,\n    replace = false,\n    expectedEntrySha256,\n    python = DEFAULT_PYTHON,\n  },\n  { request = globalThis.fetch } = {},\n) {\n",
        "    cacheRoot = DEFAULT_CACHE_ROOT,\n    selectionFile = LOCAL_RUNTIME_SELECTION_FILE,\n    offline = false,\n    replace = false,\n    python = DEFAULT_PYTHON,\n  },\n  { request = globalThis.fetch } = {},\n) {\n",
      ],
      [
        "        artifactRoot: verified.artifactRoot,\n        reviewedManifestSha256: identitySha256(manifest),\n        reviewedSourceLockSha256: identitySha256(sourceLock),\n        replace,\n        expectedEntrySha256,\n      },\n      verified.checked.filesVerified,\n    );\n    return {\n",
        "        artifactRoot: verified.artifactRoot,\n        reviewedManifestSha256: identitySha256(manifest),\n        reviewedSourceLockSha256: identitySha256(sourceLock),\n        replace,\n      },\n      verified.checked.filesVerified,\n    );\n    return {\n",
      ],
    ],
  },
  "scripts/lib/browser-local-runtime.mjs": {
    current: "84f8880768ed74817f227d5091e722f23a3a633d46ccfb243444690fe53bc5f4",
    previous:
      "bc24f9bbc669e48936fc825d341eef62cf78ab58fd7c3305f77dd37197fd2575",
    pairs: [
      [
        '      key,\n      path.resolve(path.dirname(file), entry[field]),\n    ]),\n  );\n  let manifest, sourceLock;\n  try {\n    manifest = document(paths.customManifest).value;\n    sourceLock = document(paths.sourceLock).value;\n  } catch (error) {\n    if (error.code !== "ENOENT") throw error;\n    throw new MissingLocalRuntimeInput(error, file, target, entry);\n  }\n  if (\n    identitySha256(manifest) !== entry.manifestSha256 ||\n    identitySha256(sourceLock) !== entry.sourceLockSha256\n  )\n',
        "      key,\n      path.resolve(path.dirname(file), entry[field]),\n    ]),\n  );\n  const manifest = document(paths.customManifest).value;\n  const sourceLock = document(paths.sourceLock).value;\n  if (\n    identitySha256(manifest) !== entry.manifestSha256 ||\n    identitySha256(sourceLock) !== entry.sourceLockSha256\n  )\n",
      ],
      [
        '  validateCustomRuntimeManifest(manifest, sourceLock);\n  if (!manifest.artifacts.some((artifact) => artifact.target === target))\n    fail("Selected manifest has no requested target");\n  return { entry, paths, manifest, sourceLock };\n}\n\nexport class MissingLocalRuntimeInput extends Error {\n  constructor(cause, selectionFile, target, entry) {\n    super(\n      `The registered CEF runtime for ${target} is missing ${cause.path}.`,\n      {\n        cause,\n      },\n    );\n    this.code = cause.code;\n    this.path = cause.path;\n    this.selectionFile = selectionFile;\n    this.target = target;\n    this.entrySha256 = identitySha256(entry);\n  }\n}\n\n/** Synchronous selection runs before the driver\'s custom-input validation. It\n * never fills missing fields from unrelated env/file configurations. */\n',
        '  validateCustomRuntimeManifest(manifest, sourceLock);\n  if (!manifest.artifacts.some((artifact) => artifact.target === target))\n    fail("Selected manifest has no requested target");\n  return { entry, paths, manifest, sourceLock };\n}\n\n/** Synchronous selection runs before the driver\'s custom-input validation. It\n * never fills missing fields from unrelated env/file configurations. */\n',
      ],
      [
        '  artifactRoot,\n  reviewedManifestSha256,\n  reviewedSourceLockSha256,\n  replace = false,\n  expectedEntrySha256,\n}) {\n  if (!TARGETS.includes(target)) fail("Unsupported local runtime target");\n  digest(reviewedManifestSha256);\n  digest(reviewedSourceLockSha256);\n',
        '  artifactRoot,\n  reviewedManifestSha256,\n  reviewedSourceLockSha256,\n  replace = false,\n}) {\n  if (!TARGETS.includes(target)) fail("Unsupported local runtime target");\n  digest(reviewedManifestSha256);\n  digest(reviewedSourceLockSha256);\n',
      ],
      [
        '  );\n  let temporaryCreated = false;\n  try {\n    const previous = readSelection(file, true);\n    const previousEntry = previous?.value.targets[target];\n    if (\n      expectedEntrySha256 &&\n      (!previousEntry || identitySha256(previousEntry) !== expectedEntrySha256)\n    )\n      fail("Local runtime target changed during repair; restart dev");\n    if (previous && own(previous.value.targets, target) && !replace)\n      fail("Target is already registered; deliberate --replace is required");\n    const next = previous?.value ?? {\n      schemaVersion: 1,\n',
        '  );\n  let temporaryCreated = false;\n  try {\n    const previous = readSelection(file, true);\n    if (previous && own(previous.value.targets, target) && !replace)\n      fail("Target is already registered; deliberate --replace is required");\n    const next = previous?.value ?? {\n      schemaVersion: 1,\n',
      ],
    ],
  },
  "scripts/lib/browser-runtime-bootstrap.mjs": {
    current: "0c0aa8b787cae3bf9378aeebe3443292249dd492d05b579bd9d55f6168bd7187",
    previous:
      "e13ece4dd59bff0b3b3b81283ec95752d808fdca2b82bae6ae3e427629c7cb4b",
    pairs: [
      [
        'import { lstat, readFile } from "node:fs/promises";\nimport path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { TARGETS } from "../browser-runtime-package.mjs";\nimport {\n  LOCAL_RUNTIME_SELECTION_FILE,\n  MissingLocalRuntimeInput,\n} from "./browser-local-runtime.mjs";\nimport { releaseAssetUrl } from "./browser-runtime-release.mjs";\n\nexport const RUNTIME_RELEASE_CATALOG = fileURLToPath(\n  new URL("../../native/cef-runtime-releases.json", import.meta.url),\n',
        'import { lstat, readFile } from "node:fs/promises";\nimport path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { TARGETS } from "../browser-runtime-package.mjs";\nimport { LOCAL_RUNTIME_SELECTION_FILE } from "./browser-local-runtime.mjs";\nimport { releaseAssetUrl } from "./browser-runtime-release.mjs";\n\nexport const RUNTIME_RELEASE_CATALOG = fileURLToPath(\n  new URL("../../native/cef-runtime-releases.json", import.meta.url),\n',
      ],
      [
        '  }\n  return value;\n}\n\nfunction usesDefaultRuntime(options) {\n  return (\n    options.cef &&\n    !options.localSelectionFile &&\n    !options.runtimeKind &&\n    !options.customManifest &&\n    !options.sourceLock &&\n    !options.artifactRoot &&\n    !options.sdk &&\n    !options.archive\n  );\n}\n\nasync function publishedRuntimeRequest(\n  options,\n  {\n    catalogFile = RUNTIME_RELEASE_CATALOG,\n    selectionFile = LOCAL_RUNTIME_SELECTION_FILE,\n    cacheRoot = RUNTIME_RELEASE_CACHE,\n  },\n) {\n  const info = await lstat(catalogFile);\n  if (!info.isFile() || info.size > 64 * 1024)\n    throw new Error("CEF release catalog must be a bounded regular JSON file");\n  const catalog = validateRuntimeReleaseCatalog(\n    JSON.parse(await readFile(catalogFile, "utf8")),\n  );\n  const entry = catalog.targets[options.target];\n  if (!entry) return null;\n  return {\n    ...entry,\n    target: options.target,\n    cacheRoot: path.resolve(cacheRoot),\n    selectionFile: path.resolve(selectionFile),\n    offline: !!options.offline || options.download === false,\n  };\n}\n\nasync function installPublishedRuntime(request, fetchRuntime) {\n  const install =\n    fetchRuntime ?? (await import("../cef-runtime-fetch.mjs")).fetchRuntime;\n  return install(request);\n}\n\nexport async function ensurePublishedRuntime(options, dependencies = {}) {\n  if (!usesDefaultRuntime(options))\n    return { acquired: false, reason: "explicit-configuration" };\n  try {\n    await lstat(dependencies.selectionFile ?? LOCAL_RUNTIME_SELECTION_FILE);\n    return { acquired: false, reason: "existing-selection" };\n  } catch (error) {\n    if (error.code !== "ENOENT") throw error;\n  }\n  const request = await publishedRuntimeRequest(options, dependencies);\n  if (!request)\n    throw new Error(\n      `No reviewed patched CEF release is published for ${options.target} in this checkout yet. Run the engine publication workflow and pin its descriptor, or register a locally built engine. See docs/cef-runtime-ci.md. No stock fallback or source rebuild was attempted.`,\n    );\n  const result = await installPublishedRuntime(\n    request,\n    dependencies.fetchRuntime,\n  );\n  return { acquired: true, result };\n}\n\nexport async function repairMissingLocalRuntime(\n  options,\n  error,\n  approve,\n  dependencies = {},\n) {\n  if (\n    options.mode !== "dev" ||\n    !usesDefaultRuntime(options) ||\n    !(error instanceof MissingLocalRuntimeInput) ||\n    error.target !== options.target ||\n    error.selectionFile !==\n      path.resolve(dependencies.selectionFile ?? LOCAL_RUNTIME_SELECTION_FILE)\n  )\n    return false;\n  const request = await publishedRuntimeRequest(options, dependencies);\n  if (!request || !(await approve(request))) return false;\n  await installPublishedRuntime(\n    { ...request, replace: true, expectedEntrySha256: error.entrySha256 },\n    dependencies.fetchRuntime,\n  );\n  return true;\n}\n',
        '  }\n  return value;\n}\n\n/** Preserve deliberate SDK inputs and local registrations. Only an absent\n * registration can cause acquisition from this checkout\'s reviewed catalog.\n * A broken/stale registration must be repaired explicitly, never bypassed. */\nexport async function ensurePublishedRuntime(\n  options,\n  {\n    catalogFile = RUNTIME_RELEASE_CATALOG,\n    selectionFile = LOCAL_RUNTIME_SELECTION_FILE,\n    cacheRoot = RUNTIME_RELEASE_CACHE,\n    fetchRuntime,\n  } = {},\n) {\n  if (\n    !options.cef ||\n    options.runtimeKind ||\n    options.customManifest ||\n    options.sourceLock ||\n    options.artifactRoot ||\n    options.sdk ||\n    options.archive\n  )\n    return { acquired: false, reason: "explicit-configuration" };\n  try {\n    await lstat(selectionFile);\n    return { acquired: false, reason: "existing-selection" };\n  } catch (error) {\n    if (error.code !== "ENOENT") throw error;\n  }\n  const info = await lstat(catalogFile);\n  if (!info.isFile() || info.size > 64 * 1024)\n    throw new Error("CEF release catalog must be a bounded regular JSON file");\n  const catalog = validateRuntimeReleaseCatalog(\n    JSON.parse(await readFile(catalogFile, "utf8")),\n  );\n  const entry = catalog.targets[options.target];\n  if (!entry)\n    throw new Error(\n      `No reviewed patched CEF release is published for ${options.target} in this checkout yet. Run the engine publication workflow and pin its descriptor, or register a locally built engine. See docs/cef-runtime-ci.md. No stock fallback or source rebuild was attempted.`,\n    );\n  const install =\n    fetchRuntime ?? (await import("../cef-runtime-fetch.mjs")).fetchRuntime;\n  const result = await install({\n    ...entry,\n    target: options.target,\n    cacheRoot: path.resolve(cacheRoot),\n    selectionFile: path.resolve(selectionFile),\n    offline: !!options.offline || options.download === false,\n  });\n  return { acquired: true, result };\n}\n',
      ],
    ],
  },

  "scripts/lib/cef-windows-arm-sdk-origin.mjs": {
    current: "27686f649f96ceb7d37acb61ab5b1598aeeb9867302e82099fc80529e6a65848",
    previous:
      "6dc79f277efc50c6105aa737bc348aec04a1c9aa45854630462606664e83dda5",
    pairs: [
      ["20261213.340.1", "20261103.298.1"],
      [
        "c51870f99260fb1fa3a3b3fea2af4ca748f6cb2a1b6f76a87332aef40f95a2fd",
        "e94e940297f9e9121def11a29aa1d1f4eff837cfcaa6da4a66fd0341f71d8e90",
      ],
      [
        "dd95dad5a529e96caba0df08ce136f3d6f4f785486b9c8d86b0b612c972bb253",
        "5aec31b972bdd30bc05a480a9d21af700aed90ed12364c9986f8d1a4dc82e3cd",
      ],
      [
        "eee6d1a4cc9968918c43885e04397717c735e3ffb11440b4afad7202a39025f1",
        "442dde898498335536d158a1c39ca61abec5564bd72437ea43cd5745df0de3a6",
      ],
      ["cpuRate: 7500", "cpuRate: 2500"],
      ["cpuRate === 7500", "cpuRate === 2500"],
    ],
  },
  "scripts/lib/cef-owned-sdk-handoff.mjs": {
    current: "37543f58d48f0af5624876c9bc14902c8234430ebe5e3ce9d3ff896c32f6a830",
    previous:
      "838536692a203dde9a24e2d4c8ce1f337d727b8f74d1f53ee30ff76ccf3c8e5b",
    pairs: [
      [
        "c51870f99260fb1fa3a3b3fea2af4ca748f6cb2a1b6f76a87332aef40f95a2fd",
        "e94e940297f9e9121def11a29aa1d1f4eff837cfcaa6da4a66fd0341f71d8e90",
      ],
    ],
  },
};
export const WINDOWS_READER_PRODUCER =
  "51390777170ab28dbafbe2c950d61f297cdee94ea0f4c4fdb3d83128ad241184";
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1")
    .update("blob " + raw.length + "\0")
    .update(raw)
    .digest("hex");
export function beforeReaderFile(raw, file) {
  const spec = specs[file];
  if (!spec || sha(raw) !== spec.current) return raw;
  let text = raw.toString("utf8");
  for (const [current, previous] of spec.pairs)
    text = text.replaceAll(current, previous);
  const bytes = Buffer.from(text);
  assert.equal(sha(bytes), spec.previous);
  return bytes;
}
export function beforeReader(rows, root, files) {
  if (digest(rows) !== WINDOWS_READER_PRODUCER) return { rows, files };
  const prior = files && new Map(files);
  const previous = rows.map((row) => {
    if (!Object.hasOwn(specs, row.path)) return row;
    const raw = files
      ? files.get(row.path)
      : execFileSync("git", ["cat-file", "blob", "HEAD:" + row.path], {
          cwd: root,
          windowsHide: true,
          timeout: 60000,
        });
    assert.equal(blob(raw), row.sha);
    const old = beforeReaderFile(raw, row.path);
    assert.notEqual(old, raw);
    prior?.set(row.path, old);
    return { ...row, sha: blob(old) };
  });
  assert.equal(
    digest(previous),
    "db62db9ccbf72a1a2644c3d8699f4f330800c1cb0c49a959ed20f322bba26cb6",
  );
  return { rows: previous, files: prior };
}
