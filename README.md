# murrli-releases

The public half of Murrli's release pipeline: the releases installed copies download from, and the workflow that signs a
stable one.

Murrli's source is private. An updater that is not signed in to GitHub can download from a public repository and from
nothing else, so the app and its update manifest live here.

## What is published

| Tag               | Contents                                                                         |
| ----------------- | -------------------------------------------------------------------------------- |
| `vX.Y.Z` (stable) | `Murrli-macos-arm64-cef.zip`, `Murrli.app.tar.gz` + `.sig`, `latest.json`        |
| `dev`             | `latest.json` only — the rolling pointer the dev channel's installed copies read |
| `dev-X.Y.Z-dev.N` | that dev build's own `Murrli.app.tar.gz` + `.sig` + `latest.json`                |

The names are binaries, not source: the code, the tests and the build live in `erixpo/murrli`.

## How a stable release is signed

`.github/workflows/stable-release.yml` runs here rather than in the source repository, for one reason: a required
reviewer on a protected environment — the control that stops one account using the production updater key alone — is
available on a public repository and not on the plan the source repository is on. The key therefore sits here, in the
`release-stable` environment, and nowhere else.

1. The source repository builds the app, leaves it **unsigned** on a draft release here, and dispatches `stable-release`
   with the version, the tag, the digest of the app zip, the engine commit, the source commit and the source run.
2. The `check` job — no secrets, no approval — validates every field of that payload against an allowlist, requires the
   draft to exist and to name the run, requires the version to be above the published `latest.json`, and refuses a run
   whose release already shipped.
3. The `sign` job waits for an approval on `release-stable`. Nothing runs before it.
4. It proves the dispatch against the source repository's API, with a read-only token: the run exists, is
   `.github/workflows/release.yml`, was a push of the tag, succeeded, and built the commit the tag points at; that commit
   pins the engine the handoff names; the run's `murrli-app` artifact hashes to the dispatched digest; the draft's copy is
   byte-identical; and the Developer ID entitlements come from that commit.
5. It signs the app with the Developer ID, notarises and staples it, makes the updater archive, signs that with the
   production updater key, and verifies the signature against the committed public key (`expected-pubkey.txt`).
6. It fills the draft, verifies the uploaded manifest and archive by downloading them again, reveals the release, and
   verifies the public URLs once more. If that last check disagrees, the release is withdrawn to a draft again.

It never builds, never runs `npm ci`, and never touches the source repository. A re-run of an interrupted release reuses
the draft and replaces the assets it had written.

There is deliberately no `workflow_dispatch` trigger: a signing run is only ever the consequence of a source run.

## What is in `scripts/`

`handoff-guard.mjs`, `verify-updater-artifact.mjs`, `check-app-version.mjs`, `verify-published-update.mjs`, and the CEF
signing helper (`sign-macos-cef.mjs`, `cef-pane-macos.mjs`, `main-module.mjs`) are byte-identical copies from
`erixpo/murrli`. They are copied rather than fetched because this repository is public and the source repository is not:
fetching them at release time would let whatever runs here execute code from a repository it cannot read, which is not a
check.

Their SHA-256 digests are written into `stable-release.yml`, and both jobs verify them before loading anything. A token
with `Contents: write` can rewrite these files, but it cannot rewrite the workflow that pins them — that needs the
`Workflows` permission, which the release token must never be granted. So the scripts a signing run executes are the ones
this file names, whatever else happened to the branch. When one of these changes in `erixpo/murrli`, change it here and
update its digest in the same commit.

The entitlement files a stable build is signed with are **not** kept here: the signing job reads them from the released
commit, so the app is always signed with the entitlements it was built with.

## Environment secrets

`release-stable` (required reviewers: you) holds:

- `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — the production updater key.
- `APPLE_CERTIFICATE_P12_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8_BASE64`, `APPLE_API_KEY_ID`,
  `APPLE_API_ISSUER_ID`, `APPLE_SIGNING_IDENTITY` — the Developer ID and the notary key.
- `SOURCE_REPO_TOKEN` — fine-grained, `erixpo/murrli` only, `Contents: read` and `Actions: read`. It exists so the
  signing job can prove provenance instead of trusting the dispatch, and it grants nothing else.

The source repository needs one token that may write releases here (`MURRLI_RELEASES_TOKEN`, `Contents: read and write`,
no `Workflows` permission), and nothing else.
