---
name: herdr-keep-release
description: >-
  Cut a herdr-keep release: bump all 6 synchronized version locations, run the full Rust/JS/Python
  and real-GUI verification gate, create an annotated tag, and monitor release.yml safely.
---

# `herdr-keep` Release Workflow

This covers the desktop client and daemon (`vX.Y.Z`). Keep for Android has its own version line and `android-vX.Y.Z` tags: use [herdr-keep-android-release](../herdr-keep-android-release/SKILL.md), and do not bump `android/` here.

## 1. Synchronize All 6 Version Locations (`X.Y.Z`)
1. `manifest.json` -> `"version": "X.Y.Z"`
2. `protocol/schema_version.json` -> `client.release_version` & `server.release_version`
3. `server/Cargo.toml` -> `[package].version = "X.Y.Z"`
4. `server/Cargo.lock` -> update via `cargo check --manifest-path server/Cargo.toml`
5. `src/keep_schema_version.ts` -> `CLIENT_RELEASE_VERSION = "X.Y.Z"` (written by `bun run build` from step 2)
6. `scripts/install.py` -> fallback default version strings (`ledger["version"]`, `server_rel`)

Run `bun run build && python3 scripts/check_parity.py` to verify version, schema, mod count (**26**), and settings key parity.

## 2. Full Local Verification Gate
Run `./scripts/verify.sh` and confirm `--release --no-default-features` excludes both `ui` and `--ui-bridge` (`ui-bridge` excluded from production binaries):
```bash
./scripts/verify.sh
cargo build --manifest-path server/Cargo.toml --release --locked --no-default-features
! server/target/release/herdr-keepd ui --help >/dev/null 2>&1
! server/target/release/herdr-keepd serve --help | grep -q -- "--ui-bridge"
```
Also run `herdr-app check` across all **26** installed mods (via `herdr-keep-real-gui-qa` if headless) **plus** isolated real-GUI QA whenever UI or daemon behavior changed.

## 3. Annotated Tag & Release Monitoring
Always pass `-m` on tag creation (`core.editor=false`) and `GH_PAGER=cat < /dev/null` with `gh`:
```bash
git add manifest.json protocol/schema_version.json server/Cargo.toml server/Cargo.lock src/keep_schema_version.ts scripts/install.py
git commit -m "chore: bump version to vX.Y.Z"
git tag -m "Release vX.Y.Z" vX.Y.Z
git push origin main vX.Y.Z
GH_PAGER=cat gh run list --repo isac322/herdr-keep --workflow release.yml --limit 5 < /dev/null
GH_PAGER=cat gh run watch <run-id> --repo isac322/herdr-keep --exit-status < /dev/null
GH_PAGER=cat gh release view vX.Y.Z --repo isac322/herdr-keep --json tagName,assets < /dev/null
```
Verify `verify`, `build-daemon` matrix, `package-client`, `release`, and `SHA256SUMS.txt` assets succeed.
