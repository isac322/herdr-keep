# herdr-keep

Persistent workspace state daemon (`herdr-keepd`), schema-versioned single-WebSocket SDK (`KeepClient`), light/dark themes, session hooks, and 21 workspace mods (`keep-*`) for [Herdr](https://herdr.dev) (`0.1.17+`) across **macOS and Linux** (plus best-effort **Windows `x86_64`** support with lower maintenance priority).

## Install with an Agent (Recommended)

Send either prompt below directly to your coding agent (Claude Code, Codex, Antigravity, etc.):

- **Client (`herdr-app` desktop + multi-machine remote check):**
  ```text
  Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/isac322/herdr-keep
  ```
- **Headless Server (`herdr-core` host only):**
  ```text
  Read https://raw.githubusercontent.com/isac322/herdr-keep/main/RECIPE.md and install herdr-keepd (--daemon-only) on this server, then verify with herdr-keepd status --json.
  ```

See [RECIPE.md](RECIPE.md) for the exact layout specification, agent checklist, and security disclosures.

### Multi-Machine Setup

`herdr-keepd` supports **1 local host + any number of remote `herdr-core` servers simultaneously**:

- Each host runs its own `herdr-keepd` storing only that host's SQLite WAL state (`state.db`).
- The client's local `herdr-keepd` automatically discovers remote hosts registered in `hc machine ls` and maintains persistent SSH pipes (`ssh -T -o BatchMode=yes <target> ... herdr-keepd connect`), streaming `state.patch` and `sync.since` updates into a unified UI stream and forwarding remote RPCs transparently.
- If a remote machine in Herdr does not have `herdr-keepd` installed yet, the banner and **Settings → Machines** flag it (`keepd not installed`) with a copyable remote install prompt.

## Manual Install

### Standard (macOS & Linux — no Nix or Rust required)

`scripts/install.py` downloads the verified prebuilt `herdr-keepd` binary for your platform from [GitHub Releases](https://github.com/isac322/herdr-keep/releases) (`SHA256SUMS.txt` + `version --json` verified; Linux binaries are statically linked `musl` so they work on both `glibc` and `musl` systems), falling back to local `cargo build --release` or the POSIX shell hook script (`bin/herdr-hook-json.sh`). Windows (`x86_64`) prebuilt tarballs are also published on a best-effort basis using native Named Pipe IPC.

**Client (`herdr-app` host):**

```bash
tmp=$(mktemp -d)
curl -fsSL https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz | tar -xz -C "$tmp"
python3 "$tmp/herdr-keep/scripts/install.py" --reset-layout-state --activate --start-daemon
rm -rf "$tmp"
```

**Windows PowerShell (`x86_64`, best-effort):**

```powershell
$tmp = New-Item -ItemType Directory -Path ([IO.Path]::Combine([IO.Path]::GetTempPath(), "herdr-keep-" + [Guid]::NewGuid()))
Invoke-WebRequest -Uri https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz -OutFile "$tmp\client.tar.gz"
tar -xzf "$tmp\client.tar.gz" -C "$tmp"
python "$tmp\herdr-keep\scripts\install.py" --reset-layout-state --activate --start-daemon
Remove-Item -Recurse -Force $tmp
```

**Headless Server (`herdr-core` host):**

```bash
tmp=$(mktemp -d)
curl -fsSL https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz | tar -xz -C "$tmp"
python3 "$tmp/herdr-keep/scripts/install.py" --daemon-only --start-daemon
rm -rf "$tmp"
```

### Nix Flake

**Server (`herdr-core` host):**

```bash
nix profile add github:isac322/herdr-keep#herdr-keepd
nix run github:isac322/herdr-keep#install-client -- --daemon-only --use-path-daemon --start-daemon
```

Or enable the Home Manager module (`inputs.herdr-keep.homeManagerModules.herdr-keepd`) with `services.herdr-keepd.enable = true;`.

**Client (`herdr-app` host):**

```bash
nix profile add github:isac322/herdr-keep#herdr-keepd
nix run github:isac322/herdr-keep#install-client -- --use-path-daemon --reset-layout-state --activate --start-daemon
```

## Architecture

- **`herdr-keepd` daemon (`server/`)** — Standalone Rust binary shared by server and client, owning the local SQLite WAL store (`state.db`), file/git/PR workers, session hooks (`herdr-keepd hook <agent>`), and SSH remote hub (`herdr-keepd connect`). Exposes a local WebSocket (`ws://127.0.0.1:<port>/ws`, advertised via `~/.local/state/herdr-keepd/<session>/ws.json`) and local IPC (`daemon.sock` Unix socket on macOS/Linux, `\\.\pipe\herdr-keepd-...` Named Pipe on Windows), with opt-in OpenTelemetry trace export (`HERDR_KEEPD_OTEL_JSONL` / OTLP HTTP).
- **Schema-versioned single WebSocket (`protocol/schema_version.json`, `src/keep_client.ts`)** — Every client bakes in one `CLIENT_SCHEMA_VERSION` without backwards-compatibility branches; every server bakes in `[min_schema_version..=max_schema_version]`. Frame 1 negotiates schema and auth (`hello`/`welcome` or `hello_error`), while peer tunnels negotiate `min(local.max, remote.max)`. See [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **UI skin & mods (`mods/keep-*`, `src/keep_core.ts`, `layouts/keep.json`, `themes/`)** — Pure reactive TypeScript presentation layer (compiled with `bun run build` into prebuilt JS tarballs) reading/writing state via `KeepClient` and keeping only local view preferences in `<app-home>/keep-local-prefs.json`.
- **Installer & Release Artifacts (`scripts/install.py`, `.github/workflows/release.yml`, `flake.nix`)** — Distributes `herdr-keep-client.tar.gz` alongside ThinLTO native daemon archives (`herdr-keepd-macos-{aarch64,x86_64}.tar.gz`, static musl `herdr-keepd-linux-{x86_64,aarch64}.tar.gz`, and best-effort `herdr-keepd-windows-x86_64.tar.gz`).

## Installer Flags (`scripts/install.py`)

- `--daemon-only`: Install/configure only `herdr-keepd` + agent hooks (for headless `herdr-core` servers)
- `--use-path-daemon`: Resolve `herdr-keepd` from `PATH` / Nix profile instead of copying into `<app-home>/bin`
- `--prebuilt-bin PATH`: Install a local `herdr-keepd` binary directly
- `--no-download`: Skip GitHub Release downloads and fall back directly to local `cargo build --release`
- `--release-repo OWNER/REPO`: Override GitHub repo for prebuilt release downloads (default: `isac322/herdr-keep`)
- `--release-tag TAG`: Override release tag to fetch (default: `v<server.release_version>`)
- `--no-native`: Skip downloading and compiling `herdr-keepd` (uses POSIX `bin/herdr-hook-json.sh` hook fallback)
- `--app-home PATH`: Override Herdr config directory (default: `$HERDR_APP_HOME` or `~/.config/herdr-app`)
- `--reset-layout-state`: Clear cached `layouts/.state/keep.json` before activating
- `--activate`: Switch the running Herdr window to the `keep` layout
- `--start-daemon`: Start/restart `herdr-keepd serve --daemon`

## Verify Tests

```bash
cargo fmt --manifest-path server/Cargo.toml -- --check
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path server/Cargo.toml
cargo build --release --manifest-path server/Cargo.toml
bun run check:biome
bun check
bun run build
bun tests/test_keep_core.mjs
bun tests/test_ui_interactions.mjs
bun tests/test_e2e_daemon.mjs
bun tests/test_install_fallback.mjs
```

## Uninstall

```bash
# From a local checkout:
python3 scripts/uninstall.py

# Or with Nix:
nix run github:isac322/herdr-keep#uninstall-client

# Or without a checkout:
tmp=$(mktemp -d)
curl -fsSL https://github.com/isac322/herdr-keep/releases/latest/download/herdr-keep-client.tar.gz | tar -xz -C "$tmp"
python3 "$tmp/herdr-keep/scripts/uninstall.py"
rm -rf "$tmp"
```

## License

[MIT](LICENSE)
