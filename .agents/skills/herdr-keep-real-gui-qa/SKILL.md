---
name: herdr-keep-real-gui-qa
description: >-
  Run isolated Linux Xvfb real-GUI QA for herdr-keep with actual herdr-app, herdr-core,
  herdr-keepd, mock agents, SSH peer tunnels, xdotool interactions, and screenshot visual inspection.
  Use before releases or when verifying GPUI layout, scroll, animations, focus, or multi-machine behavior.
---

# herdr-keep Isolated Real-GUI QA

Use this skill to test `herdr-keep` in a clean Linux Xvfb + Vulkan (`lavapipe`) Docker container running real `herdr-app`, `herdr-core` (`hc`), `herdr-keepd`, and instrumented mock agent CLIs (`codex`, `claude`, `omp`, `omo`, `agy`).

All container harness assets live in [scripts/](scripts/):
- [scripts/Dockerfile](scripts/Dockerfile)
- [scripts/qa-helper.sh](scripts/qa-helper.sh)
- [scripts/mock-agent.py](scripts/mock-agent.py)

## 1. Build the QA Image (and Optional Local Rust RC Binary)

Build from the `scripts/` directory (downloads upstream Linux binaries matching Docker `TARGETARCH`):

```bash
docker build -t herdr-keep-qa:latest .agents/skills/herdr-keep-real-gui-qa/scripts
```

Override versions if testing newer releases:

```bash
docker build \
  --build-arg HERDR_APP_VERSION=0.1.21 \
  --build-arg HERDR_CORE_VERSION=0.1.23 \
  --build-arg HERDR_KEEPD_VERSION=0.7.1 \
  -t herdr-keep-qa:latest .agents/skills/herdr-keep-real-gui-qa/scripts
```

When Rust code under `server/` changed locally on macOS/host, cross-compile or build a matching Linux `herdr-keepd` release/dev binary into a temporary path, bind-mount it into `/tmp/herdr-keepd-rc:ro`, and set `-e QA_KEEPD_BIN=/tmp/herdr-keepd-rc` instead of rebuilding the whole Docker image.

## 2. Boot & Install Inside Container

Mount the checkout read-only at `/repo`:

```bash
docker run -d --name herdr-keep-qa-1 --rm -it \
  -v "$PWD:/repo:ro" \
  herdr-keep-qa:latest sleep infinity
```

Bootstrap sample repos, `herdr-core`, `herdr-keep`, Xvfb+openbox, and `herdr-app`:

```bash
docker exec herdr-keep-qa-1 bash -lc '
  qa-helper init-repos &&
  qa-helper preseed-welcome &&
  qa-helper start-core &&
  HERDR_KEEP_UI_BRIDGE=1 qa-helper install-keep --activate --qa-bridge &&
  qa-helper start-x11 &&
  qa-helper start-app &&
  qa-helper wait-ui 20
'
```

### Critical CLI & Flag Traps

- `scripts/install.py` takes `--app-home <dir>`, **not** `--home`.
- To switch a running `herdr-app` window to the Keep layout manually, run:
  ```bash
  herdr-app do layout.switch --name keep
  ```
  (**not** `layout.use`).
- When updating only JS/TS mods in an already-bootstrapped container, rebuild `dist/` on the host (`bun run build`) first, then run:
  ```bash
  python3 /repo/scripts/install.py --app-home "$HOME/.config/herdr-app" \
    --no-native --no-restart-daemon --reset-layout-state --activate
  ```
  Notice `scripts/install.py` runs `herdr-app check` across all 23 mods automatically whenever `herdr-app` is on `PATH`. Pass `--qa-bridge` (with a debug/QA `herdr-keepd` built with `--features ui-bridge` and `HERDR_KEEP_UI_BRIDGE=1`) when driving live UI inspection/interaction.
- Never put runtime state or logs into `/repo` (mounted `:ro`); write screenshots and temp files inside the container or a dedicated scratch dir.

## 3. Multi-Machine SSH Peer QA Setup

To test `@peer` state sync, SSH `herdr-keepd connect`, per-machine settings isolation, and remote unload/resume:

1. Create an isolated Docker bridge network:
   ```bash
   docker network create herdr-qa-net
   ```
