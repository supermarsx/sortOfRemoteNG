// Normal builds consume reviewed engine releases; they never build Chromium.
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TARGETS } from "../browser-runtime-package.mjs";
import {
  LOCAL_RUNTIME_SELECTION_FILE,
  MissingLocalRuntimeInput,
} from "./browser-local-runtime.mjs";
import { releaseAssetUrl } from "./browser-runtime-release.mjs";

export const RUNTIME_RELEASE_CATALOG = fileURLToPath(
  new URL("../../native/cef-runtime-releases.json", import.meta.url),
);
export const RUNTIME_RELEASE_CACHE = fileURLToPath(
  new URL("../../.cache/cef-runtime-releases", import.meta.url),
);

export function validateRuntimeReleaseCatalog(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== "kind,schemaVersion,targets" ||
    value.schemaVersion !== 1 ||
    value.kind !== "sorng-cef-runtime-releases" ||
    !value.targets ||
    typeof value.targets !== "object" ||
    Array.isArray(value.targets)
  )
    throw new Error("Invalid reviewed CEF release catalog");
  for (const [target, entry] of Object.entries(value.targets)) {
    if (
      !TARGETS.includes(target) ||
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).sort().join() !== "descriptorSha256,descriptorUrl" ||
      typeof entry.descriptorSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.descriptorSha256) ||
      /^0+$/.test(entry.descriptorSha256) ||
      typeof entry.descriptorUrl !== "string" ||
      !entry.descriptorUrl.endsWith(".json")
    )
      throw new Error(`Invalid reviewed CEF release entry: ${target}`);
    try {
      releaseAssetUrl(entry.descriptorUrl);
    } catch {
      throw new Error(`Invalid reviewed CEF release entry: ${target}`);
    }
  }
  return value;
}

function usesDefaultRuntime(options) {
  return (
    options.cef &&
    !options.localSelectionFile &&
    !options.runtimeKind &&
    !options.customManifest &&
    !options.sourceLock &&
    !options.artifactRoot &&
    !options.sdk &&
    !options.archive
  );
}

async function publishedRuntimeRequest(
  options,
  {
    catalogFile = RUNTIME_RELEASE_CATALOG,
    selectionFile = LOCAL_RUNTIME_SELECTION_FILE,
    cacheRoot = RUNTIME_RELEASE_CACHE,
  },
) {
  const info = await lstat(catalogFile);
  if (!info.isFile() || info.size > 64 * 1024)
    throw new Error("CEF release catalog must be a bounded regular JSON file");
  const catalog = validateRuntimeReleaseCatalog(
    JSON.parse(await readFile(catalogFile, "utf8")),
  );
  const entry = catalog.targets[options.target];
  if (!entry) return null;
  return {
    ...entry,
    target: options.target,
    cacheRoot: path.resolve(cacheRoot),
    selectionFile: path.resolve(selectionFile),
    offline: !!options.offline || options.download === false,
  };
}

async function installPublishedRuntime(request, fetchRuntime) {
  const install =
    fetchRuntime ?? (await import("../cef-runtime-fetch.mjs")).fetchRuntime;
  return install(request);
}

export async function ensurePublishedRuntime(options, dependencies = {}) {
  if (!usesDefaultRuntime(options))
    return { acquired: false, reason: "explicit-configuration" };
  try {
    await lstat(dependencies.selectionFile ?? LOCAL_RUNTIME_SELECTION_FILE);
    return { acquired: false, reason: "existing-selection" };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const request = await publishedRuntimeRequest(options, dependencies);
  if (!request)
    throw new Error(
      `No reviewed patched CEF release is published for ${options.target} in this checkout yet. Run the engine publication workflow and pin its descriptor, or register a locally built engine. See docs/cef-runtime-ci.md. No stock fallback or source rebuild was attempted.`,
    );
  const result = await installPublishedRuntime(
    request,
    dependencies.fetchRuntime,
  );
  return { acquired: true, result };
}

export async function repairMissingLocalRuntime(
  options,
  error,
  approve,
  dependencies = {},
) {
  if (
    options.mode !== "dev" ||
    !usesDefaultRuntime(options) ||
    !(error instanceof MissingLocalRuntimeInput) ||
    error.target !== options.target ||
    error.selectionFile !==
      path.resolve(dependencies.selectionFile ?? LOCAL_RUNTIME_SELECTION_FILE)
  )
    return false;
  const request = await publishedRuntimeRequest(options, dependencies);
  if (!request || !(await approve(request))) return false;
  await installPublishedRuntime(
    { ...request, replace: true, expectedEntrySha256: error.entrySha256 },
    dependencies.fetchRuntime,
  );
  return true;
}
