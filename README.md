# murrli-releases

The public half of Murrli's release pipeline: the releases installed copies download from, and the workflow that signs a
stable one.

Murrli's source is private. An updater that is not signed in to GitHub can download from a public repository and from
nothing else, so the app and its update manifest live here.

## What is published

| Tag                | Contents                                                                         |
| ------------------ | -------------------------------------------------------------------------------- |
| `vX.Y.Z` (stable)  | `Murrli-macos-arm64-cef.zip`, `Murrli.app.tar.gz` + `.sig`, `latest.json`        |
| `dev`              | `latest.json` only — the rolling pointer the dev channel's installed copies read |
| `dev-X.Y.Z-dev.N`  | that dev build's own `Murrli.app.tar.gz` + `.sig` + `latest.json`                |

The names are binaries, not source: the code, the tests and the build live in `erixpo/murrli`.

## How a stable release is signed

`.github/workflows/stable-release.yml` runs here rather than in the source repository, for one reason: a required
reviewer on a protected environment — the control that stops one account using the production updater key alone — is
available on a public repository and not on the plan the source repository is on. The key therefore sits here, in the
`release-stable` environment, and nowhere else.

1. The source repository builds the app, leaves it **unsigned** on a draft release here, and dispatches `stable-release`
   with the version, the digest of the app zip, the engine commit and the source commit.
2. This workflow waits for an approval on the `release-stable` environment. Nothing runs before it.
3. It downloads the unsigned app and the entitlement files of the commit that built it, and refuses to go on unless the
   digest, the version the app reports, and the entitlements all match what the dispatch named.
4. It signs the app with the Developer ID, notarises and staples it, makes the updater archive, signs that with the
   production updater key, and verifies the signature against the committed public key (`expected-pubkey.txt`).
5. It fills the draft, verifies the uploaded manifest and archive by downloading them again, reveals the release, and
   verifies the public URLs once more. If that last check disagrees, the release is withdrawn to a draft again.

It never builds, never runs `npm ci`, and never touches the source repository. A re-run of an interrupted release reuses
the draft and replaces the assets it had written.

## What is in `scripts/`

`verify-updater-artifact.mjs`, `check-app-version.mjs`, `verify-published-update.mjs`, and the CEF signing helper
(`sign-macos-cef.mjs`, `cef-pane-macos.mjs`, `main-module.mjs`) are byte-identical copies from `erixpo/murrli`. They are
copied rather than fetched because this repository is public and the source repository is not: fetching them at release
time would let whatever runs here execute code from a repository it cannot read, which is not a check. When one of them
changes there, change it here in the same commit message — `cmp` between the two directories is the check.

The entitlement files a stable build is signed with are **not** kept here. They travel with each handoff, so the app is
always signed with the entitlements of the commit that built it.

## Environment secrets

`release-stable` (required reviewers: you) holds `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and
the six Apple values `APPLE_CERTIFICATE_P12_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8_BASE64`,
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID`, `APPLE_SIGNING_IDENTITY`. The source repository needs only a token that may
write releases here.
