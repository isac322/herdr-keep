---
name: herdr-keep-android-release
description: >-
  Release Herdr Keep for Android: bump versionName/versionCode, dry-run and verify the signed APK, push an
  android-vX.Y.Z tag, and check the published release. Not for desktop herdr-keep releases (vX.Y.Z).
---

# Herdr Keep for Android Release

Android and desktop have separate version lines. This one is `versionName` and `versionCode` in `android/app/build.gradle.kts`, with tags `android-vX.Y.Z`. Never touch the 6 desktop version locations here, and never push a `vX.Y.Z` tag for an Android release (that is [herdr-keep-release](../herdr-keep-release/SKILL.md)).

## Signing environment (once)

Create the GitHub environment `android-release` and restrict its deployments to the tag pattern `android-v*` and the branch `main`. Put everything below in that environment, not in repository secrets, which any workflow job could read:

| Kind | Name | Value |
|---|---|---|
| Secret | `KEEP_KEYSTORE_BASE64` | the release keystore, base64-encoded |
| Secret | `KEEP_KEYSTORE_PASSWORD`, `KEEP_KEY_ALIAS`, `KEEP_KEY_PASSWORD` | its signing inputs |
| Variable | `KEEP_CERT_SHA256` | SHA-256 of the signing certificate (hex; colons and case are ignored) |

The build job gets no secrets and produces an unsigned APK. Only the signing job uses the environment. It receives that APK and must never check out or run repository code.

Only the owner sets these. Take the certificate digest from an APK that users already have, not from the keystore about to be uploaded: `apksigner verify --print-certs keep-android-X.Y.Z.apk`. If the key is lost or changed, installed apps cannot update.

## Steps

1. Read everything merged since the previous tag: `git log --oneline android-vPREV..origin/main -- android src/icons protocol`.
2. In one pull request, set `versionName` to the new `X.Y.Z` and raise `versionCode` by at least 1. It must be greater than in every other Android tag.
3. Run the release tier of [herdr-keep-android-qa](../herdr-keep-android-qa/SKILL.md), including an update over the previous published APK. Stop and report if anything regressed.
4. After the merge, do a dry run. It runs the same version, signing and certificate checks and uploads the APK as a workflow artifact, but publishes nothing:

   ```bash
   gh workflow run android-release.yml --repo isac322/herdr-keep --ref main
   ```

5. Install that artifact on the emulator over the previous version and open a thread.
6. Tag the merged commit:

   ```bash
   git tag -m "Herdr Keep for Android X.Y.Z" android-vX.Y.Z <merged-commit>
   git push origin android-vX.Y.Z
   GH_PAGER=cat gh run list --repo isac322/herdr-keep --workflow android-release.yml --limit 3 < /dev/null
   ```

7. Verify what was published:

   ```bash
   GH_PAGER=cat gh release view android-vX.Y.Z --repo isac322/herdr-keep --json name,assets,body < /dev/null
   gh api repos/isac322/herdr-keep/releases/latest --jq .tag_name   # must be a desktop vX.Y.Z
   ```

   Download the APK and its `.sha256`, run `sha256sum -c`, and compare `apksigner verify --print-certs` with `KEEP_CERT_SHA256`.

Android releases must never become "latest": the desktop installers download from `releases/latest/download`. If one does, run `gh release edit vX.Y.Z --latest` on the newest desktop release immediately.

## If the workflow fails

- **Tag does not match, or versionCode is too low:** nothing was published. Fix it in a pull request. Moving a pushed tag needs the owner's approval.
- **A secret or variable is not set:** the owner adds it to the `android-release` environment, then re-run the job.
- **Certificate mismatch:** do not change `KEEP_CERT_SHA256` to make it pass. Find out why the keystore differs.
