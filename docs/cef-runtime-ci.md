---
title: Reusable patched CEF builds
eyebrow: Development
description: Separate engine CI, reviewed prebuilt downloads, and local browser SDK caching.
permalink: /cef-runtime-ci/
---

# Reusable patched CEF builds

The application consumes a **prebuilt patched engine**. It does not compile
Chromium as part of an ordinary `npm run tauri:dev` or app release build.
The initial engine, a new upstream CEF version, or a changed engine patch does
require a source build. That expensive work belongs in the separate engine CI
workflow, once per source/build identity and target.

## Current readiness

The producer and downloader are engineering tooling, not a claim of browser
readiness. The release catalog in `native/cef-runtime-releases.json` records
reviewed published descriptors; a catalog entry alone does not establish native
acceptance. A maintainer must provision the engine runners, review their build
inputs, run publication, and review/pin each real release descriptor before
normal builds can acquire it. All six target entries and their exact native
acceptance evidence are required before reporting the runtime matrix complete.
The local Windows engine compilation is separate and is not interrupted by this
workflow. Linux/macOS runtime acceptance and the native TLS acceptance gates
remain required; publishing an SDK does not grant those capabilities.

## Developer flow

1. Normal app builds preserve an existing local runtime registration or explicit
   custom SDK inputs. When the default registration's manifest or source lock
   goes missing, desktop dev shows a native error before Tauri starts. If the
   checkout has a reviewed release for the target, the dialog can repair that
   registration and continue startup. Other selection errors stop with guidance.
2. If no registration or explicit SDK was supplied, the build reads this
   checkout's reviewed, target-specific release catalog.
3. The downloader verifies the descriptor's pinned SHA-256, then the archive,
   source lock, manifest and receipt. It checks the extracted SDK inventory,
   target and bridge exports before registering it locally.
4. Subsequent builds reuse the verified local engine. Offline mode only uses
   cached files; it never initiates an engine build or falls back to stock CEF.

The device-local selection remains `.artifacts/cef-local-selection.json`.
Downloaded engines are cached under `.cache/cef-runtime-releases` by identity.
Neither directory is a place to store browser cookies or database secrets.
Explicit acquisition is available through `npm run browser:runtime:fetch -- --help`.

Use `npm run tauri:dev -- --cef-repair` to authorize the same repair from a
terminal. Add `--cef-offline` for cache-only repair. The repair changes only
the affected target after the replacement passes verification. Explicit CEF
paths and release builds retain their original selection behavior. Set
`SORNG_CEF_DEV_DIALOG=0` for terminal-only diagnostics.

Use `npm run tauri:dev -- --features lean -- --no-default-features` to compile
and launch a reduced dev app without CEF. If you need the native browser and no
reviewed release is available, use the dedicated engine workflow below or run
`node scripts/cef-patched-runtime.mjs --help` for the local source build, then
register the built SDK with `node scripts/lib/browser-local-runtime.mjs --help`.

The engineering producer identity binds the complete selected `scripts/` tree,
the hosted recipe, Node version and checkpoint workflow. Keep independent build
helpers outside that tree (for example, under their owning `native/` directory).
Adding an unrelated script changes the identity and invalidates exact checkpoint
and historical-source checks even when no CEF build logic changed. A genuine
producer change needs reviewed identity updates; do not repin old evidence to
unobserved bytes.

The catalog contains entries of this form (placeholders are not valid pins):

```json
{
  "schemaVersion": 1,
  "kind": "sorng-cef-runtime-releases",
  "targets": {
    "x86_64-pc-windows-msvc": {
      "descriptorUrl": "https://github.com/OWNER/REPO/releases/download/EXACT-TAG/runtime.json",
      "descriptorSha256": "REVIEWED_RAW_DESCRIPTOR_SHA256"
    }
  }
}
```

Never use `latest` or copy an unreviewed checksum from the same untrusted
download. The checked-in descriptor digest is the trust anchor. A digest proves
byte identity, not that native certificate or sandbox tests succeeded.

## Engine runner prerequisites

The dedicated workflow covers Windows, Linux and macOS, each on x64 and ARM64.
It requires appropriately provisioned native engine runners and reviewed
toolchain/GN/source-lock inputs for the selected targets. Do not copy one
developer's absolute toolchain paths into a portable CI contract, generate
placeholder hashes, or install system packages opportunistically during an app
build. The existing lock verifier checks the actual provisioned toolchain bytes.

Source acquisition and compilation must use a short, dedicated workspace
outside this repository and its parent `node_modules` directories. Chromium's
TypeScript resolution can otherwise pick up unrelated application packages.
The producer must keep the pinned CEF version ancestry, bridge ABI and matched
sandbox/bootstrap payloads, not merely a `libcef` library with the right name.

