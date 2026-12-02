---
name: herdr-keep-release
description: >-
  Cut a herdr-keep release: bump all 6 synchronized version locations, run the full Rust/JS/Python
  and real-GUI verification gate, create an annotated tag, monitor release.yml safely, and update
  /etc/nix-darwin/pkgs/release-snapshots.json without switching or pushing Nix config.
---

# `herdr-keep` Release Workflow

## 1. Synchronize All 6 Version Parity Locations

When bumping to version `X.Y.Z`, update every one of these 6 files together:

1. `manifest.json` -> `"version": "X.Y.Z"`
2. `protocol/schema_version.json` -> `client.release_version` and `server.release_version` (`"X.Y.Z"`)
3. `server/Cargo.toml` -> `[package].version = "X.Y.Z"`
4. `server/Cargo.lock` -> sync via `cargo check --manifest-path server/Cargo.toml`
5. `src/keep_schema_version.ts` (and rebuilt `dist/src/keep_schema_version.js`) -> `export const CLIENT_RELEASE_VERSION = "X.Y.Z";`
6. `scripts/install.py` -> fallback default strings (`rel_v`, `ledger["version"]`, `server_rel`)

Verify version/schema parity (same assertion CI runs in `.github/workflows/release.yml`, plus `install.py` check):

```bash
bun run build
python3 - <<'PY'
import json, pathlib, re
schema = json.loads(pathlib.Path("protocol/schema_version.json").read_text())
manifest = json.loads(pathlib.Path("manifest.json").read_text())
cargo = pathlib.Path("server/Cargo.toml").read_text()
ts_ver = pathlib.Path("src/keep_schema_version.ts").read_text()
js_ver = pathlib.Path("dist/src/keep_schema_version.js").read_text()
v1_schema = json.loads(pathlib.Path("protocol/v1.schema.json").read_text())
install_py = pathlib.Path("scripts/install.py").read_text()
rel = schema["client"]["release_version"]
assert rel == schema["server"]["release_version"], "client/server release_version mismatch"
assert manifest["version"] == rel, "manifest version mismatch"
assert manifest["clientSchemaVersion"] == schema["client"]["schema_version"], "manifest clientSchemaVersion mismatch"
m = re.search(r'^version\s*=\s*"([^"]+)"', cargo, re.M)
assert m and m.group(1) == schema["server"]["release_version"], "Cargo.toml version mismatch"
for src in (ts_ver, js_ver):
    assert f'CLIENT_SCHEMA_VERSION = {schema["client"]["schema_version"]}' in src
    assert f'CLIENT_RELEASE_VERSION = "{rel}"' in src
assert v1_schema.get("$schema"), "protocol/v1.schema.json missing $schema"
assert install_py.count(f'"{rel}"') >= 3, "scripts/install.py missing updated fallback version"
print("Version & schema parity OK:", schema)
PY
```

## 2. Run Full Local Verification Gate

Run all checks sequentially or cleanly before tagging:

```bash
cargo fmt --manifest-path server/Cargo.toml -- --check
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
bun run check:biome
bun check
bun run build
python3 -m py_compile scripts/install.py scripts/uninstall.py src/generate_icons.py
for f in bin/*.sh; do sh -n "$f"; done
cargo test --manifest-path server/Cargo.toml --locked
cargo build --manifest-path server/Cargo.toml --locked
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_ui_interactions.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_e2e_daemon.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_install_fallback.mjs
python3 -m unittest tests/test_install_py.py
```

- Confirm `tests/test_ui_interactions.mjs` reports **0 leaked handles**.
- Run `herdr-app check` across all 18 installed mods (in container via `herdr-keep-real-gui-qa` if on macOS/headless CI, or natively where `herdr-app` is installed) plus isolated real-GUI QA whenever UI or daemon behavior changed.

## 3. Commit, Annotated Tag & Push

Because annotated tag config in this environment fails if git opens an empty editor (`core.editor=false`), **always pass `-m`**:

```bash
git add manifest.json protocol/schema_version.json server/Cargo.toml server/Cargo.lock src/keep_schema_version.ts scripts/install.py
git commit -m "chore: bump version to vX.Y.Z"
git tag -m "Release vX.Y.Z" vX.Y.Z
git push origin main vX.Y.Z
```

## 4. Monitor GitHub Actions (`release.yml`) Without Pager Stalls

Always pass `GH_PAGER=cat` and `< /dev/null` to `gh` in non-interactive shells:

```bash
GH_PAGER=cat gh run list --repo isac322/herdr-keep --workflow release.yml --limit 5 < /dev/null
GH_PAGER=cat gh run watch <run-id> --repo isac322/herdr-keep --exit-status < /dev/null
GH_PAGER=cat gh release view vX.Y.Z --repo isac322/herdr-keep --json tagName,assets < /dev/null
```

Verify that all workflow jobs (`verify`, `build-daemon` matrix, `package-client`, `release`) succeeded and `SHA256SUMS.txt` alongside all tarballs is attached.

## 5. Update `/etc/nix-darwin/pkgs/release-snapshots.json`

Once the GitHub Release is live with SHA-256 digests:

1. Update `herdrKeep` in `/etc/nix-darwin/pkgs/release-snapshots.json`:
   - `tag_name`: `"vX.Y.Z"`
   - `assets`: update URLs and `sha256:<hex>` digests for:
     - `herdr-keep-client.tar.gz`
     - `herdr-keepd-macos-aarch64.tar.gz`
     - `herdr-keepd-linux-aarch64.tar.gz`
     - `herdr-keepd-linux-x86_64.tar.gz`
2. Verify evaluation and build without switching:
   ```bash
   nix build /etc/nix-darwin#herdr-keepd /etc/nix-darwin#herdr-keep-client --no-link
   ```
   (Notice `/etc/nix-darwin/pkgs/release-snapshots/update.py` also supports regenerating the `herdrKeep` snapshot block directly from GitHub Releases.)
3. **Never** run `darwin-rebuild switch` and **never** commit or push `/etc/nix-darwin` unless the user explicitly asks.
