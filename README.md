<p align="center">
  <a href="https://github.com/isac322/herdr-keep">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/brand/social/readme-banner-dark.svg">
      <img src="assets/brand/social/readme-banner-light.svg" alt="herdr-keep — An inbox for your coding agents in Herdr." width="640">
    </picture>
  </a>
</p>

# herdr-keep

Persistent workspace state daemon (`herdr-keepd`), schema-versioned single-connection SDK (`KeepClient`), light/dark themes, session hooks, and 26 workspace mods (`keep-*`) for [Herdr](https://herdr.dev) (`0.1.17+`) across **macOS and Linux** (plus best-effort **Windows `x86_64`** support with lower maintenance priority).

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
- If a remote machine in Herdr does not have `herdr-keepd` installed yet, the banner and **Settings → Machines** flag it (`Not installed`) with a copyable remote install prompt.

### Android App

[Herdr Keep for Android](android/README.md) shows the same threads and live terminals on your phone over SSH. It is released separately, under `android-v*` tags.

## Manual Install

### Standard (macOS & Linux — no Nix or Rust required)

`scripts/install.py` downloads the verified prebuilt `herdr-keepd` binary for your platform from [GitHub Releases](https://github.com/isac322/herdr-keep/releases) (`SHA256SUMS.txt` + `version --json` verified; Linux releases publish both `-gnu` archives and static `musl` archives), falling back to local `cargo build --release` or the POSIX shell hook script (`bin/herdr-hook-json.sh`). Windows (`x86_64`) prebuilt tarballs are also published on a best-effort basis using native Named Pipe IPC.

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

- **`herdr-keepd` daemon (`server/`)** — Standalone Rust binary shared by server and client, owning the local SQLite WAL store (`state.db`), file/git/PR workers, session hooks (`herdr-keepd hook <agent>`), and SSH remote hub (`herdr-keepd connect`). Exposes a loopback TCP NDJSON listener on `127.0.0.1:<port>` with WebSocket fallback (`ws://127.0.0.1:<port>/ws`, advertised via `~/.local/state/herdr-keepd/<session>/ws.json`) and local IPC (`daemon.sock` Unix socket on macOS/Linux, `\\.\pipe\herdr-keepd-...` Named Pipe on Windows), with opt-in OpenTelemetry trace export (`HERDR_KEEPD_OTEL_JSONL` / OTLP HTTP).
- **Schema-versioned protocol (`protocol/schema_version.json`, `src/keep_client.ts`)** — Every client bakes in one `CLIENT_SCHEMA_VERSION` without backwards-compatibility branches; every server bakes in `[min_schema_version..=max_schema_version]`. Frame 1 negotiates schema and auth (`hello`/`welcome` or `hello_error`), while peer tunnels negotiate `min(local.max, remote.max)`. See [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **UI skin & mods (`mods/keep-*`, `src/keep_core.ts`, `layouts/keep.json`, `themes/`)** — Pure reactive TypeScript presentation layer (compiled with `bun run build` into prebuilt JS tarballs) reading/writing state via `KeepClient` and keeping only local view preferences in `<app-home>/keep-local-prefs.json`.
- **Installer & Release Artifacts (`scripts/install.py`, `.github/workflows/release.yml`, `flake.nix`)** — Distributes `herdr-keep-client.tar.gz` alongside LTO (`lto = true`) native daemon archives (`herdr-keepd-macos-{aarch64,x86_64}.tar.gz`, static musl `herdr-keepd-linux-{x86_64,aarch64}.tar.gz`, glibc `herdr-keepd-linux-{x86_64,aarch64}-gnu.tar.gz`, and best-effort `herdr-keepd-windows-x86_64.tar.gz`).

## Installer Flags (`scripts/install.py`)

- `--app-home PATH`: Override Herdr config directory (default: `$HERDR_APP_HOME` or `~/.config/herdr-app`)
- `--platform {auto,macos,linux,windows}`: Keymap target platform (default: `auto`)
- `--no-keys`: Skip merging `keys.json`
- `--no-programs`: Skip merging `programs.json`
- `--no-native`: Skip downloading and compiling `herdr-keepd` (uses POSIX `bin/herdr-hook-json.sh` hook fallback)
- `--prebuilt-bin PATH`: Install a local `herdr-keepd` binary directly
- `--no-download`: Skip GitHub Release downloads and fall back directly to local `cargo build --release`
- `--release-repo OWNER/REPO`: Override GitHub repo for prebuilt release downloads (default: `isac322/herdr-keep`)
- `--release-tag TAG`: Override release tag to fetch (default: `v<server.release_version>`)
- `--release-base-url URL`: Override base URL for prebuilt release downloads and `SHA256SUMS.txt`
- `--use-path-daemon`: Resolve `herdr-keepd` from `PATH` / Nix profile instead of copying into `<app-home>/bin`
- `--verify-daemon-bin`: Verify installed or resolved `herdr-keepd` version and schema compatibility, failing on mismatch
- `--skip-daemon-schema-check`: Skip daemon client-schema compatibility range verification
- `--gemini-hooks {auto,on,off}`: Install `~/.gemini/config/hooks.json` integration (`auto` enables only for default `app-home` when Gemini/agy is detected)
- `--agent-hooks {auto,on,off}`: Install hooks in the Copilot, Grok, Gemini CLI and Cursor configs under your home folder (`auto` covers only the CLIs it finds, and only for the default `app-home`; `on` covers all four; `off` removes them)
- `--git-hooks {on,off}`: Manage the `pre-push` hook (`<app-home>/git/herdr-keep.gitconfig`), the Codex override, and the omp extension (`<app-home>/git/herdr-keep-omp.ts`) that load it (`on` by default; `off` removes all three)
- `--daemon-only`: Install/configure only `herdr-keepd` and agent hooks (for headless `herdr-core` servers)
- `--start-daemon`: Start/restart `herdr-keepd serve --daemon`
- `--no-restart-daemon`: Do not auto-restart an already-running daemon after installing (for `launchd`/`systemd`-managed daemons)
- `--no-check`: Skip running `herdr-app check` on installed mods
- `--reset-layout-state`: Clear cached `layouts/.state/keep.json` before activating
- `--activate`: Switch the running Herdr window to the `keep` layout
- `--qa-bridge`: Install mods built with the optional QA/test UI bridge (source checkout only)

## Verify Tests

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
bun test tests/ui
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_e2e_daemon.mjs
HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_install_fallback.mjs
python3 -m unittest tests/test_install_py.py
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

[MIT](LICENSE). The bundled Geist font files in `src/fonts` are under the [SIL Open Font License 1.1](src/fonts/OFL.txt).