2. Start a peer container (`qa-peer`) on that network and launch `sshd` + `herdr-core`:
   ```bash
   docker run -d --name qa-peer --network herdr-qa-net --rm -it herdr-keep-qa:latest sleep infinity
   docker exec qa-peer bash -lc 'sudo qa-helper start-sshd && qa-helper init-repos && qa-helper start-core'
   ```
   Test both peer states explicitly: `herdr-keepd` installed (`--daemon-only`) **and** missing (`not_installed` banner/Settings alert).
3. Register the peer from the main container (`herdr-keep-qa-1` on `herdr-qa-net`):
   ```bash
   hc machine add qa@qa-peer --name qa-peer
   ```

## 4. Driving Interactions, Runtime State & Visual Checks

- **Inspect & drive live UI via opt-in UI Bridge** (requires double opt-in: `install.py --qa-bridge` and `herdr-keepd` built with `--features ui-bridge` running with `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`):
  ```bash
  docker exec herdr-keep-qa-1 qa-helper wait-ui 20
  docker exec herdr-keep-qa-1 qa-helper ui instances
  docker exec herdr-keep-qa-1 qa-helper ui snapshot --instance keep-header
  docker exec herdr-keep-qa-1 qa-helper ui query --role button
  docker exec herdr-keep-qa-1 qa-helper ui act --instance keep-header --id hdr-panel-toggle --action click
  ```
  Destructive (`confirmRequired`) and hover-revealed (`requiresHover`) controls require `--allow-confirm` / `--reveal-hover` (or an explicit preceding `hover` action).
- **Anti-Circularity pairing**: Pair `qa-helper ui act` with real keyboard/window input (`xdotool key ...`, `herdr-app do ...`) and visual verification (`qa-helper shot`) so GPUI focus/keymap/hit-test regressions are caught alongside programmatic state transitions:
  - `qa-helper start-x11` launches `openbox` so keyboard shortcuts (`xdotool key ...`, `xdotool type ...`) target the active window cleanly (bare `Xvfb` without a window manager lacks `_NET_ACTIVE_WINDOW` and causes `xdotool getactivewindow` to fail).
  - Under bare `Xvfb`, GPUI may log `Found no xinput mouse pointers` because virtual X11 lacks a pointer device; use `qa-helper ui act` + `xdotool key`/`type` + `herdr-app do ...` (e.g., `herdr-app do mod.open --id keep-settings`, `herdr-app do tab.close --id <tab> --confirmed true`) alongside screenshot inspection.
- **Mock agent transitions** (`codex`, `claude`, `omp`, `omo`, `agy` all resolve to `mock-agent.py`):
  - Interactive commands: `work`, `block-perm`, `block-question`, `done`, `idle`, `clear`, `title <text>`, `sleep <secs>`, `exit`, `crash`.
  - Automated scripted steps via `MOCK_AGENT_SCRIPT="work;block-perm;done;exit"`.
- **Narrow vs wide viewports**:
  - Test narrow responsive breakpoints cleanly without WM resize races by running separate X11 dimensions (`QA_SCREEN=640x680x24 qa-helper start-x11` vs `1280x800x24` / `1440x900x24`).
- **Inspect screenshots visually**: Capture via `qa-helper shot /tmp/out.png` (`scrot`), copy out of the container to a temporary host path, and inspect every PNG with `read_file`. Check specifically:
  - Thread title hugs text on fresh tabs (no `.flex_1()` gap) and remains readable at `640px`.
  - Settings toggles preserve scroll position (no snap to top) and revealed sections animate cleanly.
  - Exiting `codex`/`claude`/`agy` back to `zsh` reverts icon/identity to shell (`Bug #1`).
  - Settling + idle unload keeps the dormant tab in `Settled` with a single `keep-dormant` action bar and preserves focus across cycles (`Bug #2`).
  - Dark & Light themes, plus EN & KO UI modes (verifying zero clipping/truncation with CJK/Korean strings).

## 5. Mandatory Cleanup

After QA completes, remove all containers, networks, and temporary host artifacts:

```bash
docker rm -f herdr-keep-qa-1 qa-peer 2>/dev/null || true
docker network rm herdr-qa-net 2>/dev/null || true
```
