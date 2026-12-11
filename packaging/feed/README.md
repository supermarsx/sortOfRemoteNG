# sortOfRemoteNG Windows package feed

[Project Pages feed](https://supermarsx.github.io/sortOfRemoteNG/package-feed/) is scoped
to this repository. It reads the public stable GitHub Release, projects the
`YY.N` tag to installed version `YY.N.0`, and pins the x64 and ARM64
MSI choices to matching SHA-256 digests. It never uses the portable ZIP or
NSIS EXE as substitutes. Existing non-MSI installations should not switch
formats using this feed.

## Chocolatey

Run in elevated PowerShell with Chocolatey 2.0 or later:

~~~powershell
choco source add --name=sortofremoteng --source=https://supermarsx.github.io/sortOfRemoteNG/package-feed/chocolatey/index.json
choco search mariana.sortofremoteng --exact --source=https://supermarsx.github.io/sortOfRemoteNG/package-feed/chocolatey/index.json
choco install mariana.sortofremoteng --source=https://supermarsx.github.io/sortOfRemoteNG/package-feed/chocolatey/index.json
choco upgrade mariana.sortofremoteng --source=https://supermarsx.github.io/sortOfRemoteNG/package-feed/chocolatey/index.json
~~~

The source is refreshed by the Documentation Pages workflow after release
workflows and during scheduled reconciliation. It uses GitHub's built-in
workflow token and Pages deployment identity. No Chocolatey account, PAT,
or repository publishing key is required; this is not a Community listing.

## WinGet gateway

`worker.mjs` exposes the project's Pages catalog through read-only
[WinGet REST v1.4](https://github.com/microsoft/winget-cli-restsource/blob/main/documentation/WinGet-1.4.0.yaml).
A Git directory or static Pages URL cannot answer WinGet's POST search, so
the gateway needs a separate live HTTPS deployment. For instance, connect
this GitHub repository through [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)
once, choose `packaging/feed` as the root, and match the Worker name in
`wrangler.toml`. No client key, custom publishing token, or Microsoft
submission is involved. Upgrading the static catalog does not redeploy the
Worker. There is no live gateway endpoint claimed by this repository yet.

After deployment, verify `GET /information`, then in elevated PowerShell add
the deployment's HTTPS base URL and test discovery and upgrade on Windows:

~~~powershell
winget source add --name sortofremoteng --type Microsoft.Rest --arg https://<gateway-host>
winget search --id Mariana.sortOfRemoteNG --exact --source sortofremoteng
winget install --id Mariana.sortOfRemoteNG --exact --source sortofremoteng
winget upgrade --id Mariana.sortOfRemoteNG --exact --source sortofremoteng
~~~

## Tests

Run `python -m unittest discover -s packaging/feed` and
`node --test packaging/feed/worker.test.mjs` from the repository root.
A green protocol test is not a native WinGet install or hosted-source smoke.
