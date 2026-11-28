# herdr-keep

Persistent workspace state daemon (`herdr-keepd`), schema-versioned single-WebSocket SDK (`KeepClient`), light/dark themes, session hooks, and 17 workspace mods (`keep-*`) for [Herdr](https://herdr.dev) (`0.1.17+`) across **macOS and Linux**.

## Architecture

- **`herdr-keepd` daemon (`server/`)** — Standalone Rust sidecar owning the SQLite WAL state DB (`state.db`), file/git/PR workers, session hooks (`herdr-keepd hook <agent>`), and SSH remote hub (`herdr-keepd connect`). Exposes a local WebSocket server (`ws://127.0.0.1:<port>/ws`, advertised via `~/.local/state/herdr-keepd/<session>/ws.json`) and a Unix socket (`daemon.sock`), with opt-in OpenTelemetry trace export (`HERDR_KEEPD_OTEL_JSONL` / OTLP HTTP).
- **Schema-versioned single WebSocket (`protocol/schema_version.json`, `src/keep_client.js`)** — Every client bakes in one `CLIENT_SCHEMA_VERSION` without backwards-compatibility branches; every server bakes in a supported `[min_schema_version..=max_schema_version]` range. Frame 1 MUST negotiate schema and auth (`hello`/`welcome`, or close with `server_too_old` / `client_too_old` / `unauthorized` / `handshake_required`). Clients refuse servers whose max schema is lower than the client's schema.
- **UI skin & mods (`mods/keep-*`, `src/keep_core.js`, `layouts/keep.json`, `themes/`)** — Pure reactive presentation layer reading/writing core state through `KeepClient` and storing only local view preferences in `<app-home>/keep-local-prefs.json`. Any Herdr layout, mod, or CLI can connect directly via `KeepClient`.
- **Nix Flake (`flake.nix`) & GitHub Releases (`.github/workflows/release.yml`)** — Splits server/daemon native binaries (`herdr-keepd-macos-aarch64.tar.gz`, `herdr-keepd-macos-x86_64.tar.gz`, `herdr-keepd-linux-x86_64.tar.gz`, `herdr-keepd-linux-aarch64.tar.gz`, built with fat LTO + musl static linking on Linux) from the platform-independent GUI bundle (`herdr-keep-client.tar.gz`). `scripts/install.py` uses a 3-tier daemon install strategy: (1) verified prebuilt GitHub Release download (`SHA256SUMS.txt` + `version --json` check), (2) local `cargo build --release` fallback, and (3) POSIX shell hook fallback (`bin/herdr-hook-json.sh`).

## Server Install (`herdr-core` Host — Nix)

Only `herdr-keepd` and agent session hooks are required on the server running `herdr-core`:

```bash
# Declarative install via Nix Flake profile
nix profile add github:isac322/herdr-keep#herdr-keepd

# Configure Claude / Antigravity hooks to call PATH herdr-keepd and start daemon
nix run github:isac322/herdr-keep#install-client -- --daemon-only --use-path-daemon --start-daemon
```

Or enable the Home Manager module (`inputs.herdr-keep.homeManagerModules.herdr-keepd`) with `services.herdr-keepd.enable = true;`.

## Client Install (`herdr-app` Host — Nix)

On the client machine running the Herdr GUI:

```bash
# 1. Install herdr-keepd onto PATH (needed for local sidecar + SSH peer tunnel)
nix profile add github:isac322/herdr-keep#herdr-keepd

# 2. Install the 17 keep-* mods, layout, themes, keybindings, hooks, and start local daemon
nix run github:isac322/herdr-keep#install-client -- --use-path-daemon --reset-layout-state --activate --start-daemon
```

Useful installer flags (`scripts/install.py`):

- `--daemon-only`: Install/configure only `herdr-keepd` + hooks (for headless `herdr-core` servers)
- `--use-path-daemon`: Resolve `herdr-keepd` from `PATH` / Nix profile instead of copying into `<app-home>/bin`
- `--prebuilt-bin PATH`: Install a prebuilt `herdr-keepd` release binary instead of downloading or compiling
- `--no-download`: Skip downloading prebuilt `herdr-keepd` from GitHub Releases and fall back directly to local `cargo build --release`
- `--release-repo OWNER/REPO`: Override the GitHub repository for prebuilt release downloads (default: `isac322/herdr-keep`)
- `--release-tag TAG`: Override the release tag to fetch (default: `v<server.release_version>` from `protocol/schema_version.json`)
- `--no-native`: Skip both downloading and compiling `herdr-keepd` (falls back directly to `bin/herdr-hook-json.sh`)
- `--app-home PATH`: Target Herdr config directory (defaults to `$HERDR_APP_HOME` or `~/.config/herdr-app`)
- `--reset-layout-state`: Clear cached `layouts/.state/keep.json` before activating
- `--activate`: Switch the running Herdr window to the `keep` layout
- `--start-daemon`: Start/restart `herdr-keepd serve --daemon`

## Verify Tests

```bash
cargo test --manifest-path server/Cargo.toml
cargo build --release --manifest-path server/Cargo.toml
node tests/test_keep_core.mjs
node tests/test_ui_interactions.mjs
node tests/test_e2e_daemon.mjs
node tests/test_install_fallback.mjs
```

## Uninstall

```bash
python3 scripts/uninstall.py
```

## License

[MIT](LICENSE)