Self-hosted engine runners are deliberately separate from PR validation and app
build workers. GitHub-hosted jobs have a six-hour execution limit; self-hosted
jobs can run up to five days. See [GitHub Actions limits](https://docs.github.com/en/actions/reference/limits).

### Provisioning the workflow

The workflow is `.github/workflows/cef-patched-runtime.yml` (**Patched CEF
engineering runtime**). It runs only by manual dispatch on the default branch;
ordinary app commits and pull requests do not start Chromium builds.

1. Check in a reviewed input directory containing `source-lock.json` and every
   referenced patch, bridge header, GN configuration and toolchain inventory.
   Selecting `all` requires reviewed build entries for all six targets. The
   current workstation's ignored `.artifacts` inputs are not portable CI inputs.
2. Provision native runners with `self-hosted`, `sorng-cef-engine`, the standard
   OS/architecture labels, and `cef-<target-triple>`. Cross-compilation is not
   substituted for a missing native runner. Keep these runners separate from
   untrusted pull-request workloads.
3. Configure their service environment with `SORNG_CEF_TOOLS_ROOT` and a short,
   space-free `RUNNER_TEMP` outside the checkout. Provision sufficient disk for
   source, build objects, the SDK and an extraction-verification copy. The
   workflow does not install system dependencies or delete partial build trees.
4. Each target's toolchain inventory must pin the size and SHA-256 of
   `cef-ci-runner-<target-triple>.json` under the tools root, plus the selected
   Python executable (Python 3.12 or newer). The runner map defines relative
   `python` and `path` entries, bounded `syncJobs` (1–8), `buildJobs` (1–32), and
   an allowlisted environment. Run `npm run browser:runtime:ci -- --help` for
   its exact schema and relocatable `@TOOLS@`, `@SOURCE@` and `@DEPOT@` values.
   This verifies inventoried tools; it is not a claim of a hermetic build.
5. Create the `cef-runtime-publish` GitHub environment with required reviewers
   and default-branch-only deployment restrictions. Repository permissions must
   permit the separate publisher job to create releases. The source-build jobs
   do not receive release-write permission.

The dispatch inputs are `reviewed_inputs` (the checkout-relative directory),
`target` (`all` or one supported target triple), and `publish` (default `false`).
Start with publication disabled to inspect the build and extraction evidence.
Successful builds retain bundles as workflow artifacts for 14 days and logs for
30 days. Those artifacts alone do not update the app's release catalog.

## Publication and updates

Engine publication is an explicit maintainer operation on trusted source,
separate from normal app CI. Retain the source/build identity, the SDK archive,
its complete manifest and build receipt, and the release descriptor together.
Existing published bytes must never be silently overwritten under the same
identity. App changes alone do not require a new engine publication.

The publisher uses a target-specific tag containing the complete source-lock
identity: `cef-patched-<source-lock-sha256>-<target-triple>`. It stages a draft
engineering prerelease, verifies uploaded bytes, uploads `runtime.json` last,
then publishes without making it the latest app release. An existing identical
asset is reused; a different asset under the same identity is rejected, not
overwritten. Retrying the same publication is safe, but manually dispatching a
new engine **build** still starts a fresh source workspace; incremental compiler
cache reuse is not implemented by this workflow.

Use versioned release assets for durable downloads, not expiring workflow
artifacts as the developer dependency. GitHub requires each release asset to be
under 2 GiB; an oversized SDK must be addressed before publishing. See
[GitHub release limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas).

After publishing, review the build evidence and descriptor hashes and update
the target catalog. Changes to CEF, the maintained patch queue, GN arguments or
locked toolchain inputs require a new identity and fresh validation. Keeping the
patch queue small reduces maintenance; it does not eliminate upstream security
updates or the need to rebuild the engine when those updates arrive.

The current developer downloader uses credential-free GitHub release downloads.
Private-repository assets need a separate authenticated acquisition design; do
not put access tokens in catalog URLs or metadata.

## Mac engineering checkpoints

On `main`, run the [CEF engineering checkpoint workflow](https://github.com/supermarsx/sortOfRemoteNG/actions/workflows/cef-engineering-checkpoint.yml)
once per Mac target with `mode=complete-sdk`, `slice_minutes=auto` and
`restore_run=0` for the first slice on image `20261215.0925.1`.
The [source and process tests](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/50553034783)
and [Python package verification](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/50553963215)
cover the hosted build environment. Resume only from a successfully sealed
checkpoint with matching source, producer, toolchain and observed image.

The following December 11 runs are historical and cannot resume on this image.

| Target                 | `restore_run`                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `x86_64-apple-darwin`  | [48658819424](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/48658819424) |
| `aarch64-apple-darwin` | [48656281368](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/48656281368) |

Both runs sealed on hosted image `20260824.0482.1`. An earlier
[Intel restore](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/48656326687)
correctly refused a different hosted image. Do not reuse the checkpoint if the
runner image, source or toolchain inputs no longer match, or if the sealed assets
are unavailable. After reviewing the current inputs, use `restore_run=0` for
a fresh build. Even a completed SDK still needs native acceptance.

### Windows ARM64 checkpoint failure

The [December 11 producer run](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/48661332161)
reported `FULL_SDK_CONTROL_ENGINE_CHILD_JOIN`. The retained checkpoint-seal
stderr shows that the compile slice reached sealing, the inventory walked about
1.2 million entries, and the archive failed at `pack` with
`CheckpointError:source-changed`. The run did not produce a resumable checkpoint
or a complete SDK. The generic error does not say whether path metadata, an
opened handle, generated inputs or an inventory recheck differed.

The Windows-only diagnostic now reports which inventory check failed while
preserving rejection of changed files. The [December 19 run](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/50547492521)
sealed a checkpoint on Windows image `20261213.340.1`. The
[restore run](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/50562077735)
restored it and failed during compilation. Six Dawn DXC translation units
could not find `dia2.h` under `custom-vs/DIA SDK/include`.

The [MSVC inventory](https://github.com/supermarsx/sortOfRemoteNG/actions/runs/50577585367)
provided the installed DIA header sizes and SHA-256 hashes. The engine stages
the three pinned headers before the Clang probe and checks them again in
subsequent phases. Start with `restore_run=0` after this change. The earlier
checkpoint lacks those inputs. Resume only from a new successful seal with
the same producer, image and source identity.

## Local validation

`npm run browser:runtime:test` runs synthetic producer/download/selection
regression tests. These tests do not compile or launch CEF, prove hosted CI, or
approve production browser admission. The native package and TLS acceptance
workflows remain separate gates.
